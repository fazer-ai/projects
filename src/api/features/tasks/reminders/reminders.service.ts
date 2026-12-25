import type { ReminderAnchor } from "@/../generated/prisma/client";
import { recordActivity } from "@/api/features/core/activity/activity.service";
import { CANCELLED_ERROR } from "@/api/features/core/jobs/jobs.service";
import {
  ACTIVE_USER_WHERE,
  memberCount,
} from "@/api/features/core/principals/active-user";
import type { ProjectViewer } from "@/api/features/tasks/projects/projects.service";
import {
  cancelReminderJobs,
  isOpen,
  lockTaskStatuses,
  type Occurrence,
  occurrenceOf,
  REMINDER_FIRE_KIND,
  REMINDER_MAX_OFFSET_SECONDS,
  syncReminder,
  type TaskDates,
} from "@/api/features/tasks/reminders/reminders.schedule";
import {
  lockVisibleTask,
  type TaskActor,
  type TaskChange,
  taskVisibleWhere,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";

// A task's reminders (docs/notifications.md): who is reminded, and when. When they actually fire is
// `reminders.schedule.ts`; what firing does is `reminders.jobs.ts`.

export const REMINDERS_PER_TASK_MAX = 20;

export type ReminderRule =
  | "reminder_shape"
  | "reminder_in_past"
  | "reminder_offset"
  | "reminder_recipient"
  | "reminder_not_a_member"
  | "reminder_limit";

export class ReminderRuleError extends Error {
  constructor(readonly rule: ReminderRule) {
    super(`reminder rule violated: ${rule}`);
    this.name = "ReminderRuleError";
  }
}

export class ReminderNotFoundError extends Error {
  constructor() {
    super("reminder not found");
    this.name = "ReminderNotFoundError";
  }
}

export interface ReminderInput {
  remindAt?: string;
  relativeTo?: ReminderAnchor;
  relativeSeconds?: number;
  userId?: bigint;
}

const REMINDER_SELECT = {
  id: true,
  taskId: true,
  orgId: true,
  userId: true,
  kind: true,
  remindAt: true,
  relativeTo: true,
  relativeSeconds: true,
  createdById: true,
  createdAt: true,
  user: { select: { id: true, handle: true, name: true } },
  task: { select: { number: true } },
} as const;

const TASK_DATES_SELECT = {
  dueAt: true,
  startAt: true,
  doneAt: true,
  deletedAt: true,
  status: { select: { category: true } },
} as const;

type ReminderRow = {
  id: bigint;
  taskId: bigint;
  userId: bigint;
  kind: "ABSOLUTE" | "RELATIVE";
  remindAt: Date | null;
  relativeTo: ReminderAnchor | null;
  relativeSeconds: number | null;
  createdById: bigint;
  createdAt: Date;
  user: { id: bigint; handle: string; name: string | null };
  task: { number: bigint };
};

export type ReminderNotFiring = "closed" | "no_date" | "past" | "already_fired";

// NOTE: #828. Why a reminder will not fire for the task as it is now, null when it will. A moment
// already past is `past` whether it reminded or not. `already_fired` is a moment still ahead, on a
// date the reminder already fired for, whoever it was for then.
function notFiringBecause(
  task: TaskDates,
  occurrence: Occurrence | null,
  now: Date,
  fired: ReadonlySet<string>,
): ReminderNotFiring | null {
  if (!isOpen(task)) return "closed";
  if (!occurrence) return "no_date";
  if (occurrence.fireAt.getTime() <= now.getTime()) return "past";
  return fired.has(occurrence.dedupeKey) ? "already_fired" : null;
}

// NOTE: `nextFireAt` is when the reminder fires for the task as it is now, null when it will not,
// and `notFiringBecause` says why.
export function serializeReminder(
  row: ReminderRow,
  task: TaskDates,
  now: Date,
  fired: ReadonlySet<string> = new Set(),
) {
  const occurrence = occurrenceOf(row, task);
  const reason = notFiringBecause(task, occurrence, now, fired);
  return {
    id: row.id.toString(),
    // NOTE: the task's number, its id on the wire (S4b).
    taskId: row.task.number.toString(),
    user: {
      id: row.user.id.toString(),
      handle: row.user.handle,
      name: row.user.name,
    },
    kind: row.kind,
    remindAt: row.remindAt?.toISOString() ?? null,
    relativeTo: row.relativeTo,
    relativeSeconds: row.relativeSeconds,
    nextFireAt:
      occurrence && reason === null ? occurrence.fireAt.toISOString() : null,
    notFiringBecause: reason,
    createdById: row.createdById.toString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export type ReminderView = ReturnType<typeof serializeReminder>;

// NOTE: An instant with its offset (`2026-10-01T09:00:00-03:00` or `...Z`): a reminder is a moment,
// and a date without a time or a relative word would leave the hour to guesswork.
const INSTANT_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

// NOTE: Strict, like the shared date parser: `Temporal.Instant.from` refuses a day or an hour that
// does not exist, where `new Date` rolls it over (30 February becomes 2 March).
function strictInstant(raw: string): Date | null {
  try {
    return new Date(Temporal.Instant.from(raw).epochMilliseconds);
  } catch {
    return null;
  }
}

function parseInput(input: ReminderInput, now: Date) {
  const absolute = input.remindAt !== undefined;
  const relative =
    input.relativeTo !== undefined || input.relativeSeconds !== undefined;
  if (absolute === relative) throw new ReminderRuleError("reminder_shape");
  if (absolute) {
    const raw = input.remindAt as string;
    const at = INSTANT_RE.test(raw) ? strictInstant(raw) : null;
    if (!at) throw new ReminderRuleError("reminder_shape");
    if (at.getTime() <= now.getTime())
      throw new ReminderRuleError("reminder_in_past");
    return {
      kind: "ABSOLUTE" as const,
      remindAt: at,
      relativeTo: null,
      relativeSeconds: null,
    };
  }
  if (input.relativeTo === undefined || input.relativeSeconds === undefined)
    throw new ReminderRuleError("reminder_shape");
  if (
    !Number.isInteger(input.relativeSeconds) ||
    Math.abs(input.relativeSeconds) > REMINDER_MAX_OFFSET_SECONDS
  ) {
    throw new ReminderRuleError("reminder_offset");
  }
  return {
    kind: "RELATIVE" as const,
    remindAt: null,
    relativeTo: input.relativeTo,
    relativeSeconds: input.relativeSeconds,
  };
}

// NOTE: fazer-ai/projects#738. The occurrences these reminders already reminded about: a job that
// ran (DONE, not cancelled) is never revived, so a reminder moved to a later moment of the same
// occurrence will not fire again, and `nextFireAt` says so instead of promising a time.
async function firedKeys(
  tx: TransactionClient,
  rows: ReminderShapeRow[],
  task: TaskDates,
): Promise<Set<string>> {
  const keys = rows
    .map((row) => occurrenceOf(row, task)?.dedupeKey)
    .filter((key): key is string => key !== undefined);
  if (keys.length === 0) return new Set();
  const done = await tx.$queryRaw<Array<{ dedupeKey: string }>>`
    SELECT dedupe_key AS "dedupeKey" FROM jobs
    WHERE kind = ${REMINDER_FIRE_KIND} AND dedupe_key = ANY(${keys}::text[])
      AND status = 'DONE' AND last_error IS DISTINCT FROM ${CANCELLED_ERROR}
  `;
  return new Set(done.map((job) => job.dedupeKey));
}

type ReminderShapeRow = Parameters<typeof occurrenceOf>[0];

export async function listReminders(
  viewer: ProjectViewer,
  taskId: bigint,
  now: Date,
): Promise<ReminderView[] | null> {
  return prisma.$transaction(
    async (tx) => {
      const task = await tx.task.findFirst({
        where: { AND: [{ id: taskId }, taskVisibleWhere(viewer)] },
        select: TASK_DATES_SELECT,
      });
      if (!task) return null;
      const rows = await tx.reminder.findMany({
        where: { taskId },
        orderBy: { id: "asc" },
        select: REMINDER_SELECT,
      });
      const fired = await firedKeys(tx, rows, task);
      return rows.map((row) => serializeReminder(row, task, now, fired));
    },
    { isolationLevel: "RepeatableRead" },
  );
}

// NOTE: The person reminded is the caller's own person (an agent reminds its owner) unless
// `userId` names someone else, who must be an active human who can see the task: a reminder is a
// notification, and a notification about a task nobody can open is noise.
async function requireRecipient(
  tx: TransactionClient,
  userId: bigint,
  taskId: bigint,
  orgId: bigint,
): Promise<void> {
  const user = await tx.user.findFirst({
    where: { id: userId, kind: "HUMAN", ...ACTIVE_USER_WHERE },
    select: { id: true, role: true },
  });
  if (!user) throw new ReminderRuleError("reminder_recipient");
  if ((await memberCount(tx, orgId, [user.id])) === 0) {
    throw new ReminderRuleError("reminder_not_a_member");
  }
  const visible = await tx.task.findFirst({
    where: {
      AND: [
        { id: taskId },
        taskVisibleWhere({
          userId: user.id,
          visibleAs: user.id,
          // NOTE: by the organization role, never `users.role` (fazer-ai/projects#646).
          isAdmin: isOrganizationAdmin(
            await organizationRoleOf(tx, orgId, user.id),
          ),
          orgId,
        }),
      ],
    },
    select: { id: true },
  });
  if (!visible) throw new ReminderRuleError("reminder_recipient");
}

// NOTE: fazer-ai/projects#738. A reminder written is the task's news to whoever has it open, so the
// panel's list follows it like the rest of the panel: `tasks.changed` after the commit.
async function told(
  tx: TransactionClient,
  projectId: bigint,
  taskId: bigint,
  changes: TaskChange[] | undefined,
): Promise<void> {
  if (!changes) return;
  changes.push(
    ...(await withAudiences(tx, [{ taskId, projectId, action: "updated" }])),
  );
}

export async function addReminder(
  taskId: bigint,
  input: ReminderInput,
  actor: TaskActor,
  tx: TransactionClient,
  now: Date,
  changes?: TaskChange[],
): Promise<ReminderView> {
  const locked = await lockVisibleTask(tx, actor.viewer, taskId);
  const shape = parseInput(input, now);
  const userId = input.userId ?? actor.viewer.visibleAs;
  await requireRecipient(tx, userId, taskId, actor.viewer.orgId);
  const existing = await tx.reminder.count({ where: { taskId } });
  if (existing >= REMINDERS_PER_TASK_MAX)
    throw new ReminderRuleError("reminder_limit");
  const row = await tx.reminder.create({
    data: {
      taskId,
      userId,
      createdById: actor.viewer.userId,
      orgId: actor.viewer.orgId,
      ...shape,
    },
    select: REMINDER_SELECT,
  });
  await lockTaskStatuses(tx, [taskId]);
  const task = await tx.task.findUniqueOrThrow({
    where: { id: taskId },
    select: TASK_DATES_SELECT,
  });
  await syncReminder(tx, row, task, now);
  const view = serializeReminder(row, task, now);
  await told(tx, locked.projectId, taskId, changes);
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "TASK",
    entityId: taskId,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "reminder.added",
    after: {
      kind: view.kind,
      remindAt: view.remindAt,
      relativeTo: view.relativeTo,
      relativeSeconds: view.relativeSeconds,
      userId: view.user.id,
    },
    meta: { reminderId: view.id },
  });
  return view;
}

export async function removeReminder(
  taskId: bigint,
  reminderId: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<void> {
  const locked = await lockVisibleTask(tx, actor.viewer, taskId);
  const row = await tx.reminder.findFirst({
    where: { id: reminderId, taskId },
    select: REMINDER_SELECT,
  });
  if (!row) throw new ReminderNotFoundError();
  await cancelReminderJobs(tx, reminderId);
  await tx.reminder.delete({ where: { id: reminderId } });
  await told(tx, locked.projectId, taskId, changes);
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "TASK",
    entityId: taskId,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "reminder.removed",
    before: {
      kind: row.kind,
      remindAt: row.remindAt?.toISOString() ?? null,
      relativeTo: row.relativeTo,
      relativeSeconds: row.relativeSeconds,
      userId: row.userId.toString(),
    },
    meta: { reminderId: row.id.toString() },
  });
}

// NOTE: fazer-ai/projects#738. A real update: the reminder keeps its id. Any subset of the POST's
// fields; a shape named in the body replaces the other shape's fields, and a relative reminder may
// change only its anchor or only its offset. `remindAt` is held to the future only when the body
// moves it (an absolute reminder that already fired can still change who it was for), and the
// person reminded is checked only when the body names one. Who may edit is who may remove: anyone
// whose credential writes and who sees the task. Re-planned in the same transaction
// (`syncReminder`): a moved reminder never fires at its old moment and a DONE job stays DONE. An
// update that changes nothing writes nothing.
export async function updateReminder(
  taskId: bigint,
  reminderId: bigint,
  input: ReminderInput,
  actor: TaskActor,
  tx: TransactionClient,
  now: Date,
  changes?: TaskChange[],
): Promise<ReminderView> {
  const locked = await lockVisibleTask(tx, actor.viewer, taskId);
  const row = await tx.reminder.findFirst({
    where: { id: reminderId, taskId },
    select: REMINDER_SELECT,
  });
  if (!row) throw new ReminderNotFoundError();
  const absolute = input.remindAt !== undefined;
  const relative =
    input.relativeTo !== undefined || input.relativeSeconds !== undefined;
  if (absolute && relative) throw new ReminderRuleError("reminder_shape");
  let shape: {
    kind: "ABSOLUTE" | "RELATIVE";
    remindAt: Date | null;
    relativeTo: ReminderAnchor | null;
    relativeSeconds: number | null;
  } = {
    kind: row.kind,
    remindAt: row.remindAt,
    relativeTo: row.relativeTo,
    relativeSeconds: row.relativeSeconds,
  };
  if (absolute) shape = parseInput({ remindAt: input.remindAt }, now);
  if (relative) {
    const kept = row.kind === "RELATIVE";
    shape = parseInput(
      {
        relativeTo:
          input.relativeTo ??
          (kept ? (row.relativeTo ?? undefined) : undefined),
        relativeSeconds:
          input.relativeSeconds ??
          (kept ? (row.relativeSeconds ?? undefined) : undefined),
      },
      now,
    );
  }
  const userId = input.userId ?? row.userId;
  if (input.userId !== undefined && input.userId !== row.userId) {
    await requireRecipient(tx, userId, taskId, actor.viewer.orgId);
  }
  await lockTaskStatuses(tx, [taskId]);
  const task = await tx.task.findUniqueOrThrow({
    where: { id: taskId },
    select: TASK_DATES_SELECT,
  });
  const moved =
    shape.kind !== row.kind ||
    shape.remindAt?.getTime() !== row.remindAt?.getTime() ||
    shape.relativeTo !== row.relativeTo ||
    shape.relativeSeconds !== row.relativeSeconds;
  if (!moved && userId === row.userId)
    return serializeReminder(row, task, now, await firedKeys(tx, [row], task));
  const updated = await tx.reminder.update({
    where: { id: reminderId },
    data: { ...shape, userId },
    select: REMINDER_SELECT,
  });
  // NOTE: a job's key carries the occurrence's anchor, not its moment, so a new offset on the same
  // date keeps the key and `syncReminder` alone would leave the job at the old moment. What is
  // still pending goes first; a job already DONE (that occurrence was reminded) is not touched, so
  // it stays DONE. A change of person alone keeps the job: the run reads who to remind.
  if (moved) {
    await cancelReminderJobs(tx, reminderId);
    // NOTE: a job that gave up (FAILED or DEAD after its retries) never reminded anyone, and the
    // person just asked for a new moment: it goes, so `syncReminder` plans the occurrence again
    // (Codex r6 on #827). Only a write that moves the reminder does this, never every task write.
    await tx.$executeRaw`
      DELETE FROM jobs
      WHERE kind = ${REMINDER_FIRE_KIND}
        AND starts_with(dedupe_key, ${`reminder:${reminderId}:`})
        AND status IN ('FAILED', 'DEAD')
    `;
  }
  await syncReminder(tx, updated, task, now);
  const view = serializeReminder(
    updated,
    task,
    now,
    await firedKeys(tx, [updated], task),
  );
  await told(tx, locked.projectId, taskId, changes);
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "TASK",
    entityId: taskId,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "reminder.updated",
    before: {
      kind: row.kind,
      remindAt: row.remindAt?.toISOString() ?? null,
      relativeTo: row.relativeTo,
      relativeSeconds: row.relativeSeconds,
      userId: row.userId.toString(),
    },
    after: {
      kind: view.kind,
      remindAt: view.remindAt,
      relativeTo: view.relativeTo,
      relativeSeconds: view.relativeSeconds,
      userId: view.user.id,
    },
    meta: { reminderId: view.id },
  });
  return view;
}
