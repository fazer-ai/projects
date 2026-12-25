import type {
  ReminderAnchor,
  ReminderKind,
  StatusCategory,
} from "@/../generated/prisma/client";
import { cancelJob, upsertJob } from "@/api/features/core/jobs/jobs.service";
import { CLOSING } from "@/api/features/tasks/statuses/statuses.rules";
import type { TransactionClient } from "@/api/lib/tx";

// When each reminder fires, and the job that fires it (docs/notifications.md). A reminder fires once
// per OCCURRENCE: the job's dedupeKey names it (`reminder:<id>:<anchor in ms>`, the anchor being the
// due or start date a relative reminder counts from, or the absolute instant), so scheduling the
// same occurrence twice lands on one row, and a roll that moves the task to its next date is a new
// key. Every write that can move a task's dates, close it, reopen it or delete it calls
// `syncTaskReminders` in its own transaction (through `inTransaction` in the tasks service): the
// previous occurrence's job is cancelled and the next one scheduled, or neither commits.

export const REMINDER_FIRE_KIND = "reminder_fire";

// NOTE: A reminder may point up to a year before or after its anchor: further than that is a
// different date, not a reminder of this one.
export const REMINDER_MAX_OFFSET_SECONDS = 366 * 24 * 60 * 60;

export interface ReminderShape {
  id: bigint;
  kind: ReminderKind;
  remindAt: Date | null;
  relativeTo: ReminderAnchor | null;
  relativeSeconds: number | null;
}

export interface TaskDates {
  dueAt: Date | null;
  startAt: Date | null;
  doneAt: Date | null;
  deletedAt: Date | null;
  status: { category: StatusCategory };
}

export interface Occurrence {
  dedupeKey: string;
  fireAt: Date;
  anchor: Date;
}

export function reminderKeyPrefix(reminderId: bigint): string {
  return `reminder:${reminderId}:`;
}

// NOTE: The same reading of "open" as `openTaskWhere` (not done, not in a closing status, not in the
// trash): a closed task reminds nobody. The tasks service imports this module, so it restates the
// predicate over the same `CLOSING` list instead of importing it back.
export function isOpen(task: TaskDates): boolean {
  return (
    task.doneAt === null &&
    task.deletedAt === null &&
    !CLOSING.includes(task.status.category)
  );
}

// NOTE: The occurrence a reminder is about for the task as it is now, or null when it has none: a
// closed task, a relative reminder whose anchor date is empty.
export function occurrenceOf(
  reminder: ReminderShape,
  task: TaskDates,
): Occurrence | null {
  if (!isOpen(task)) return null;
  if (reminder.kind === "ABSOLUTE") {
    if (!reminder.remindAt) return null;
    return {
      dedupeKey: `${reminderKeyPrefix(reminder.id)}${reminder.remindAt.getTime()}`,
      fireAt: reminder.remindAt,
      anchor: reminder.remindAt,
    };
  }
  const anchor = reminder.relativeTo === "START" ? task.startAt : task.dueAt;
  if (!anchor || reminder.relativeSeconds === null) return null;
  return {
    dedupeKey: `${reminderKeyPrefix(reminder.id)}${anchor.getTime()}`,
    fireAt: new Date(anchor.getTime() + reminder.relativeSeconds * 1000),
    anchor,
  };
}

// NOTE: For each reminder of these tasks: cancel every live job of an occurrence that is no longer
// the current one, and schedule the current one when it has no job yet and is still ahead. A job
// already DONE for the current occurrence stays DONE (that occurrence was reminded; moving the date
// away and back does not remind twice), except one that was cancelled while it ran, which never
// reminded anyone. An occurrence whose moment already passed is not scheduled late.
export async function syncTaskReminders(
  tx: TransactionClient,
  taskIds: readonly bigint[],
  now: Date,
): Promise<void> {
  if (taskIds.length === 0) return;
  const withReminders = await tx.reminder.findMany({
    where: { taskId: { in: [...new Set(taskIds)] } },
    distinct: ["taskId"],
    select: { taskId: true },
  });
  if (withReminders.length === 0) return;
  const scheduled = withReminders.map((row) => row.taskId);
  await lockTaskStatuses(tx, scheduled);
  const reminders = await tx.reminder.findMany({
    where: { taskId: { in: scheduled } },
    select: {
      id: true,
      taskId: true,
      orgId: true,
      kind: true,
      remindAt: true,
      relativeTo: true,
      relativeSeconds: true,
      task: {
        select: {
          dueAt: true,
          startAt: true,
          doneAt: true,
          deletedAt: true,
          status: { select: { category: true } },
        },
      },
    },
  });
  for (const reminder of reminders) {
    await syncReminder(tx, reminder, reminder.task, now);
  }
}

// NOTE: Takes each task's status row FOR SHARE, in id order, before its category is read to plan
// a reminder. Recategorizing a status (`replaceStatuses`, CANCELED to TODO and back) updates that
// row and then re-plans the reminders of the tasks on it, and the two locks conflict, so either
// the recategorization commits first and the category read here is the new one, or this write
// commits first and the recategorization's own search for reminders finds what it added. Without
// it, a reminder added (or a task moved onto the status) while the recategorization was open read
// the old closed category, the recategorization's search did not see the uncommitted reminder,
// both committed, and the open task was left with no job to remind it (Codex r15 on
// fazer-ai/projects#92). Only a task with reminders pays for it.
export async function lockTaskStatuses(
  tx: TransactionClient,
  taskIds: readonly bigint[],
): Promise<void> {
  if (taskIds.length === 0) return;
  await tx.$queryRaw`
    SELECT s.id FROM task_statuses s
    WHERE s.id IN (SELECT t.status_id FROM tasks t WHERE t.id = ANY(${[...taskIds]}::bigint[]))
    ORDER BY s.id
    FOR SHARE
  `;
}

export async function syncReminder(
  tx: TransactionClient,
  reminder: ReminderShape & { taskId: bigint; orgId: bigint },
  task: TaskDates,
  now: Date,
): Promise<Occurrence | null> {
  const occurrence = occurrenceOf(reminder, task);
  const prefix = reminderKeyPrefix(reminder.id);
  const jobs = await tx.$queryRaw<
    Array<{ dedupeKey: string; status: string; lastError: string | null }>
  >`
    SELECT dedupe_key AS "dedupeKey", status::text AS status, last_error AS "lastError"
    FROM jobs
    WHERE kind = ${REMINDER_FIRE_KIND} AND starts_with(dedupe_key, ${prefix})
  `;
  for (const job of jobs) {
    if (job.dedupeKey === occurrence?.dedupeKey) continue;
    if (job.status === "PENDING" || job.status === "CLAIMED") {
      await cancelJob(tx, REMINDER_FIRE_KIND, job.dedupeKey);
    }
  }
  if (!occurrence || occurrence.fireAt.getTime() <= now.getTime())
    return occurrence;
  const current = jobs.find((job) => job.dedupeKey === occurrence.dedupeKey);
  const revivable =
    current === undefined ||
    (current.status === "DONE" && current.lastError === "cancelled");
  if (revivable) {
    await upsertJob(tx, {
      kind: REMINDER_FIRE_KIND,
      dedupeKey: occurrence.dedupeKey,
      // NOTE: A reminder's job is its organization's (docs/organizations.md, section 3.1).
      orgId: reminder.orgId,
      payload: {
        reminderId: reminder.id.toString(),
        taskId: reminder.taskId.toString(),
        anchor: occurrence.anchor.toISOString(),
      },
      runAt: occurrence.fireAt,
    });
  }
  return occurrence;
}

// NOTE: Removing a reminder cancels whatever it still had scheduled.
export async function cancelReminderJobs(
  tx: TransactionClient,
  reminderId: bigint,
): Promise<void> {
  const jobs = await tx.$queryRaw<Array<{ dedupeKey: string }>>`
    SELECT dedupe_key AS "dedupeKey" FROM jobs
    WHERE kind = ${REMINDER_FIRE_KIND}
      AND starts_with(dedupe_key, ${reminderKeyPrefix(reminderId)})
      AND status IN ('PENDING', 'CLAIMED')
  `;
  for (const job of jobs) {
    await cancelJob(tx, REMINDER_FIRE_KIND, job.dedupeKey);
  }
}
