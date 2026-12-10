import {
  type JobHandler,
  registerJobHandler,
} from "@/api/features/core/jobs/jobs.service";
import { ACTIVE_USER_WHERE } from "@/api/features/core/principals/active-user";
import {
  announceNotifications,
  createNotifications,
} from "@/api/features/notifications/notifications.service";
import {
  lockTaskStatuses,
  occurrenceOf,
  REMINDER_FIRE_KIND,
} from "@/api/features/tasks/reminders/reminders.schedule";
import { taskVisibleWhere } from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";
import { formatInstant } from "@/shared/dates";
import {
  isOrganizationAdmin,
  organizationRoleOf,
} from "@/shared/organizations";

// NOTE: A reminder's occurrence came due. Everything is checked again against the task as it is NOW
// (the reminder still exists, the task is open, this job's occurrence is still the current one, the
// person still sees the task), and then the notifications are written with the job's own dedupeKey
// as their base: a run repeated after a crash (claimed, then the process died before DONE) finds the
// rows already there and creates nothing. Sending is the `notification_deliver` job's, which is
// where the one residual duplicate can happen (docs/jobs.md, "the residual window").
//
// NOTE: The checks and the write are one transaction that first takes `FOR SHARE` on the task and
// then on the reminder, the order a task write takes them in. Checked outside it, a reminder
// removed, or a task completed or moved, between the read and the write still produced the
// notification; under the share locks such a write waits for this one to commit, or this one reads
// what it committed (READ COMMITTED reads the latest row after the lock is granted) and stops. The
// task's status row comes next, FOR SHARE (`lockTaskStatuses`), before its category is read: a
// recategorization from TODO to CANCELED holds that row, and without it the run read the old open
// category and reminded about a task that closed with it (Codex r20 on fazer-ai/projects#92).
const fireReminder: JobHandler = async (job, { now }) => {
  const payload = job.payload as { reminderId?: string };
  if (!payload.reminderId || !/^\d+$/.test(payload.reminderId))
    return { result: "done" };
  const reminderId = BigInt(payload.reminderId);
  const created = await prisma.$transaction(async (tx) => {
    const [head] = await tx.$queryRaw<Array<{ taskId: bigint }>>`
      SELECT task_id AS "taskId" FROM reminders WHERE id = ${reminderId}
    `;
    if (!head) return [];
    await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${head.taskId} FOR SHARE`;
    const locked = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM reminders WHERE id = ${reminderId} FOR SHARE
    `;
    if (locked.length === 0) return [];
    await lockTaskStatuses(tx, [head.taskId]);
    const reminder = await tx.reminder.findUnique({
      where: { id: reminderId },
      select: {
        id: true,
        taskId: true,
        userId: true,
        orgId: true,
        kind: true,
        remindAt: true,
        relativeTo: true,
        relativeSeconds: true,
        createdById: true,
        user: { select: { role: true } },
        task: {
          select: {
            id: true,
            number: true,
            title: true,
            projectId: true,
            dueAt: true,
            startAt: true,
            doneAt: true,
            deletedAt: true,
            timezone: true,
            status: { select: { category: true } },
            project: { select: { id: true, number: true, title: true } },
          },
        },
      },
    });
    if (!reminder) return [];
    const occurrence = occurrenceOf(reminder, reminder.task);
    if (!occurrence || occurrence.dedupeKey !== job.dedupeKey) return [];
    // NOTE: fazer-ai/projects#738. A reminder moved later on the same date keeps its job's key (it
    // carries the anchor), and a run claimed before the move may only now get the task's lock: its
    // moment is no longer due, so it stops and the re-planned job reminds at the new one.
    if (occurrence.fireAt.getTime() > now.getTime()) return [];
    // NOTE: and a run whose claim a reminder write cancelled (moved earlier, or away and back) no
    // longer owns its job (docs/jobs.md): read under the task's lock, after that write committed.
    const [owned] = await tx.$queryRaw<Array<{ ok: boolean }>>`
      SELECT (status = 'CLAIMED' AND claim_seq = ${job.claimSeq}) AS ok
      FROM jobs WHERE id = ${job.id}
    `;
    if (!owned?.ok) return [];
    const recipient = await tx.user.findFirst({
      where: { id: reminder.userId, kind: "HUMAN", ...ACTIVE_USER_WHERE },
      select: { id: true },
    });
    if (!recipient) return [];
    const visible = await tx.task.findFirst({
      where: {
        AND: [
          { id: reminder.taskId },
          taskVisibleWhere({
            userId: reminder.userId,
            visibleAs: reminder.userId,
            // NOTE: by the organization role, never `users.role` (fazer-ai/projects#646).
            isAdmin: isOrganizationAdmin(
              await organizationRoleOf(tx, reminder.orgId, reminder.userId),
            ),
            orgId: reminder.orgId,
          }),
        ],
      },
      select: { id: true },
    });
    if (!visible) return [];
    const { task } = reminder;
    return createNotifications(
      tx,
      [
        {
          userId: reminder.userId,
          orgId: reminder.orgId,
          kind: "reminder",
          dedupeBase: job.dedupeKey,
          actorId: null,
          activityId: null,
          entityType: "TASK",
          entityId: task.id,
          payload: {
            // NOTE: by number, the ids on the wire (S4b).
            task: {
              id: task.number.toString(),
              title: task.title,
              projectId: task.project.number.toString(),
            },
            project: {
              id: task.project.number.toString(),
              title: task.project.title,
            },
            ...(task.dueAt
              ? { dueAt: formatInstant(task.dueAt, task.timezone) }
              : {}),
            reminderId: reminder.id.toString(),
            occurrence: occurrence.anchor.toISOString(),
          },
        },
      ],
      now,
    );
  });
  announceNotifications(created);
  return { result: "done" };
};

export function registerReminderJobs(): void {
  registerJobHandler(REMINDER_FIRE_KIND, fireReminder);
}
