import type { Prisma, TaskWaitOutcome } from "@/../generated/prisma/client";
import {
  type ActorVia,
  activitiesLast,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import {
  ACTIVE_USER_WHERE,
  memberCount,
} from "@/api/features/core/principals/active-user";
import { publishTaskChange } from "@/api/features/realtime/realtime.service";
import {
  createComment,
  type WrittenComment,
} from "@/api/features/tasks/comments/comments.service";
import type { ProjectViewer } from "@/api/features/tasks/projects/projects.service";
import type { OccurrenceOutcome } from "@/api/features/tasks/recurrence/recurrence.roll";
import {
  APPROVER_REMINDER_DAYS,
  approverToldToday,
  nudgeAvailableAt,
  openReviewWhere,
  REQUESTER_REMINDER_DAYS,
  ReviewConflictError,
  ReviewForbiddenError,
  ReviewRuleError,
  reminderDue,
  zoneOf,
} from "@/api/features/tasks/reviews/reviews.rules";
import { CLOSING } from "@/api/features/tasks/statuses/statuses.rules";
// NOTE: A deliberate import cycle, like the one between tasks and projects: the tasks service
// settles a task's request from every write that can end it, and the requests are written under the
// task's own lock and transaction wrapper. Both sides only touch the other inside function bodies.
import {
  completeTask,
  inTransaction,
  isOpenTask,
  lockVisibleTask,
  type TaskActor,
  type TaskChange,
  type TaskDetail,
  type TaskEvent,
  taskDetailIn,
  taskVisibleWhere,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import { inBackground } from "@/api/lib/background";
import { inOrganizationOf, scanClient } from "@/api/lib/cross-org";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import prisma from "@/api/lib/prisma";
import { RestoreRefusedError } from "@/api/lib/restore-error";
import type { TransactionClient } from "@/api/lib/tx";
import type { ActivityActionOf } from "@/shared/activity";
import type { ReviewEvent } from "@/shared/notifications";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";
import {
  defaultOnApprove,
  isReviewOnApprove,
  type ReviewOnApprove,
} from "@/shared/reviews";

// NOTE: fazer-ai/projects#259. A review request: the task stays open, marked as waiting on one
// person's approval. Every write here runs under the task's row lock (`lockVisibleTask`), the lock
// every completion takes, so a request and a completion of the same task never interleave.
//
// Who a request is with, and whose it is, is a PERSON: an agent acts for its owner
// (`ProjectViewer.visibleAs`), so a request made to someone can be answered by that person or by
// any agent of theirs, one made to an agent is answered by its owner too, and a request an agent
// made is cancelled by its owner or a sibling agent. Nobody else answers or cancels, an admin
// included.

const WAIT_SELECT = {
  id: true,
  taskId: true,
  orgId: true,
  approverId: true,
  requestedById: true,
  afterCompletionId: true,
  onApprove: true,
  approver: {
    select: {
      id: true,
      ownerId: true,
      role: true,
      owner: { select: { id: true, role: true } },
    },
  },
  requestedBy: { select: { id: true, ownerId: true } },
} as const satisfies Prisma.TaskWaitSelect;

type WaitRow = Prisma.TaskWaitGetPayload<{ select: typeof WAIT_SELECT }>;

interface Party {
  id: bigint;
  ownerId: bigint | null;
}

function personOf(user: Party): bigint {
  return user.ownerId ?? user.id;
}

// NOTE: What the dispatcher reads from a review activity: which event it is (`ReviewEvent`, shared
// with the screens that name it), and who hears of it (people, never agents; it still drops the
// actor and whoever cannot see the task).
export type { ReviewEvent } from "@/shared/notifications";

interface Actor {
  userId: bigint;
  via: ActorVia;
  orgId: bigint;
}

async function openWaitOf(
  tx: TransactionClient,
  taskId: bigint,
): Promise<WaitRow | null> {
  return tx.taskWait.findFirst({
    where: { taskId, ...openReviewWhere() },
    select: WAIT_SELECT,
  });
}

// NOTE: Which occurrence a task is on, for a request (Codex r9 on fazer-ai/projects#262): the id of
// its last completion, 0 with none. A roll records a completion and undoing one deletes it, and
// nothing else does either, so the number changes exactly when the task moves to another
// occurrence, forward or back; moving the occurrence's dates or changing the rule leaves it, as
// they leave the occurrence. A request keeps the number it was made under (`afterCompletionId`).
async function occurrenceOf(
  tx: TransactionClient,
  taskId: bigint,
): Promise<bigint> {
  const last = await tx.taskCompletion.findFirst({
    where: { taskId },
    orderBy: { id: "desc" },
    select: { id: true },
  });
  return last?.id ?? 0n;
}

// NOTE: Read under the task's lock, which every roll and every undo holds. This is what stands
// behind the hooks: each write that changes the occurrence ends the request itself
// (`settleReviews`), and one that does not (a hook forgotten, rows written by an import or by
// hand) leaves a request no answer is accepted for, which the sweep ends. A request from before
// the column (null) is not checked.
async function onItsOccurrence(
  tx: TransactionClient,
  wait: Pick<WaitRow, "taskId" | "afterCompletionId">,
): Promise<boolean> {
  if (wait.afterCompletionId === null) return true;
  return wait.afterCompletionId === (await occurrenceOf(tx, wait.taskId));
}

function approverPerson(wait: WaitRow): bigint {
  // NOTE: a review always names its approver (`task_waits_review_has_approver_check`).
  return wait.approver ? personOf(wait.approver) : -1n;
}

function partiesOf(wait: WaitRow) {
  return {
    reviewId: wait.id.toString(),
    approverId: wait.approverId?.toString() ?? null,
    requestedById: wait.requestedById.toString(),
  };
}

// NOTE: A request is part of what the task reads as (`review`), so making or ending one moves the
// task's `updatedAt`, which is how a client tells this read from an older one it still holds
// (`fresherTask`). Forward, always: the hour is read here, at the write, with the task's lock
// already held, never the "now" the caller started with. A sweep reads its clock before it waits
// for the task, and an edit that held the task meanwhile is newer than that; stamped with the old
// hour the task would read as older than a snapshot that still shows the request, and every later
// read would lose to it (Codex r4 on fazer-ai/projects#262). `GREATEST` keeps it so against a
// clock that is behind as well (another replica's): one millisecond past what the row has. A
// task write that ends a request (a completion, an approval, a status PATCH) also stamps the row
// itself, through Prisma's `@updatedAt`, which is read at the statement, after the lock, too.
async function touchTask(tx: TransactionClient, taskId: bigint): Promise<void> {
  await tx.$executeRaw`
    UPDATE tasks
    SET updated_at = GREATEST(${new Date()}::timestamptz, updated_at + interval '1 millisecond')
    WHERE id = ${taskId}
  `;
}

// NOTE: Ends a request, if it is still open. The update is conditional on `openReviewWhere()`, so
// a caller that read the request before someone else answered it changes nothing, records nothing
// and is told so (Codex r1 on #262): an answer is never overwritten by a later clean-up.
async function resolveWait(
  tx: TransactionClient,
  wait: WaitRow,
  resolution: {
    outcome: TaskWaitOutcome;
    action: Extract<ActivityActionOf<"TASK">, `review.${string}`>;
    event: ReviewEvent;
    notify: readonly bigint[];
    actor: Actor | null;
    now: Date;
    completionId?: bigint | null;
    meta?: Record<string, unknown>;
  },
): Promise<boolean> {
  const { actor } = resolution;
  const { count } = await tx.taskWait.updateMany({
    where: { id: wait.id, ...openReviewWhere() },
    data: {
      resolvedAt: resolution.now,
      resolvedById: actor?.userId ?? null,
      outcome: resolution.outcome,
      completionId: resolution.completionId ?? null,
    },
  });
  if (count === 0) return false;
  await touchTask(tx, wait.taskId);
  await recordActivity(tx, {
    orgId: wait.orgId,
    entityType: "TASK",
    entityId: wait.taskId,
    actorId: actor?.userId ?? null,
    actorVia: actor?.via ?? "SYSTEM",
    action: resolution.action,
    meta: {
      ...partiesOf(wait),
      event: resolution.event,
      notifyUserIds: resolution.notify.map(String),
      ...resolution.meta,
    },
  });
  return true;
}

// NOTE: The approver as a reader: the person (an agent's owner), with the admin view when they are
// an owner or admin of the organization (fazer-ai/projects#646, never by `users.role`), which is who
// the dispatcher notifies and who `visibleAs` lets answer.
async function approverViewer(
  tx: TransactionClient,
  approver: { id: bigint; owner: { id: bigint } | null },
  orgId: bigint,
): Promise<ProjectViewer> {
  const personId = approver.owner?.id ?? approver.id;
  return {
    userId: personId,
    visibleAs: personId,
    isAdmin: isOrganizationAdmin(await organizationRoleOf(tx, orgId, personId)),
    orgId,
  };
}

// NOTE: What approving will do (fazer-ai/projects#336), as the caller declared it or, when it did not,
// by the default (`defaultOnApprove`): back to whoever asked when they are, as a person, one of the
// task's assignees, since the work is theirs and a step may remain after the review; completed
// otherwise. Read under the task's lock, with the assignees as they are now.
async function onApproveOf(
  tx: TransactionClient,
  id: bigint,
  declared: ReviewOnApprove | undefined,
  requester: bigint,
): Promise<ReviewOnApprove> {
  if (declared) return declared;
  const assignees = await tx.taskAssignee.findMany({
    where: { taskId: id },
    select: { user: { select: { id: true, ownerId: true } } },
  });
  return defaultOnApprove(
    requester,
    assignees.map(({ user }) => personOf(user)),
  );
}

export async function requestReview(
  id: bigint,
  input: {
    approverId: bigint;
    note?: string | null;
    onApprove?: string | null;
  },
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<TaskDetail> {
  const { viewer } = actor;
  // NOTE: a string from the wire, refused with the review rules' own 422 (`{ error }`), never
  // Elysia's report: the route takes any string so the refusal reads like every other one here.
  const declared = input.onApprove ?? undefined;
  if (declared !== undefined && !isReviewOnApprove(declared)) {
    throw new ReviewRuleError("review_on_approve_invalid");
  }
  return inTransaction(client, changes, async (tx, emit) => {
    const row = await lockVisibleTask(tx, viewer, id);
    if (!isOpenTask(row)) throw new ReviewRuleError("review_task_closed");
    if (await openWaitOf(tx, id)) throw new ReviewConflictError("already_open");
    const approver = await tx.user.findFirst({
      where: { id: input.approverId, ...ACTIVE_USER_WHERE },
      select: WAIT_SELECT.approver.select,
    });
    if (!approver) throw new ReviewRuleError("review_unknown_approver");
    if ((await memberCount(tx, viewer.orgId, [approver.id])) === 0) {
      throw new ReviewRuleError("review_not_a_member");
    }
    // NOTE: yourself, or an agent of yours, which would be you again. An agent asking its owner is
    // the opposite, and the point: the work is done and the person signs it off.
    if (approver.id === viewer.userId || approver.ownerId === viewer.userId) {
      throw new ReviewRuleError("review_self");
    }
    // NOTE: refused, never granted: asking someone for a review gives them no access to the task.
    const visible = await tx.task.findFirst({
      where: {
        AND: [
          { id },
          taskVisibleWhere(await approverViewer(tx, approver, viewer.orgId)),
        ],
      },
      select: { id: true },
    });
    if (!visible) throw new ReviewRuleError("review_approver_cannot_see");
    const note = input.note?.trim() ? input.note.trim() : null;
    const onApprove = await onApproveOf(tx, id, declared, viewer.visibleAs);
    await touchTask(tx, id);
    const created = await tx.taskWait.create({
      data: {
        orgId: viewer.orgId,
        taskId: id,
        approverId: approver.id,
        requestedById: viewer.userId,
        requestedVia: actor.via,
        note,
        onApprove,
        afterCompletionId: await occurrenceOf(tx, id),
      },
      select: WAIT_SELECT,
    });
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "TASK",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "review.requested",
      meta: {
        ...partiesOf(created),
        event: "requested" satisfies ReviewEvent,
        notifyUserIds: [personOf(approver).toString()],
        onApprove,
        ...(note ? { note } : {}),
      },
    });
    emit({ taskId: id, projectId: row.projectId, action: "updated" });
    return taskDetailIn(tx, viewer, id);
  });
}

// NOTE: An answer is to the request its caller saw, named by its id (`expected`), and the id is
// checked here, under the task's lock (Codex r5 on fazer-ai/projects#262). A task has one open
// request at a time but may have had others: a panel left open on a request that ended would
// otherwise approve, send back or cancel the one made after it, completing the next occurrence of
// a recurring task or attaching to the new request what was written about the old one.
function sameRequest(wait: WaitRow, expected: bigint | undefined): void {
  if (expected !== undefined && wait.id !== expected) {
    throw new ReviewConflictError("changed");
  }
}

// NOTE: Idempotent like every cancellation here: with nothing open it answers the task as it is and
// writes nothing. `expected` is optional for it, and refused when it names another request than
// the open one: cancelling ends nothing but the caller's own request.
export async function cancelReview(
  id: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
  expected?: bigint,
): Promise<TaskDetail> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const row = await lockVisibleTask(tx, viewer, id);
    const wait = await openWaitOf(tx, id);
    if (!wait) return taskDetailIn(tx, viewer, id);
    if (personOf(wait.requestedBy) !== viewer.visibleAs) {
      throw new ReviewForbiddenError("requester");
    }
    sameRequest(wait, expected);
    await resolveWait(tx, wait, {
      outcome: "CANCELED",
      action: "review.canceled",
      event: "canceled",
      notify: [approverPerson(wait)],
      actor: { userId: viewer.userId, via: actor.via, orgId: viewer.orgId },
      now: new Date(),
    });
    emit({ taskId: id, projectId: row.projectId, action: "updated" });
    return taskDetailIn(tx, viewer, id);
  });
}

// NOTE: fazer-ai/projects#949 (docs/portability.md 4.6). The undo of an import ends the open request
// the run opened, by the undo's own authority (whoever may undo the run), not the requester's: settled
// CANCELED with its activity, under the task's lock, nobody notified, since the request came in with the
// import. False when it is no longer open.
export async function cancelImportedReview(
  tx: TransactionClient,
  waitId: bigint,
  actor: { userId: bigint; via: ActorVia; orgId: bigint },
): Promise<{ taskId: bigint } | null> {
  const found = await tx.taskWait.findUnique({
    where: { id: waitId },
    select: { taskId: true },
  });
  if (!found) return null;
  await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${found.taskId} FOR UPDATE`;
  const wait = await tx.taskWait.findFirst({
    where: { id: waitId, ...openReviewWhere() },
    select: WAIT_SELECT,
  });
  if (!wait) return null;
  await resolveWait(tx, wait, {
    outcome: "CANCELED",
    action: "review.canceled",
    event: "canceled",
    notify: [],
    actor,
    now: new Date(),
  });
  return { taskId: found.taskId };
}

// NOTE: The request an answer (approve, ask for changes) is for, under the task's lock: the open
// one, the caller's to answer, the one the caller named, and STILL STANDING, by the very question
// the sweep asks (`lapseOf`, Codex r12 on fazer-ai/projects#262). Between a request no longer
// standing and the sweep ending it there is a window (an approver agent deactivated and the
// dispatcher not there yet, a task closed by something that is not a task write, an occurrence
// changed with no hook), and in it no answer goes through: the agent's owner approving in that
// window completed the task for a request the sweep already held to be over.
// A refusal writes nothing, since it rolls its transaction back, the caller's own when there is
// one; so the request is ended right after, by the sweep itself over this one task (`endLater`):
// the same outcome, activity and notification, since it is the same code.
// Whether the task is open is part of that question, read from the task's own row here: the
// same three conditions as `isOpenTask`.
async function answerableWait(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
  expected: bigint,
): Promise<WaitRow> {
  const wait = await tx.taskWait.findFirst({
    where: { taskId: id, ...openReviewWhere() },
    select: SETTLE_SELECT,
  });
  if (!wait) throw new ReviewConflictError("not_open");
  if (approverPerson(wait) !== viewer.visibleAs) {
    throw new ReviewForbiddenError("approver");
  }
  sameRequest(wait, expected);
  refuseLapsed(id, await lapseOf(tx, wait));
  return wait;
}

// NOTE: the refusal of a write that needs the request to stand (an answer, a nudge), and the
// ending that follows it.
function refuseLapsed(taskId: bigint, lapse: Lapse | null): void {
  if (lapse === null) return;
  endLater(taskId);
  // NOTE: with the task itself over there is no request to speak of; otherwise the request on
  // screen is not what the task has, or is about to have: read it again.
  throw new ReviewConflictError(
    lapse === "occurrence_changed" || lapse === "access_lost"
      ? "changed"
      : "not_open",
  );
}

// NOTE: past the refusal's rollback, on its own connection: the sweep waits for the task, which
// the refusing transaction holds until it is gone. Nothing waits for this, and a failure is the
// sweep's to log; the planner's pass is still there behind it.
// It is kept as work in the background (`inBackground`) until it settles, so the integration suite's
// reset waits for it instead of deadlocking with it (fazer-ai/projects#471).
function endLater(taskId: bigint): void {
  inBackground(() =>
    sweepReviews({ taskId }).then(
      () => {},
      (error) => {
        logger.error(
          { err: error, taskId },
          "reviews: ending a lapsed request failed",
        );
        reportError(error, { route: "reviews lapse" });
      },
    ),
  );
}

export async function requestReviewChanges(
  id: bigint,
  { reviewId, comment }: { reviewId: bigint; comment: string },
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<{ task: TaskDetail; comment: WrittenComment }> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const row = await lockVisibleTask(tx, viewer, id);
    const wait = await answerableWait(tx, viewer, id, reviewId);
    if (!comment.trim()) throw new ReviewRuleError("review_comment_blank");
    // NOTE: the comment is a comment like any other, in the task's thread, and it is what carries
    // the notification: whoever is assigned and whoever asked hear "asked for changes" from it,
    // once, instead of a comment and a separate notice (`meta.review`, read by the dispatcher).
    // NOTE: a notification is a person's: an assignee that is an agent is told through its owner,
    // who is whom the agent's own Inbox reads (fazer-ai/projects#260).
    const assignees = await tx.taskAssignee.findMany({
      where: { taskId: id },
      select: { user: { select: { id: true, ownerId: true } } },
    });
    const notify = [
      ...new Set([
        ...assignees.map(({ user }) => personOf(user)),
        personOf(wait.requestedBy),
      ]),
    ];
    const written = await createComment(
      { type: "TASK", id },
      comment,
      actor,
      tx,
      {
        review: {
          ...partiesOf(wait),
          event: "changes_requested" satisfies ReviewEvent,
          notifyUserIds: notify.map(String),
        },
      },
    );
    await resolveWait(tx, wait, {
      outcome: "CHANGES_REQUESTED",
      action: "review.changes_requested",
      event: "changes_requested",
      notify: [],
      actor: { userId: viewer.userId, via: actor.via, orgId: viewer.orgId },
      now: new Date(),
      meta: { commentId: written.id },
    });
    emit({ taskId: id, projectId: row.projectId, action: "updated" });
    return { task: await taskDetailIn(tx, viewer, id), comment: written };
  });
}

type Completed = Awaited<ReturnType<typeof completeTask>>;

// NOTE: what an approval answers: `completeTask`'s own answer, and which of the two things approving
// does it applied (`effect`, the request's `onApprove`, fazer-ai/projects#336).
export type Approved = Completed & { effect: ReviewOnApprove };

// NOTE: Approving does what the request declared (`onApprove`, fazer-ai/projects#336).
// - `complete` IS completing: the request is answered and then the task goes through `completeTask`,
//   the one path every completion takes, as the approver. So a recurring task records the occurrence
//   and rolls, "repeat from completion" counts from now, and the same reopen undoes it.
// - `return` only answers the request: the task stays open, on the same occurrence, with nothing
//   recorded and nothing rolled, and whoever asked hears it was approved and is theirs again
//   (`returned`). The task's assignees are not touched.
// Two approvals sent together queue on the task's lock; the second finds nothing open, in either.
export async function approveReview(
  id: bigint,
  input: { reviewId: bigint; note?: string },
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<Approved> {
  const { viewer } = actor;
  const run = async (
    tx: TransactionClient,
    into: TaskChange[],
  ): Promise<Approved> => {
    const row = await lockVisibleTask(tx, viewer, id);
    const wait = await answerableWait(tx, viewer, id, input.reviewId);
    const now = new Date();
    const effect = wait.onApprove;
    await resolveWait(tx, wait, {
      outcome: "APPROVED",
      action: "review.approved",
      event: effect === "return" ? "returned" : "approved",
      notify: [personOf(wait.requestedBy)],
      actor: { userId: viewer.userId, via: actor.via, orgId: viewer.orgId },
      now,
      meta: { effect, ...(input.note ? { note: input.note } : {}) },
    });
    if (effect === "return") {
      into.push(
        ...(await withAudiences(tx, [
          { taskId: id, projectId: row.projectId, action: "updated" },
        ])),
      );
      return { task: await taskDetailIn(tx, viewer, id), rolled: null, effect };
    }
    const completed = await completeTask(
      id,
      { note: input.note },
      actor,
      tx,
      into,
    );
    // NOTE: an occurrence someone already completed (its date was set back to one in the history)
    // completes nothing, and an approval that completes nothing is refused whole.
    if (completed.task.isOpen && !completed.rolled) {
      throw new ReviewConflictError("not_completed");
    }
    if (completed.completionId !== undefined) {
      await tx.taskWait.update({
        where: { id: wait.id },
        data: { completionId: BigInt(completed.completionId) },
      });
    }
    return { ...completed, effect };
  };
  // NOTE: the approval's own activity is held back with the completion's (`activitiesLast`): the
  // completion re-plans reminders under the status row, and an activity inserted before that wait
  // would sit uncommitted while a later one commits past it (docs/api.md, Codex r1 on #262).
  const held = (tx: TransactionClient, into: TaskChange[]) =>
    activitiesLast(tx, () => run(tx, into));
  if (client) return held(client, changes ?? []);
  const pending: TaskChange[] = [];
  const result = await prisma.$transaction((tx) => held(tx, pending));
  for (const change of pending) publishTaskChange(change);
  return result;
}

// NOTE: "Cobrar" (fazer-ai/projects#259): whoever asked tells the approver again, by hand. The
// requester's person or an agent of theirs, like cancelling; the request named (`reviewId`), like
// an answer; and only for a request that still stands (`lapseOf`), which a refusal has ended.
// At most one signal a day reaches the approver from a request: on a day (the approver's own
// calendar) the request was made, a reminder went out or a nudge already did, another one is a 409
// that says so. A nudge is such a signal, so it also restarts the count to the next reminder.
// The task reads as told today afterwards (`review.approverToldToday`), which is what a screen
// offering "Cobrar" goes by, so the change is published; the approver's Inbox is the dispatcher's
// to announce.
export async function nudgeReview(
  id: bigint,
  { reviewId }: { reviewId: bigint },
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<TaskDetail> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const row = await lockVisibleTask(tx, viewer, id);
    const wait = await tx.taskWait.findFirst({
      where: { taskId: id, ...openReviewWhere() },
      select: REMIND_SELECT,
    });
    if (!wait) throw new ReviewConflictError("not_open");
    if (personOf(wait.requestedBy) !== viewer.visibleAs) {
      throw new ReviewForbiddenError("requester");
    }
    sameRequest(wait, reviewId);
    refuseLapsed(id, await lapseOf(tx, wait));
    const now = new Date();
    if (approverToldToday(wait, now)) {
      throw new ReviewConflictError("told_today", nudgeAvailableAt(wait, now));
    }
    await tx.taskWait.update({
      where: { id: wait.id },
      data: { approverToldAt: now },
    });
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "TASK",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "review.nudged",
      meta: {
        ...partiesOf(wait),
        event: "nudged" satisfies ReviewEvent,
        notifyUserIds: [approverPerson(wait).toString()],
      },
    });
    emit({ taskId: id, projectId: row.projectId, action: "updated" });
    return taskDetailIn(tx, viewer, id);
  });
}

// NOTE: What `settleReviews` reads of a request, under its task's lock: the task as it is now.
const SETTLE_SELECT = {
  ...WAIT_SELECT,
  task: {
    select: {
      projectId: true,
      doneAt: true,
      deletedAt: true,
      mergedIntoId: true,
      status: { select: { category: true } },
    },
  },
} as const satisfies Prisma.TaskWaitSelect;

type SettleRow = Prisma.TaskWaitGetPayload<{ select: typeof SETTLE_SELECT }>;

// NOTE: And what a reminder reads besides: when each side was last told, and on whose calendar
// that is counted, which is the person's (an agent's owner).
const REMIND_SELECT = {
  ...SETTLE_SELECT,
  createdAt: true,
  approverToldAt: true,
  requesterToldAt: true,
  approver: {
    select: {
      ...WAIT_SELECT.approver.select,
      timezone: true,
      owner: { select: { id: true, role: true, timezone: true } },
    },
  },
  requestedBy: {
    select: {
      ...WAIT_SELECT.requestedBy.select,
      timezone: true,
      owner: { select: { timezone: true } },
    },
  },
} as const satisfies Prisma.TaskWaitSelect;

type RemindRow = Prisma.TaskWaitGetPayload<{ select: typeof REMIND_SELECT }>;

// NOTE: the last time the approver heard of the request from the app: when it was made, until a
// reminder or a nudge says otherwise.
const approverToldAt = (wait: RemindRow): Date =>
  wait.approverToldAt ?? wait.createdAt;
const requesterToldAt = (wait: RemindRow): Date =>
  wait.requesterToldAt ?? wait.createdAt;

// NOTE: Which reminders a request is due at `now`. The requester's is left out when the requester
// and the approver are one person (an agent that asked its own owner): that person is reminded
// once, as the approver.
function remindersDue(
  wait: RemindRow,
  now: Date,
): { approver: boolean; requester: boolean } {
  return {
    approver: reminderDue(
      approverToldAt(wait),
      now,
      zoneOf(wait.approver),
      APPROVER_REMINDER_DAYS,
    ),
    requester:
      personOf(wait.requestedBy) !== approverPerson(wait) &&
      reminderDue(
        requesterToldAt(wait),
        now,
        zoneOf(wait.requestedBy),
        REQUESTER_REMINDER_DAYS,
      ),
  };
}

// NOTE: The reminders of the requests that sit, run by the planner after the sweep (same pass,
// `reviews.jobs.ts`), and like it with one transaction per task and nothing held while it waits
// for one. Every open request is read once with no lock, and only the ones due something are
// taken further: under the task's lock the request is read again, and it is reminded only if it is
// still open, still stands (`lapseOf`: nothing is said about a request that is over in all but
// name; the sweep ends it) and is still due, since another replica's pass may have got there
// first. The stamp (`approverToldAt`, `requesterToldAt`) and the activity are one commit, which is
// what makes it one reminder per window however many passes or replicas there are.
// A reminder is an activity with nobody as its actor (`review.reminded`), naming who hears it, so
// the dispatcher sends it as it sends everything about a request: by the `review` preferences,
// once per person and channel, only to who still sees the task. It changes nothing a task reads
// as, so no `tasks.changed`. Answers how many reminders were written.
const NOTHING = { told: 0, changes: [] as TaskChange[] };

export async function remindReviews(now: Date = new Date()): Promise<number> {
  const open = await scanClient().taskWait.findMany({
    where: openReviewWhere(),
    select: REMIND_SELECT,
    orderBy: { taskId: "asc" },
  });
  let written = 0;
  for (const seen of open) {
    const due = remindersDue(seen, now);
    if (!due.approver && !due.requester) continue;
    try {
      const { told, changes } = await inOrganizationOf(seen.orgId, () =>
        prisma.$transaction((tx) =>
          activitiesLast(tx, async () => {
            if (!(await lockTask(tx, seen.taskId, true))) return NOTHING;
            const wait = await tx.taskWait.findFirst({
              where: { id: seen.id, ...openReviewWhere() },
              select: REMIND_SELECT,
            });
            if (!wait || (await lapseOf(tx, wait)) !== null) return NOTHING;
            const still = remindersDue(wait, now);
            const sides = [
              still.approver && {
                event: "reminder" as const,
                notify: approverPerson(wait),
                data: { approverToldAt: now },
              },
              still.requester && {
                event: "stalled" as const,
                notify: personOf(wait.requestedBy),
                data: { requesterToldAt: now },
              },
            ].filter((side) => side !== false);
            for (const side of sides) {
              await tx.taskWait.update({
                where: { id: wait.id },
                data: side.data,
              });
              await recordActivity(tx, {
                entityType: "TASK",
                entityId: wait.taskId,
                orgId: wait.orgId,
                actorId: null,
                actorVia: "SYSTEM",
                action: "review.reminded",
                meta: {
                  ...partiesOf(wait),
                  event: side.event satisfies ReviewEvent,
                  notifyUserIds: [side.notify.toString()],
                },
              });
            }
            // NOTE: a reminder to the approver changes what the task says of its request
            // (`approverToldToday`), so the tabs showing it are told: of the task where it is
            // now, read under its lock with its audience, never where the pass first saw it
            // (Codex r3 on fazer-ai/projects#277). Published after the commit.
            return {
              told: sides.length,
              changes: still.approver
                ? await withAudiences(tx, [
                    {
                      taskId: wait.taskId,
                      projectId: wait.task.projectId,
                      action: "updated",
                    },
                  ])
                : [],
            };
          }),
        ),
      );
      written += told;
      for (const change of changes) publishTaskChange(change);
    } catch (error) {
      logger.error(
        { err: error, taskId: seen.taskId },
        "reviews: reminding of a request failed",
      );
      reportError(error, { route: "reviews reminders" });
    }
  }
  return written;
}

// NOTE: Whether the approver is still active and still sees the task, by the one predicate every
// read uses (`taskVisibleWhere`), so the project's whole access chain counts: an approver who came
// in through an ancestor stays while that chain holds (fazer-ai/projects#204).
async function partiesStillMembers(
  tx: TransactionClient,
  wait: SettleRow,
): Promise<boolean> {
  const people = [personOf(wait.requestedBy), approverPerson(wait)];
  const members = await tx.organizationMember.count({
    where: { orgId: wait.orgId, userId: { in: people } },
  });
  return members === new Set(people).size;
}

async function approverStillSees(
  tx: TransactionClient,
  wait: SettleRow,
): Promise<boolean> {
  if (!wait.approver) return false;
  const active = await tx.user.findFirst({
    where: { id: wait.approver.id, ...ACTIVE_USER_WHERE },
    select: { id: true },
  });
  if (!active) return false;
  const visible = await tx.task.findFirst({
    where: {
      AND: [
        { id: wait.taskId },
        taskVisibleWhere(await approverViewer(tx, wait.approver, wait.orgId)),
      ],
    },
    select: { id: true },
  });
  return visible !== null;
}

// NOTE: `wait` is the sweep's: it holds nothing else, one task to a transaction, so it can queue
// for one. Every other caller already holds rows (its own tasks, a project, the statuses) that
// whoever holds this task may be waiting on, so it takes the task only if nobody else has it. A
// task the caller locked itself is always taken.
async function lockTask(
  tx: TransactionClient,
  taskId: bigint,
  wait: boolean,
): Promise<boolean> {
  const rows = wait
    ? await tx.$queryRaw<
        Array<{ id: bigint }>
      >`SELECT "id" FROM "tasks" WHERE "id" = ${taskId} FOR UPDATE`
    : await tx.$queryRaw<
        Array<{ id: bigint }>
      >`SELECT "id" FROM "tasks" WHERE "id" = ${taskId} FOR UPDATE SKIP LOCKED`;
  return rows.length > 0;
}

// NOTE: THE one place a request ends without an answer. Called by every write that can end one,
// inside its transaction and before it reads the task back, and by the sweep. For each task with
// an open request, under the task's lock and reading the task as it is then:
// - in the trash: no longer needed.
// - completed (closed for good, or rolled to its next date): the request belonged to that
//   occurrence. When whoever completed it is the approver, that was the approval, linked to the
//   completion that write recorded; otherwise the approver hears it is no longer needed.
// - closed without a completion (a CANCELED status): no longer needed.
// - still open, on another occurrence than the one the request was made on (the roll that led to
//   it was undone): no longer needed.
// - still open, but the approver is gone or can no longer see it: the requester hears.
// It answers the tasks whose request it ended, for the caller to publish after its commit. One
// query for tasks with no request.
//
// `outcomes` is what the caller's own write did to each task it completed (`rollIfRecurring`'s
// answer): whether it rolled, and the id of the completion it recorded, which is what an approval
// by hand is linked to. Named by the write, never found again by comparing timestamps: the two rows
// are stamped by different transactions (Codex r2 on #262).
//
// Two invariants, for every caller (docs/reviews.md lists them one by one):
// - Locks. The task and then the request, the order every answer takes them in, so a request
//   answered meanwhile is found resolved and left as it is. Nothing here waits for a lock while
//   it holds another of a different kind or of another task. Only the sweep WAITS for a task
//   (`wait`), and it holds nothing when it does: one task to a transaction (`sweepReviews`). A
//   write that calls this already holds locks (its own tasks, a project's order lock, the tree
//   lock, the status rows), and waiting for one more task is a deadlock with whoever holds that
//   task and wants one of those: it takes the tasks nobody else holds, which always includes its
//   own, and the sweep ends the rest.
// - Activities. Held back until every task is done (`activitiesLast`), and the caller's own
//   transaction holds ALL its activities the same way (`inTransaction` of the tasks and of the
//   projects services, `replaceStatuses`), since the settling takes time whatever it waits on.
export async function settleReviews(
  tx: TransactionClient,
  taskIds: readonly bigint[],
  actor: (Actor & { visibleAs: bigint }) | null,
  outcomes: ReadonlyMap<bigint, OccurrenceOutcome | null> = new Map(),
  now: Date = new Date(),
  { wait = false }: { wait?: boolean } = {},
): Promise<TaskEvent[]> {
  if (taskIds.length === 0) return [];
  const open = await tx.taskWait.findMany({
    where: { taskId: { in: [...taskIds] }, ...openReviewWhere() },
    select: { taskId: true },
    orderBy: { taskId: "asc" },
  });
  if (open.length === 0) return [];
  return activitiesLast(tx, async () => {
    const ended: TaskEvent[] = [];
    for (const { taskId } of open) {
      if (!(await lockTask(tx, taskId, wait))) continue;
      const request = await tx.taskWait.findFirst({
        where: { taskId, ...openReviewWhere() },
        select: SETTLE_SELECT,
      });
      if (!request) continue;
      const outcome = outcomes.get(taskId) ?? null;
      if (await settleOne(tx, request, actor, outcome, now)) {
        ended.push({
          taskId,
          projectId: request.task.projectId,
          action: "updated",
        });
      }
    }
    return ended;
  });
}

// NOTE: THE question of whether a request still stands, and when it does not, why (the first that
// holds, in this order). Asked under the task's lock by everything that depends on the answer:
// `settleOne`, which ends a request that lapsed (every write's hook, and the sweep), and
// `answerableWait`, which refuses to answer one. A condition added here holds for both.
// - the task in the trash, completed (`rolled`: or rolled by the write that asks), or closed;
// - open, on another occurrence than the request's (`onItsOccurrence`);
// - its approver, the one NAMED, no longer active or no longer seeing the task (`approverStillSees`).
type Lapse =
  | "deleted"
  // NOTE: fazer-ai/projects#1241. Merged into another task: the request was about a task that is now
  // a redirect, and it stays ended when the merge is undone.
  | "merged"
  | "completed"
  | "closed"
  | "occurrence_changed"
  | "access_lost";

async function lapseOf(
  tx: TransactionClient,
  wait: SettleRow,
  rolled = false,
): Promise<Lapse | null> {
  const { task } = wait;
  if (task.deletedAt !== null) return "deleted";
  if (task.mergedIntoId) return "merged";
  if (task.doneAt !== null || rolled) return "completed";
  if (CLOSING.includes(task.status.category)) return "closed";
  if (!(await onItsOccurrence(tx, wait))) return "occurrence_changed";
  // NOTE: fazer-ai/projects#649 (docs/organizations.md, section 8.4). Either party leaving the
  // organization ends the request: whoever asked can no longer hear the answer, and an approver
  // outside it can no longer give one, whatever the projects' privacy says.
  if (!(await partiesStillMembers(tx, wait))) return "access_lost";
  if (!(await approverStillSees(tx, wait))) return "access_lost";
  return null;
}

async function settleOne(
  tx: TransactionClient,
  wait: SettleRow,
  actor: (Actor & { visibleAs: bigint }) | null,
  outcome: OccurrenceOutcome | null,
  now: Date,
): Promise<boolean> {
  const lapse = await lapseOf(tx, wait, outcome?.kind === "rolled");
  if (lapse === null) return false;
  const by = actor && {
    userId: actor.userId,
    via: actor.via,
    orgId: actor.orgId,
  };
  const gone = (outcome: TaskWaitOutcome, reason: string) =>
    resolveWait(tx, wait, {
      outcome,
      action: "review.cleared",
      event: "no_longer_needed",
      notify: [approverPerson(wait)],
      actor: by,
      now,
      meta: { reason },
    });
  if (lapse === "deleted") return gone("DELETED", "deleted");
  if (lapse === "merged") return gone("CLOSED", "merged");
  if (lapse === "completed") {
    if (!actor || approverPerson(wait) !== actor.visibleAs) {
      return gone("COMPLETED", "completed");
    }
    // NOTE: completing by hand is completing, whatever the request declared (fazer-ai/projects#336):
    // the approver chose to close the task themselves.
    return resolveWait(tx, wait, {
      outcome: "APPROVED",
      action: "review.approved",
      event: "approved",
      notify: [personOf(wait.requestedBy)],
      actor: by,
      now,
      meta: { effect: "complete" satisfies ReviewOnApprove },
      completionId:
        outcome && outcome.kind !== "duplicate"
          ? (outcome.completionId ?? null)
          : null,
    });
  }
  if (lapse === "closed") return gone("CLOSED", "closed");
  // NOTE: open, and on another occurrence than the request's: the roll that led to it was undone
  // (`reopenTask` calls this in that write), or something changed the occurrence with no hook.
  if (lapse === "occurrence_changed") {
    return gone("CLOSED", "occurrence_changed");
  }
  // NOTE: a consequence of some other write (a membership, a project's privacy or place in the
  // tree, a move, a deactivation), so nobody is its actor, and whoever asked hears of it.
  return resolveWait(tx, wait, {
    outcome: "ACCESS_LOST",
    action: "review.cleared",
    event: "access_lost",
    notify: [personOf(wait.requestedBy)],
    actor: null,
    now,
    meta: { reason: "access_lost" },
  });
}

// NOTE: The same settling for every request on the tasks of some projects, for the project writes
// that move, trash or hide them: a merge, a delete, a move in the tree, a change of access or
// members. Who sees a project follows the tree above it (fazer-ai/projects#204), so the caller
// names the project it wrote AND everything below it that may inherit from it. Returns the tasks
// whose request ended, which the caller hands to whoever publishes its commit: a project write
// announces projects, and the tabs showing those tasks wait on `tasks.changed`.
export async function settleProjectReviews(
  tx: TransactionClient,
  projectIds: readonly bigint[],
  actor: (Actor & { visibleAs: bigint }) | null,
): Promise<TaskEvent[]> {
  if (projectIds.length === 0) return [];
  const waits = await tx.taskWait.findMany({
    where: {
      ...openReviewWhere(),
      task: { projectId: { in: [...projectIds] } },
    },
    select: { taskId: true },
  });
  return settleReviews(
    tx,
    waits.map((wait) => wait.taskId),
    actor,
  );
}

// NOTE: The settling with no write around it: every open request matching `where` is checked
// against its task and its approver as they are now. The planner runs it over all of them every
// five minutes, which is what catches a change no hook saw (a role, a person deactivated or a row
// written straight in the database, a task closed by an import, a task a write had to skip), and
// the dispatcher runs it for the requests of a principal whose deactivation reached the outbox
// (the principals module is core and cannot import this one).
//
// One transaction PER TASK (Codex r6 on fazer-ai/projects#262). The sweep is the one path that
// waits for a task, so it holds nothing while it does: with every task in one transaction it held
// task A while it waited for B, and whatever order it took them in, that closes a cycle with
// locks that are not tasks (a reorder holds the project's order lock and waits for A; a move
// holds B and waits for that lock; the sweep waits for B). Each task's request is ended,
// committed and published before the next task is asked for, so its activities are still the
// last statements before their commit. A task that fails is logged and the rest go on; the next
// pass takes it again.
export async function sweepReviews(
  where: Prisma.TaskWaitWhereInput = {},
  now: Date = new Date(),
): Promise<number> {
  const waits = await scanClient().taskWait.findMany({
    where: { AND: [where, openReviewWhere()] },
    select: { taskId: true, orgId: true },
    orderBy: { taskId: "asc" },
  });
  let ended = 0;
  for (const { taskId, orgId } of waits) {
    try {
      const changes = await inOrganizationOf(orgId, () =>
        prisma.$transaction((tx) =>
          activitiesLast(tx, async () =>
            withAudiences(
              tx,
              await settleReviews(tx, [taskId], null, undefined, now, {
                wait: true,
              }),
            ),
          ),
        ),
      );
      for (const change of changes) publishTaskChange(change);
      ended += changes.length;
    } catch (error) {
      logger.error({ err: error, taskId }, "reviews: sweep of a task failed");
      reportError(error, { route: "reviews sweep" });
    }
  }
  return ended;
}

// NOTE: fazer-ai/projects#947 (docs/portability.md 5.4). The restore entry of a review request, for
// the import's writer alone. A settled request comes in settled, as it ended, whoever is mapped. An
// open one only on an open task (not done, not in the trash) with both parties mapped, and its two
// reminder clocks (`approverToldAt`, `requesterToldAt`) start at the write, so `remindReviews` does
// not remind anyone of a request from last month on its next pass. The shape is checked as a live
// write checks it: a review names its approver, a settled one says how it ended. No activity is
// recorded and nobody is notified: the request happened at the source.
export interface RestoredReview {
  approverId: bigint | null;
  requestedById: bigint;
  requestedVia: "WEB" | "API_KEY" | "MCP" | "TELEGRAM" | "SYSTEM" | "IMPORT";
  note: string | null;
  onApprove: "complete" | "return";
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedById: bigint | null;
  outcome: TaskWaitOutcome | null;
  completionId: bigint | null;
  afterCompletionId: bigint | null;
  externalSource: string;
  externalId: string;
}

export async function restoreReview(
  tx: TransactionClient,
  orgId: bigint,
  task: { id: bigint; doneAt: Date | null; deletedAt: Date | null },
  review: RestoredReview,
  now: Date,
): Promise<{ id: bigint }> {
  if (review.approverId === null)
    throw new RestoreRefusedError("review_approver_unmapped");
  if ((review.resolvedAt === null) !== (review.outcome === null))
    throw new RestoreRefusedError("review_outcome");
  const open = review.resolvedAt === null;
  if (open && (task.doneAt !== null || task.deletedAt !== null))
    throw new RestoreRefusedError("review_task_closed");
  if (open && (await openWaitOf(tx, task.id)))
    throw new RestoreRefusedError("review_already_open");
  return tx.taskWait.create({
    data: {
      orgId,
      taskId: task.id,
      kind: "REVIEW",
      approverId: review.approverId,
      requestedById: review.requestedById,
      requestedVia: review.requestedVia,
      note: review.note,
      onApprove: review.onApprove,
      createdAt: review.createdAt,
      resolvedAt: review.resolvedAt,
      resolvedById: review.resolvedById,
      outcome: review.outcome,
      completionId: review.completionId,
      afterCompletionId: review.afterCompletionId,
      approverToldAt: open ? now : null,
      requesterToldAt: open ? now : null,
      externalSource: review.externalSource,
      externalId: review.externalId,
    },
    select: { id: true },
  });
}
