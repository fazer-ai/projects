import { Prisma } from "@/../generated/prisma/client";
import {
  ACTIVE_USER_WHERE,
  memberWhere,
} from "@/api/features/core/principals/active-user";
import {
  isProjectAuthorized,
  isProjectVisible,
  type ProjectViewer,
} from "@/api/features/tasks/projects/projects.service";
import {
  addSubscriptions,
  listSubscribers,
  readSubscriber,
  recordSubscriptionChanges,
  recordSubscriptionRemoved,
  removeSubscription,
  type SubscribedEntity,
  type Subscriber,
} from "@/api/features/tasks/subscriptions/subscriptions.store";
import {
  isTaskVisible,
  requireVisibleTask,
  type TaskActor,
  type TaskChange,
  TaskNotFoundError,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";

// NOTE: The subscription routes of a task and of a project: the caller's own subscription, or someone
// else's (fazer-ai/projects#736, #1564). The automatic ones (author, assignee, commenter, mentioned) are
// written by the task and comment services; a project's come from its comments only (commenter,
// mentioned).

// NOTE: `null` when the task is not visible, which the route answers as a 404. The check and the
// list run in one REPEATABLE READ transaction, not a plain pre-check followed by an unguarded
// query: Postgres freezes the snapshot at the transaction's first statement, so the task turning
// invisible between the two cannot leak a subscriber list the check itself would have refused.
export async function listTaskSubscribers(
  viewer: ProjectViewer,
  taskId: bigint,
): Promise<Subscriber[] | null> {
  return prisma.$transaction(
    async (tx) => {
      if (!(await isTaskVisible(viewer, taskId, tx))) return null;
      return listSubscribers(tx, { type: "TASK", id: taskId });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

// NOTE: fazer-ai/projects#736. Who may be put on the list: an active member of the
// organization who sees the task, or the project, an agent through its owner, as in the review's approvers. Anyone else
// is one 404, so the answer does not tell a person who exists elsewhere from one who does not.
async function requireFollower(
  tx: TransactionClient,
  userId: bigint,
  orgId: bigint,
  type: SubscribedEntity["type"],
  sees: (person: ProjectViewer) => Promise<boolean>,
): Promise<void> {
  const refusal = () =>
    new TaskNotFoundError(type === "TASK" ? "person" : "project_person");
  const user = await tx.user.findFirst({
    where: {
      AND: [{ id: userId }, ACTIVE_USER_WHERE, memberWhere(orgId)],
    },
    select: { id: true, ownerId: true },
  });
  if (!user) throw refusal();
  const personId = user.ownerId ?? user.id;
  const visible = await sees({
    userId: personId,
    visibleAs: personId,
    // NOTE: by the organization role, never `users.role` (fazer-ai/projects#646).
    isAdmin: isOrganizationAdmin(await organizationRoleOf(tx, orgId, personId)),
    orgId,
  });
  if (!visible) throw refusal();
}

// NOTE: `tasks.changed` after the commit, for the panels open on the task.
async function told(
  tx: TransactionClient,
  taskId: bigint,
  changes: TaskChange[] | undefined,
): Promise<void> {
  if (!changes) return;
  const { projectId } = await tx.task.findUniqueOrThrow({
    where: { id: taskId },
    select: { projectId: true },
  });
  changes.push(
    ...(await withAudiences(tx, [
      { taskId, projectId, action: "subscribers" },
    ])),
  );
}

// NOTE: Idempotent: MANUAL is added once, next to whatever reasons the person already had. `userId` is
// the caller unless it names someone else (fazer-ai/projects#736).
export async function subscribeToTask(
  taskId: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  userId: bigint = actor.viewer.userId,
  published?: TaskChange[],
): Promise<Subscriber> {
  const { viewer } = actor;
  await requireVisibleTask(tx, viewer, taskId);
  if (userId !== viewer.userId)
    await requireFollower(tx, userId, viewer.orgId, "TASK", (person) =>
      isTaskVisible(person, taskId, tx),
    );
  const entity = { type: "TASK" as const, id: taskId };
  const changes = await addSubscriptions(
    tx,
    viewer.orgId,
    entity,
    [userId],
    "MANUAL",
  );
  const subscriber = await readSubscriber(tx, entity, userId);
  if (!subscriber)
    throw new Error("subscription vanished inside its own write");
  await recordSubscriptionChanges(tx, entity, changes, {
    actorId: viewer.userId,
    via: actor.via,
    orgId: viewer.orgId,
  });
  if (changes.length > 0) await told(tx, taskId, published);
  return subscriber;
}

// NOTE: Removes the person (the caller, or whoever `userId` names) whatever their reasons;
// idempotent, for someone who does not follow it, or does not exist, as well. A later assignment,
// mention or comment subscribes them again, because each of those is a new reason to follow the task.
export async function unsubscribeFromTask(
  taskId: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  userId: bigint = actor.viewer.userId,
  published?: TaskChange[],
): Promise<void> {
  const { viewer } = actor;
  await requireVisibleTask(tx, viewer, taskId);
  const entity = { type: "TASK" as const, id: taskId };
  const reasons = await removeSubscription(tx, entity, userId);
  if (reasons === null) return;
  await recordSubscriptionRemoved(tx, entity, userId, reasons, {
    actorId: viewer.userId,
    via: actor.via,
    orgId: viewer.orgId,
  });
  await told(tx, taskId, published);
}

// NOTE: `projects.changed` after the commit, with the action a comment on the project sends: the thread
// open on it reads the list again with its comments.
async function toldProject(
  tx: TransactionClient,
  projectId: bigint,
  changes: TaskChange[] | undefined,
): Promise<void> {
  changes?.push(
    ...(await withAudiences(tx, [
      { taskId: 0n, projectId, action: "project_comments" },
    ])),
  );
}

// NOTE: fazer-ai/projects#26. A project's subscribers are who a new comment in its thread is
// announced to; the same routes and rules as a task's, on the project's own visibility.

// NOTE: The reauthorization every write runs BEFORE the idempotency ledger, replays included, for
// the credential asking now: by privacy, as a comment on a project does (`authorizeCommentTarget`).
export async function authorizeProjectSubscription(
  viewer: ProjectViewer,
  projectId: bigint,
): Promise<void> {
  if (!(await isProjectAuthorized(viewer, projectId))) {
    throw new TaskNotFoundError("project");
  }
}

// NOTE: Inside the write: share-locked so a concurrent delete either lands first (and is seen) or
// waits for the subscription to commit, as a comment on the project does.
async function requireVisibleProject(
  tx: TransactionClient,
  viewer: ProjectViewer,
  projectId: bigint,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${projectId} FOR SHARE`;
  if (!(await isProjectVisible(viewer, projectId, tx))) {
    throw new TaskNotFoundError("project");
  }
}

// NOTE: `null` when the project is not visible; one REPEATABLE READ transaction, for the same
// reason as `listTaskSubscribers`.
export async function listProjectSubscribers(
  viewer: ProjectViewer,
  projectId: bigint,
): Promise<Subscriber[] | null> {
  return prisma.$transaction(
    async (tx) => {
      if (!(await isProjectVisible(viewer, projectId, tx))) return null;
      return listSubscribers(tx, { type: "PROJECT", id: projectId });
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

// NOTE: the caller, unless `userId` names someone else (fazer-ai/projects#1564), by the task's rules.
export async function subscribeToProject(
  projectId: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  userId: bigint = actor.viewer.userId,
  published?: TaskChange[],
): Promise<Subscriber> {
  const { viewer } = actor;
  await requireVisibleProject(tx, viewer, projectId);
  if (userId !== viewer.userId)
    await requireFollower(tx, userId, viewer.orgId, "PROJECT", (person) =>
      isProjectVisible(person, projectId, tx),
    );
  const entity = { type: "PROJECT" as const, id: projectId };
  const changes = await addSubscriptions(
    tx,
    viewer.orgId,
    entity,
    [userId],
    "MANUAL",
  );
  const subscriber = await readSubscriber(tx, entity, userId);
  if (!subscriber)
    throw new Error("subscription vanished inside its own write");
  await recordSubscriptionChanges(tx, entity, changes, {
    actorId: viewer.userId,
    via: actor.via,
    orgId: viewer.orgId,
  });
  if (changes.length > 0) await toldProject(tx, projectId, published);
  return subscriber;
}

export async function unsubscribeFromProject(
  projectId: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  userId: bigint = actor.viewer.userId,
  published?: TaskChange[],
): Promise<void> {
  const { viewer } = actor;
  await requireVisibleProject(tx, viewer, projectId);
  const entity = { type: "PROJECT" as const, id: projectId };
  const reasons = await removeSubscription(tx, entity, userId);
  if (reasons === null) return;
  await recordSubscriptionRemoved(tx, entity, userId, reasons, {
    actorId: viewer.userId,
    via: actor.via,
    orgId: viewer.orgId,
  });
  await toldProject(tx, projectId, published);
}
