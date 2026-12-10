import type { StatusCategory } from "@/../generated/prisma/client";
import {
  activitiesLast,
  type RecordActivityInput,
  recordActivities,
} from "@/api/features/core/activity/activity.service";
import { isUniqueViolationOn } from "@/api/features/core/principals/principals.service";
import {
  publishStatusesChange,
  publishTaskChange,
} from "@/api/features/realtime/realtime.service";
import { normalizeColor } from "@/api/features/tasks/projects/projects.rules";
import {
  type ProjectViewer,
  visibleWhere,
} from "@/api/features/tasks/projects/projects.service";
import { syncTaskReminders } from "@/api/features/tasks/reminders/reminders.schedule";
import { openReviewWhere } from "@/api/features/tasks/reviews/reviews.rules";
import { settleReviews } from "@/api/features/tasks/reviews/reviews.service";
import {
  CLOSING,
  type StatusEntry,
  type StatusListProblem,
  statusListProblem,
} from "@/api/features/tasks/statuses/statuses.rules";
import {
  type TaskActor,
  type TaskChange,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import { clock } from "@/api/lib/clock";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: The ordered list of statuses of a workflow (see `TaskWorkflow`). The default workflow's was
// seeded by the migration; a list is replaced as a whole by `replaceStatuses`, which `PUT /statuses`
// calls on the default workflow.

export const STATUS_SORT_STEP = 1024;

export type StatusRule =
  | StatusListProblem
  | "name_blank"
  | "unknown_status"
  | "status_in_use"
  | "category_in_use";

export class StatusRuleError extends Error {
  constructor(readonly rule: StatusRule) {
    super(`status rule violated: ${rule}`);
    this.name = "StatusRuleError";
  }
}

export interface StatusDetail {
  id: string;
  workflowId: string;
  name: string;
  category: StatusCategory;
  color: string | null;
  sortOrder: number;
  isDefault: boolean;
  externalId: string | null;
}

const STATUS_SELECT = {
  id: true,
  workflowId: true,
  name: true,
  category: true,
  color: true,
  sortOrder: true,
  isDefault: true,
  externalId: true,
} as const;

type StatusRow = {
  id: bigint;
  workflowId: bigint;
  name: string;
  category: StatusCategory;
  color: string | null;
  sortOrder: number;
  isDefault: boolean;
  externalId: string | null;
};

function serializeStatus(row: StatusRow): StatusDetail {
  return {
    id: row.id.toString(),
    workflowId: row.workflowId.toString(),
    name: row.name,
    category: row.category,
    color: row.color,
    sortOrder: row.sortOrder,
    isDefault: row.isDefault,
    externalId: row.externalId,
  };
}

// NOTE: an organization's default workflow, one per organization (docs/organizations.md, section 5).
// Every writer of a project or a status that has no workflow from elsewhere passes this one: the
// column default names organization 1's, which the composite key refuses for any other.
export async function defaultWorkflowId(
  orgId: bigint,
  client?: TransactionClient,
): Promise<bigint> {
  const workflow = await (client ?? prisma).taskWorkflow.findFirstOrThrow({
    where: { orgId, isDefault: true },
    select: { id: true },
  });
  return workflow.id;
}

// NOTE: The workflow of a project this viewer can see, null when it cannot (a 404 for the caller).
export async function projectWorkflowId(
  viewer: ProjectViewer,
  projectId: bigint,
  client?: TransactionClient,
): Promise<bigint | null> {
  const project = await (client ?? prisma).project.findFirst({
    where: { AND: [{ id: projectId }, visibleWhere(viewer)] },
    select: { workflowId: true },
  });
  return project?.workflowId ?? null;
}

export async function listStatuses(
  workflowId: bigint,
  client?: TransactionClient,
): Promise<StatusDetail[]> {
  const rows = await (client ?? prisma).taskStatus.findMany({
    where: { workflowId },
    select: STATUS_SELECT,
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
  });
  return rows.map(serializeStatus);
}

// NOTE: Every workflow's statuses, the default workflow's first and then by workflow, each list in
// its own order: what a client needs to draw any task's status and to offer the statuses of the
// task's own workflow, whichever project the task is in.
export async function listAllStatuses(
  orgId: bigint,
  client?: TransactionClient,
): Promise<StatusDetail[]> {
  const rows = await (client ?? prisma).taskStatus.findMany({
    where: { orgId },
    select: STATUS_SELECT,
    orderBy: [
      { workflow: { isDefault: "desc" } },
      { workflowId: "asc" },
      { sortOrder: "asc" },
      { id: "asc" },
    ],
  });
  return rows.map(serializeStatus);
}

export interface StatusInput extends StatusEntry {
  sortOrder?: number;
}

// NOTE: The order of the new list is the order it was sent in, unless EVERY entry carries a
// `sortOrder`, in which case it is sorted by that (a tie keeps the list order): a client that
// round-trips what GET returned and edits the numbers gets what it meant, and one that just
// reorders the array does too. Either way the stored values are renumbered in steps of 1024.
function orderOf(entries: readonly StatusInput[]): StatusInput[] {
  if (!entries.every((entry) => entry.sortOrder !== undefined)) {
    return [...entries];
  }
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort(
      (a, b) =>
        (a.entry.sortOrder as number) - (b.entry.sortOrder as number) ||
        a.index - b.index,
    )
    .map(({ entry }) => entry);
}

type StatusFields = Omit<StatusRow, "id" | "workflowId">;

// NOTE: The check before the writes reads the other workflows' external ids, but two replacements
// of DIFFERENT workflows hold different locks, so both can pass it for the same new value; the
// unique index refuses the second, and that is the same refusal, never a 500 (Codex r9 on #580).
// NOTE: the index that refusal comes from, by name: per organization since fazer-ai/projects#645
// (S2c). An integration test reads it from the catalog, so a rename here cannot leave a 500.
export const STATUS_EXTERNAL_ID_INDEX = "task_statuses_org_id_external_id_key";

async function refuseTakenExternalId<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (isUniqueViolationOn(error, STATUS_EXTERNAL_ID_INDEX)) {
      throw new StatusRuleError("duplicate_external_id");
    }
    throw error;
  }
}

// NOTE: Replaces the whole list by id: an entry with an `id` updates that status, one without
// creates a new one, and a status left out is deleted. Refused (422, nothing written) when the
// list breaks a rule of its own (see `statusListProblem`), names an id that does not exist,
// removes a status some task uses (the trash included: the row still points at it), or moves a
// status in use into or out of DONE, which would leave its tasks done without `doneAt` or open
// with one. The rows are locked first, so no task can take a status between the check and the
// delete.
export async function replaceStatuses(
  workflowId: bigint,
  input: readonly StatusInput[],
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<StatusDetail[]> {
  const problem = statusListProblem(input);
  if (problem) throw new StatusRuleError(problem);
  if (input.some((entry) => !entry.name.trim())) {
    throw new StatusRuleError("name_blank");
  }
  const run = async (tx: TransactionClient, into: TaskChange[] | undefined) => {
    // NOTE: the workflow row first, then its statuses, in both paths that replace a list
    // (`PUT /statuses` here, `PUT /workflows/:id/statuses` through `lockEditable`): a new status's
    // insert takes a key-share lock on the workflow, so taking it after the statuses would deadlock
    // with the other path holding the workflow and waiting on them (Codex r6 on #580).
    await tx.$queryRaw`SELECT "id" FROM "task_workflows" WHERE "id" = ${workflowId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "task_statuses" WHERE "workflow_id" = ${workflowId} ORDER BY "id" FOR UPDATE`;
    const existing = (await tx.taskStatus.findMany({
      where: { workflowId },
      select: STATUS_SELECT,
    })) as StatusRow[];
    const byId = new Map(existing.map((row) => [row.id, row]));
    for (const entry of input) {
      if (entry.id !== undefined && !byId.has(entry.id)) {
        throw new StatusRuleError("unknown_status");
      }
    }
    const kept = new Set(
      input.flatMap((entry) => (entry.id === undefined ? [] : [entry.id])),
    );
    const removed = existing.filter((row) => !kept.has(row.id));
    const inUse = await statusesInUse(
      tx,
      existing.map((row) => row.id),
    );
    if (removed.some((row) => inUse.has(row.id))) {
      throw new StatusRuleError("status_in_use");
    }
    // NOTE: an external id is unique across every workflow, so one another workflow's status holds
    // is the same refusal as a repeat within the list, never the index's 500 (Codex r7 on #580).
    // NOTE: every non-null value, "" included, as `statusListProblem` reads them (Codex r8 on #580).
    const externalIds = input.flatMap((entry) =>
      entry.externalId == null ? [] : [entry.externalId],
    );
    if (
      externalIds.length > 0 &&
      (await tx.taskStatus.findFirst({
        where: {
          orgId: actor.viewer.orgId,
          externalSource: null,
          externalId: { in: externalIds },
          workflowId: { not: workflowId },
        },
        select: { id: true },
      }))
    ) {
      throw new StatusRuleError("duplicate_external_id");
    }

    const plan = orderOf(input).map((entry, index) => {
      const fields: StatusFields = {
        name: entry.name.trim(),
        category: entry.category,
        color: entry.color ? normalizeColor(entry.color) : null,
        sortOrder: STATUS_SORT_STEP * (index + 1),
        isDefault: entry.isDefault === true,
        externalId: entry.externalId ?? null,
      };
      return { id: entry.id, fields };
    });
    for (const { id, fields } of plan) {
      const row = id === undefined ? undefined : byId.get(id);
      if (!row || !inUse.has(row.id)) continue;
      if ((row.category === "DONE") !== (fields.category === "DONE")) {
        throw new StatusRuleError("category_in_use");
      }
    }

    const activities: RecordActivityInput[] = [];
    const base = {
      entityType: "STATUS" as const,
      actorId: actor.viewer.userId,
      actorVia: actor.via,
    };
    for (const row of removed) {
      await tx.taskStatus.delete({ where: { id: row.id } });
      activities.push({
        orgId: actor.viewer.orgId,
        ...base,
        entityId: row.id,
        action: "status.deleted",
        before: serializeStatus(row),
      });
    }
    // NOTE: The default moves in two steps: the partial unique index allows one `is_default` row at
    // a time and is checked per statement, so the old default lets go before the new one takes it.
    for (const { id, fields } of plan) {
      const row = id === undefined ? undefined : byId.get(id);
      if (row?.isDefault && !fields.isDefault) {
        await tx.taskStatus.update({
          where: { id: row.id },
          data: { isDefault: false },
        });
      }
    }
    // NOTE: `externalId` moves in two steps too, same reason as `isDefault` above: its unique index
    // is checked per statement, not deferred to commit, so two statuses trading values (or an
    // earlier entry claiming what a later one is about to release) would violate it mid-replacement.
    // Releasing every changing `externalId` to `null` first (the column allows many, since the
    // index is a plain unique one, not partial) means no update below ever collides with a value
    // another row in this same replacement is about to give up.
    for (const { id, fields } of plan) {
      const row = id === undefined ? undefined : byId.get(id);
      if (
        row &&
        row.externalId !== null &&
        row.externalId !== fields.externalId
      ) {
        await tx.taskStatus.update({
          where: { id: row.id },
          data: { externalId: null },
        });
      }
    }
    for (const { id, fields } of plan) {
      const row = id === undefined ? undefined : byId.get(id);
      if (!row) {
        const created = await refuseTakenExternalId(() =>
          tx.taskStatus.create({
            data: { ...fields, workflowId, orgId: actor.viewer.orgId },
            select: { id: true },
          }),
        );
        activities.push({
          orgId: actor.viewer.orgId,
          ...base,
          entityId: created.id,
          action: "status.created",
          after: { ...fields, workflowId: workflowId.toString() },
        });
        continue;
      }
      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};
      for (const key of Object.keys(fields) as Array<keyof StatusFields>) {
        if (row[key] !== fields[key]) {
          before[key] = row[key];
          after[key] = fields[key];
        }
      }
      if (Object.keys(after).length === 0) continue;
      await refuseTakenExternalId(() =>
        tx.taskStatus.update({ where: { id: row.id }, data: fields }),
      );
      activities.push({
        orgId: actor.viewer.orgId,
        ...base,
        entityId: row.id,
        action: "status.updated",
        before,
        after,
      });
    }
    // NOTE: A status moved across the open/closed line (CANCELED to TODO or IN_PROGRESS, or back;
    // DONE in use is refused above) opens or closes every task on it without passing through the
    // task writes, which are what re-plan reminders (`inTransaction`). So the tasks on it that have
    // reminders are re-planned here, in the same transaction: reopened ones get their next
    // reminder scheduled, closed ones have it cancelled.
    const crossed = plan.flatMap(({ id, fields }) => {
      const row = id === undefined ? undefined : byId.get(id);
      return row &&
        CLOSING.includes(row.category) !== CLOSING.includes(fields.category)
        ? [row.id]
        : [];
    });
    if (crossed.length > 0) {
      const affected = await tx.reminder.findMany({
        where: { task: { statusId: { in: crossed } } },
        distinct: ["taskId"],
        select: { taskId: true },
      });
      await syncTaskReminders(
        tx,
        affected.map((row) => row.taskId),
        new Date(clock.now().epochMilliseconds),
      );
    }
    // NOTE: fazer-ai/projects#260. A status turned into a closing one closes the tasks on it, and
    // a closed task waits on nobody's review: their requests end here, as when a task is cancelled
    // one by one. This transaction holds the status rows, which a task write holding its task may
    // be waiting on, so like every write it takes only the tasks nobody holds (`settleReviews`) and
    // the planner's sweep ends the rest; meanwhile a request on a task that is not open cannot be
    // answered.
    const closed = plan.flatMap(({ id, fields }) => {
      const row = id === undefined ? undefined : byId.get(id);
      return row &&
        !CLOSING.includes(row.category) &&
        CLOSING.includes(fields.category)
        ? [row.id]
        : [];
    });
    if (closed.length > 0) {
      const waiting = await tx.taskWait.findMany({
        where: { ...openReviewWhere(), task: { statusId: { in: closed } } },
        select: { taskId: true },
      });
      const ended = await settleReviews(
        tx,
        waiting.map((wait) => wait.taskId),
        {
          userId: actor.viewer.userId,
          visibleAs: actor.viewer.visibleAs,
          via: actor.via,
          orgId: actor.viewer.orgId,
        },
      );
      // NOTE: the tabs showing those tasks hear of it once this commits (`tasks.changed`), from
      // whoever owns the commit: the caller's list, or this function when the transaction is its
      // own. Only the tasks whose request ended; a status changing category announces no task.
      into?.push(...(await withAudiences(tx, ended)));
    }
    const result = await listStatuses(workflowId, tx);
    // NOTE: One batch insert, not `recordActivity` per status: a replace that creates, updates and
    // deletes several statuses at once would otherwise hold the first activity's row uncommitted
    // for the whole loop, the same class of bug documented on `recordActivities`.
    await recordActivities(tx, activities);
    return result;
  };
  // NOTE: every activity of the replace is held to its end (`activitiesLast`): the settling above
  // takes time, and its own activities are not the only ones that must not wait behind it.
  const held = (tx: TransactionClient, into: TaskChange[] | undefined) =>
    activitiesLast(tx, () => run(tx, into));
  if (client) return held(client, changes);
  const pending: TaskChange[] = [];
  const result = await prisma.$transaction((tx) => held(tx, pending));
  for (const change of pending) publishTaskChange(change);
  publishStatusesChange(actor.viewer.orgId);
  return result;
}

async function statusesInUse(
  tx: TransactionClient,
  ids: readonly bigint[],
): Promise<Set<bigint>> {
  const rows = await tx.task.groupBy({
    by: ["statusId"],
    where: { statusId: { in: [...ids] } },
  });
  return new Set(rows.map((row) => row.statusId));
}
