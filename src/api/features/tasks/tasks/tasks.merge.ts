import { createHash } from "node:crypto";
import {
  type LinkKind,
  Prisma,
  type RecurrenceMode,
  type ReminderAnchor,
  type ReminderKind,
} from "@/../generated/prisma/client";
import {
  abandonedUploadSql,
  tombstoneAbandonedUploads,
} from "@/api/features/attachments/attachments.jobs";
import {
  type RecordActivityInput,
  recordActivities,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import { savedLocaleOf } from "@/api/features/notifications/preferences.service";
import {
  closesSubtaskCycle,
  TASK_LINK_TREE_LOCK_KEY,
} from "@/api/features/tasks/links/links.tree";
import {
  type ProjectViewer,
  projectAudienceSnapshots,
  projectAudiences,
} from "@/api/features/tasks/projects/projects.service";
import {
  cancelReminderJobs,
  lockTaskStatuses,
} from "@/api/features/tasks/reminders/reminders.schedule";
// NOTE: A deliberate import cycle, as the tasks service has with the reviews service.
import { settleReviews } from "@/api/features/tasks/reviews/reviews.service";
import { SUBSCRIPTION_LOCK_KEY } from "@/api/features/tasks/subscriptions/subscriptions.store";
import {
  type Db,
  deriveFromDescription,
  detailOf,
  inTransaction,
  readTask,
  reviewActor,
  type TaskActor,
  type TaskChange,
  type TaskDetail,
  TaskMergeError,
  TaskMergeForbiddenError,
  TaskNotFoundError,
  type TaskRow,
  TaskRuleError,
  taskVisibleWhere,
} from "@/api/features/tasks/tasks/tasks.service";
import { NumberLookup } from "@/api/lib/entity-numbers";
import { inLocale, requestLocale, translate } from "@/api/lib/i18n";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import en from "@/api/locales/en.json";
import ptBR from "@/api/locales/pt-BR.json";
import { formatInstant } from "@/shared/dates";

// Merging a task into another (fazer-ai/projects#1241, docs/collaboration.md "Merging tasks"). The
// source is absorbed by the target and nothing is lost: its comments, files, links, subtasks, agent
// sessions and absolute reminders move, its assignees, labels and followers are added, and the
// target's empty fields take the source's values. The source keeps its history and completions and
// becomes a redirect (`mergedIntoId`), out of every list, that refuses every write. Each merge records
// exactly what moved in `task_merges` (the manifest), which is what the undo returns: never in an
// activity, whose row a reader of either task's history reaches (fazer-ai/projects#1317).

interface LinkRowJson {
  id: string;
  fromId: string;
  toId: string;
  kind: LinkKind;
  createdById: string;
  createdAt: string;
}

interface ReminderRowJson {
  id: string;
  userId: string;
  kind: ReminderKind;
  remindAt: string | null;
  relativeTo: ReminderAnchor | null;
  relativeSeconds: number | null;
  createdById: string;
  externalSource: string | null;
  externalId: string | null;
  createdAt: string;
}

interface RecurrenceRowJson {
  id: string;
  rrule: string;
  dtstart: string;
  rollSeq: number;
  timezone: string;
  offsetDays: number;
  mode: RecurrenceMode;
  shorthand: string | null;
  lastRolledAt: string | null;
  createdAt: string;
  // NOTE: the completions that named the rule, which its removal set to null.
  completionIds: string[];
}

// NOTE: The fields of the target a merge filled from the source, with the values they had before
// (all of them empty: a field with a value keeps it). A target with neither date takes both as a group,
// with the source's `allDay` and zone (`dates`); one with a single date takes the other alone
// (`startAt` or `dueAt`, empty before), when it keeps the start no later than the due date and both
// tasks agree on `allDay` (and on the zone, for a whole day, stored as noon in it).
interface FilledFields {
  priority?: number;
  dates?: {
    startAt: string | null;
    dueAt: string | null;
    allDay: boolean;
    timezone: string;
  };
  startAt?: null;
  dueAt?: null;
}

// NOTE: The values the merge wrote into the target's empty fields, which its undo compares with the
// target's current ones: a field someone changed since keeps its value.
interface FilledWith {
  priority?: number;
  dates?: {
    startAt: string | null;
    dueAt: string | null;
    allDay: boolean;
    timezone: string;
  };
  startAt?: string;
  dueAt?: string;
  // NOTE: fazer-ai/projects#1318. The target's kind of day and zone when the merge filled a single date,
  // since a whole day is noon in the zone: a turn to whole days on the same instant is an edit. A
  // manifest written before has none, and its undo reads them from the source, which agreed on `allDay`
  // (and on the zone, for a whole day) and takes no write since.
  days?: { allDay: boolean; timezone: string };
}

export interface MergeManifest {
  intoId: string;
  // NOTE: the instant every assignee, label and subscription row the merge wrote carries as its
  // `createdAt`: a row created after it (removed and added again) is someone else's, and stays.
  mergedAt: string;
  comments: string[];
  // NOTE: the comments whose "came from" mark this merge set (one already marked by an earlier merge
  // into the source keeps the task it was written on).
  commentsMarked: string[];
  attachments: string[];
  assigneesAdded: string[];
  labelsAdded: string[];
  subscriptionsAdded: Array<{ userId: string; reasons: string[] }>;
  agentSessions: string[];
  remindersMoved: string[];
  // NOTE: each moved reminder as it was moved, so its undo can tell one changed on the target since.
  remindersAsMoved: Array<{
    id: string;
    userId: string;
    kind: string;
    remindAt: string | null;
  }>;
  remindersRemoved: ReminderRowJson[];
  linksRepointed: Array<{ before: LinkRowJson; after: LinkRowJson }>;
  linksDropped: LinkRowJson[];
  recurrence: RecurrenceRowJson | null;
  filled: FilledFields;
  filledWith: FilledWith;
  // NOTE: the target's description before the merge appended the source's and the one it wrote, null
  // when it is unchanged.
  description: { before: string | null; after: string } | null;
  // NOTE: tasks merged into the source earlier, now sent to the target so a redirect is one hop.
  redirects: string[];
  reviewId: string | null;
}

interface LinkRow {
  id: bigint;
  fromId: bigint;
  toId: bigint;
  kind: LinkKind;
  createdById: bigint;
  createdAt: Date;
}

interface PlannedLink {
  before: LinkRow;
  after: { fromId: bigint; toId: bigint; kind: LinkKind };
}

interface MergePlan {
  comments: Array<{
    id: bigint;
    parentId: bigint | null;
    mergedFromTaskId: bigint | null;
    deletedAt: Date | null;
  }>;
  attachments: Array<{ id: bigint; fileName: string; ready: boolean }>;
  assigneesAdded: bigint[];
  labelsAdded: bigint[];
  subscriptions: Array<{ userId: bigint; reasons: string[] }>;
  // NOTE: every follower of the source, the target's own followers among them, each told once.
  sourceFollowers: bigint[];
  agentSessionsMoved: bigint[];
  remindersMoved: bigint[];
  remindersAsMoved: MergeManifest["remindersAsMoved"];
  remindersRemoved: Array<{
    row: ReminderRowJson;
    relative: boolean;
  }>;
  linksRepointed: PlannedLink[];
  linksDropped: LinkRow[];
  subtaskIds: bigint[];
  recurrence: RecurrenceRowJson | null;
  reviewId: bigint | null;
  filled: FilledFields;
  data: Prisma.TaskUncheckedUpdateInput;
  description: string | null | undefined;
  widensAudience: boolean;
  // NOTE: fazer-ai/projects#1314. Who would start reading the source, as a key: null when nobody.
  audienceKey: string | null;
  allowed: boolean;
  cycle: boolean;
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

function linkJson(row: LinkRow): LinkRowJson {
  return {
    id: row.id.toString(),
    fromId: row.fromId.toString(),
    toId: row.toId.toString(),
    kind: row.kind,
    createdById: row.createdById.toString(),
    createdAt: row.createdAt.toISOString(),
  };
}

// NOTE: The canonical row a link of the source becomes on the target: the source's end replaced, and
// a RELATED stored from the smaller id again (links.rules.ts).
function repointed(
  row: LinkRow,
  sourceId: bigint,
  targetId: bigint,
): { fromId: bigint; toId: bigint; kind: LinkKind } {
  const fromId = row.fromId === sourceId ? targetId : row.fromId;
  const toId = row.toId === sourceId ? targetId : row.toId;
  if (row.kind === "RELATED" && fromId > toId) {
    return { fromId: toId, toId: fromId, kind: row.kind };
  }
  return { fromId, toId, kind: row.kind };
}

async function taskLinksOf(
  db: Db,
  taskIds: readonly bigint[],
): Promise<LinkRow[]> {
  return db.$queryRaw<LinkRow[]>`
    SELECT "id", "from_id" AS "fromId", "to_id" AS "toId", "kind"::text AS "kind",
           "created_by_id" AS "createdById", "created_at" AS "createdAt"
    FROM "entity_links"
    WHERE "from_type" = 'TASK' AND "to_type" = 'TASK'
      AND ("from_id" = ANY(${[...taskIds]}::bigint[]) OR "to_id" = ANY(${[...taskIds]}::bigint[]))
    ORDER BY "id"
  `;
}

// NOTE: Every SUBTASK_OF ancestor of `starts`, the starts included, through tasks nobody may see as
// well (the cycle check of `links.tree.ts` walks the same way). `UNION` ends the walk on any graph.
async function ancestorsOf(
  db: Db,
  starts: readonly bigint[],
): Promise<Set<bigint>> {
  if (starts.length === 0) return new Set();
  const rows = await db.$queryRaw<Array<{ id: bigint }>>`
    WITH RECURSIVE "up"("id") AS (
      SELECT unnest(${[...starts]}::bigint[])
      UNION
      SELECT l."to_id" FROM "entity_links" l JOIN "up" u ON l."from_id" = u."id"
      WHERE l."kind" = 'SUBTASK_OF' AND l."from_type" = 'TASK' AND l."to_type" = 'TASK'
    )
    SELECT "id" FROM "up"
  `;
  return new Set(rows.map((row) => row.id));
}

// NOTE: Whether the merge would put the target under itself. Every link the merge writes touches the
// target, so a cycle it closes runs through it: the target under the source deeper than a direct
// child (the source's subtasks, the target's ancestors among them, become the target's), or, when the
// target takes the source's parent, that parent under the target.
async function closesCycle(
  db: Db,
  sourceId: bigint,
  targetId: bigint,
  links: readonly LinkRow[],
): Promise<boolean> {
  const parentsOf = (id: bigint) =>
    links
      .filter((link) => link.kind === "SUBTASK_OF" && link.fromId === id)
      .map((link) => link.toId);
  const targetParents = parentsOf(targetId).filter((id) => id !== sourceId);
  if ((await ancestorsOf(db, targetParents)).has(sourceId)) return true;
  if (targetParents.length > 0) return false;
  const inherited = parentsOf(sourceId).filter((id) => id !== targetId);
  return (await ancestorsOf(db, inherited)).has(targetId);
}

// NOTE: fazer-ai/projects#1317. A heading an earlier merge wrote, in any language the app writes it
// in: `## Merged from #12`, `## Mesclada de #12`, alone on its line.
const NUMBERED_HEADING = new RegExp(
  `^## (?:${[en, ptBR]
    .map((catalog) =>
      catalog.tasks.mergedFromHeading
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace("\\{\\{number\\}\\}", "[0-9]+"),
    )
    .join("|")})[ \\t\\r]*$`,
  "gm",
);

// NOTE: The heading of the source's description in the target's, in the language `translate` answers
// in where it is called. With no
// number (`sourceNumber` null), the headings of earlier merges the source's description carries lose
// theirs too: they name tasks the target's readers may not see.
function mergedDescription(
  target: string | null,
  source: string | null,
  sourceNumber: bigint | null,
): string | null | undefined {
  if (source === null || source.trim() === "") return undefined;
  const hidden = translate(
    "tasks.mergedFromHiddenHeading",
    "Merged from another task",
  );
  const heading =
    sourceNumber === null
      ? hidden
      : translate("tasks.mergedFromHeading", "Merged from #{{number}}", {
          number: sourceNumber.toString(),
        });
  const body =
    sourceNumber === null
      ? source.replace(NUMBERED_HEADING, () => `## ${hidden}`)
      : source;
  const section = `## ${heading}\n\n${body}`;
  return target === null || target.trim() === ""
    ? section
    : `${target}\n\n${section}`;
}

async function planMerge(
  db: Db,
  viewer: ProjectViewer,
  source: TaskRow,
  target: TaskRow,
): Promise<MergePlan> {
  const comments = await db.comment.findMany({
    where: { entityType: "TASK", entityId: source.id },
    select: {
      id: true,
      parentId: true,
      mergedFromTaskId: true,
      deletedAt: true,
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const attachments = await db.attachment.findMany({
    where: { taskId: source.id },
    select: { id: true, fileName: true, status: true, deletedAt: true },
    orderBy: { id: "asc" },
  });
  const targetAssignees = new Set(target.assignees.map(({ user }) => user.id));
  const targetLabels = new Set(target.labels.map(({ label }) => label.id));
  const subscriptions = await db.entitySubscription.findMany({
    where: { entityType: "TASK", entityId: { in: [source.id, target.id] } },
    select: { entityId: true, userId: true, reasons: true },
    orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
  });
  const followsTarget = new Set(
    subscriptions
      .filter((row) => row.entityId === target.id)
      .map((row) => row.userId),
  );
  const sessions = await db.agentSession.findMany({
    where: { taskId: { in: [source.id, target.id] } },
    select: {
      id: true,
      taskId: true,
      agentId: true,
      client: true,
      sessionId: true,
    },
    orderBy: { id: "asc" },
  });
  const sessionKey = (row: (typeof sessions)[number]) =>
    `${row.agentId}:${row.client}:${row.sessionId}`;
  const onTarget = new Set(
    sessions.filter((row) => row.taskId === target.id).map(sessionKey),
  );
  const reminders = await db.reminder.findMany({
    where: { taskId: { in: [source.id, target.id] } },
    orderBy: { id: "asc" },
  });
  const absoluteOnTarget = new Set(
    reminders
      .filter((row) => row.taskId === target.id && row.remindAt !== null)
      .map((row) => `${row.userId}:${row.remindAt?.getTime()}`),
  );
  const remindersMoved: bigint[] = [];
  const remindersAsMoved: MergeManifest["remindersAsMoved"] = [];
  const remindersRemoved: MergePlan["remindersRemoved"] = [];
  for (const row of reminders) {
    if (row.taskId !== source.id) continue;
    const relative = row.relativeTo !== null || row.remindAt === null;
    const duplicate =
      !relative &&
      absoluteOnTarget.has(`${row.userId}:${row.remindAt?.getTime()}`);
    if (!relative && !duplicate) {
      remindersMoved.push(row.id);
      remindersAsMoved.push({
        id: row.id.toString(),
        userId: row.userId.toString(),
        kind: row.kind,
        remindAt: row.remindAt?.toISOString() ?? null,
      });
      continue;
    }
    remindersRemoved.push({
      relative,
      row: {
        id: row.id.toString(),
        userId: row.userId.toString(),
        kind: row.kind,
        remindAt: iso(row.remindAt),
        relativeTo: row.relativeTo,
        relativeSeconds: row.relativeSeconds,
        createdById: row.createdById.toString(),
        externalSource: row.externalSource,
        externalId: row.externalId,
        createdAt: row.createdAt.toISOString(),
      },
    });
  }

  const links = await taskLinksOf(db, [source.id, target.id]);
  const targetHasParent = links.some(
    (link) =>
      link.kind === "SUBTASK_OF" &&
      link.fromId === target.id &&
      link.toId !== source.id,
  );
  const existing = new Set(
    links
      .filter((link) => link.fromId === target.id || link.toId === target.id)
      .filter((link) => link.fromId !== source.id && link.toId !== source.id)
      .map((link) => `${link.fromId}:${link.toId}:${link.kind}`),
  );
  const linksRepointed: PlannedLink[] = [];
  const linksDropped: LinkRow[] = [];
  for (const link of links) {
    if (link.fromId !== source.id && link.toId !== source.id) continue;
    const other = link.fromId === source.id ? link.toId : link.fromId;
    if (other === target.id) {
      linksDropped.push(link);
      continue;
    }
    if (
      link.kind === "SUBTASK_OF" &&
      link.fromId === source.id &&
      targetHasParent
    ) {
      linksDropped.push(link);
      continue;
    }
    const after = repointed(link, source.id, target.id);
    const key = `${after.fromId}:${after.toId}:${after.kind}`;
    if (existing.has(key)) {
      linksDropped.push(link);
      continue;
    }
    existing.add(key);
    linksRepointed.push({ before: link, after });
  }
  const subtaskIds = linksRepointed
    .filter(
      (link) =>
        link.before.kind === "SUBTASK_OF" && link.before.toId === source.id,
    )
    .map((link) => link.before.fromId);

  let recurrence: RecurrenceRowJson | null = null;
  if (source.recurrence) {
    const rule = await db.taskRecurrence.findUnique({
      where: { taskId: source.id },
    });
    if (rule) {
      const completions = await db.taskCompletion.findMany({
        where: { recurrenceId: rule.id },
        select: { id: true },
      });
      recurrence = {
        id: rule.id.toString(),
        rrule: rule.rrule,
        dtstart: rule.dtstart.toISOString().slice(0, 10),
        rollSeq: rule.rollSeq,
        timezone: rule.timezone,
        offsetDays: rule.offsetDays,
        mode: rule.mode,
        shorthand: rule.shorthand,
        lastRolledAt: iso(rule.lastRolledAt),
        createdAt: rule.createdAt.toISOString(),
        completionIds: completions.map((row) => row.id.toString()),
      };
    }
  }

  const filled: FilledFields = {};
  const data: Prisma.TaskUncheckedUpdateInput = {};
  if (target.priority === 0 && source.priority !== 0) {
    filled.priority = target.priority;
    data.priority = source.priority;
  }
  if (
    target.startAt === null &&
    target.dueAt === null &&
    (source.startAt !== null || source.dueAt !== null)
  ) {
    filled.dates = {
      startAt: null,
      dueAt: null,
      allDay: target.allDay,
      timezone: target.timezone,
    };
    data.startAt = source.startAt;
    data.dueAt = source.dueAt;
    data.allDay = source.allDay;
    data.timezone = source.timezone;
  }
  const sameDays =
    source.allDay === target.allDay &&
    (!target.allDay || source.timezone === target.timezone);
  if (
    sameDays &&
    target.startAt === null &&
    target.dueAt !== null &&
    source.startAt !== null &&
    source.startAt.getTime() <= target.dueAt.getTime()
  ) {
    filled.startAt = null;
    data.startAt = source.startAt;
  }
  if (
    sameDays &&
    target.dueAt === null &&
    target.startAt !== null &&
    source.dueAt !== null &&
    source.dueAt.getTime() >= target.startAt.getTime()
  ) {
    filled.dueAt = null;
    data.dueAt = source.dueAt;
  }
  // NOTE: Whoever could see the target but not the source would read the source's comments and files
  // there: that takes what changing a project's privacy takes, its owner or an admin.
  const audiences = await projectAudienceSnapshots(db as TransactionClient, [
    source.projectId,
    target.projectId,
  ]);
  const from = audiences.get(source.projectId);
  const into = audiences.get(target.projectId);
  const kinds = new Map(
    (
      await db.project.findMany({
        where: { id: { in: [source.projectId, target.projectId] } },
        select: { id: true, kind: true },
      })
    ).map((row) => [row.id, row.kind]),
  );
  // NOTE: fazer-ai/projects#1314. The readers the source would gain, by the real reading rule
  // (`projectAudiences`, the same as `privacyWhere`): the participants of each project's access
  // chain and the organization's active admins, who read every standard project and no one else's
  // personal one, so a personal task merged into a standard project shows to them.
  const readers = await projectAudiences(db as TransactionClient, [
    source.projectId,
    target.projectId,
  ]);
  const fromReaders = readers.get(source.projectId);
  const intoReaders = readers.get(target.projectId);
  const gained: string[] | null =
    source.projectId === target.projectId ||
    !fromReaders ||
    !intoReaders ||
    fromReaders.everyone
      ? []
      : intoReaders.everyone
        ? null
        : [...new Set(intoReaders.userIds.map(String))].filter(
            (id) => !fromReaders.userIds.some((from) => String(from) === id),
          );
  const widensAudience = gained === null || gained.length > 0;
  // NOTE: the confirmation a merge that widens the audience needs is this key, which the dry run
  // answers: a merge whose gained readers changed since (one more person, or the whole organization)
  // computes another and is refused.
  const audienceKey = widensAudience
    ? createHash("sha256")
        .update(gained === null ? "everyone" : [...gained].sort().join(","))
        .digest("hex")
        .slice(0, 32)
    : null;
  // NOTE: fazer-ai/projects#1317. The heading names the source by number only when everyone who reads
  // the target could already see the source: otherwise a private task's number would show in a more
  // public one. Readers by `privacyWhere`, admins included, as `widensAudience` reads them: an admin
  // reads every standard project and no one else's personal one.
  const namesSource =
    source.projectId === target.projectId ||
    (!!from &&
      !!into &&
      (from.everyone ||
        (!into.everyone &&
          into.userIds.every((id) => from.userIds.includes(id)) &&
          !(
            kinds.get(target.projectId) === "STANDARD" &&
            kinds.get(source.projectId) !== "STANDARD"
          ))));
  // NOTE: fazer-ai/projects#1375. The heading stays in the task, so an agent, whose client names no
  // language, writes it in its owner's.
  const ownerLocale =
    viewer.visibleAs === viewer.userId
      ? null
      : await savedLocaleOf(viewer.visibleAs, db);
  const description = inLocale(ownerLocale ?? requestLocale(), () =>
    mergedDescription(
      target.description,
      source.description,
      namesSource ? source.number : null,
    ),
  );
  let allowed = true;
  if (widensAudience) {
    const project = await db.project.findUnique({
      where: { id: source.projectId },
      select: { ownerId: true },
    });
    allowed = project?.ownerId === viewer.visibleAs || viewer.isAdmin;
  }

  return {
    comments,
    attachments: attachments.map((row) => ({
      id: row.id,
      fileName: row.fileName,
      ready: row.status === "READY" && row.deletedAt === null,
    })),
    assigneesAdded: source.assignees
      .map(({ user }) => user.id)
      .filter((id) => !targetAssignees.has(id)),
    labelsAdded: source.labels
      .map(({ label }) => label.id)
      .filter((id) => !targetLabels.has(id)),
    subscriptions: subscriptions
      .filter(
        (row) => row.entityId === source.id && !followsTarget.has(row.userId),
      )
      .map((row) => ({ userId: row.userId, reasons: row.reasons })),
    sourceFollowers: subscriptions
      .filter((row) => row.entityId === source.id)
      .map((row) => row.userId),
    agentSessionsMoved: sessions
      .filter(
        (row) => row.taskId === source.id && !onTarget.has(sessionKey(row)),
      )
      .map((row) => row.id),
    remindersMoved,
    remindersAsMoved,
    remindersRemoved,
    linksRepointed,
    linksDropped,
    subtaskIds,
    recurrence,
    reviewId: source.waits[0]?.id ?? null,
    filled,
    data,
    description,
    widensAudience,
    audienceKey,
    allowed,
    cycle: await closesCycle(db, source.id, target.id, links),
  };
}

// NOTE: What a merge moved, or a dry run would move, as the wire names it: tasks by number, the rest
// by id. A linked task the caller cannot see is counted and not listed.
export interface MergeSummary {
  comments: { count: number; ids: string[] };
  attachments: {
    count: number;
    items: Array<{ id: string; fileName: string }>;
  };
  subtasks: { count: number; ids: string[] };
  linksRepointed: {
    count: number;
    items: Array<{ kind: LinkKind; taskId: string }>;
  };
  linksDropped: {
    count: number;
    items: Array<{ kind: LinkKind; taskId: string }>;
  };
  assigneesAdded: string[];
  labelsAdded: string[];
  subscribersAdded: number;
  agentSessions: number;
  reminders: number;
  fieldsFilled: string[];
  description: boolean;
}

export interface MergeEnds {
  review: { id: string } | null;
  recurrence: { rrule: string; shorthand: string | null } | null;
  relativeReminders: number;
}

async function summaryOf(
  db: Db,
  viewer: ProjectViewer,
  source: TaskRow,
  target: TaskRow,
  plan: MergePlan,
): Promise<MergeSummary> {
  const others = [
    ...plan.linksRepointed.map((link) => link.before),
    ...plan.linksDropped,
  ].map((link) => (link.fromId === source.id ? link.toId : link.fromId));
  const visible = new Set(
    (
      await db.task.findMany({
        where: {
          AND: [{ id: { in: [...new Set(others)] } }, taskVisibleWhere(viewer)],
        },
        select: { id: true },
      })
    ).map((row) => row.id),
  );
  // NOTE: the target and the source are visible to the caller by now.
  visible.add(target.id);
  visible.add(source.id);
  const numbers = new NumberLookup();
  for (const id of [...others, ...plan.subtaskIds, target.id]) {
    numbers.want("task", id);
  }
  await numbers.resolve(db as TransactionClient);
  const wire = (id: bigint) => numbers.wire("task", id) ?? "";
  const listed = (rows: readonly LinkRow[]) =>
    rows.flatMap((link) => {
      const other = link.fromId === source.id ? link.toId : link.fromId;
      return visible.has(other)
        ? [{ kind: link.kind, taskId: wire(other) }]
        : [];
    });
  const subtasks = plan.subtaskIds.filter((id) => visible.has(id));
  return {
    comments: {
      count: plan.comments.filter((row) => row.deletedAt === null).length,
      ids: plan.comments
        .filter((row) => row.deletedAt === null)
        .map((row) => row.id.toString()),
    },
    attachments: {
      count: plan.attachments.filter((row) => row.ready).length,
      items: plan.attachments
        .filter((row) => row.ready)
        .map((row) => ({ id: row.id.toString(), fileName: row.fileName })),
    },
    subtasks: { count: plan.subtaskIds.length, ids: subtasks.map(wire) },
    linksRepointed: {
      count: plan.linksRepointed.length,
      items: listed(plan.linksRepointed.map((link) => link.before)),
    },
    linksDropped: {
      count: plan.linksDropped.length,
      items: listed(plan.linksDropped),
    },
    assigneesAdded: plan.assigneesAdded.map(String),
    labelsAdded: plan.labelsAdded.map(String),
    subscribersAdded: plan.subscriptions.length,
    agentSessions: plan.agentSessionsMoved.length,
    reminders: plan.remindersMoved.length,
    fieldsFilled: [
      ...(plan.filled.priority !== undefined ? ["priority"] : []),
      ...(plan.filled.dates ? ["startAt", "dueAt", "allDay", "timezone"] : []),
      ...(plan.filled.startAt !== undefined ? ["startAt"] : []),
      ...(plan.filled.dueAt !== undefined ? ["dueAt"] : []),
    ],
    description: plan.description !== undefined,
  };
}

// NOTE: A summary the idempotency ledger recorded, refiltered for whoever replays it: a narrower
// credential of the same person, or one whose access changed since, gets the same counts and only the
// partner tasks it sees now (AGENTS.md, a replay is reauthorized).
export async function visibleSummary(
  viewer: ProjectViewer,
  summary: MergeSummary,
): Promise<MergeSummary> {
  const named = [
    ...summary.subtasks.ids,
    ...summary.linksRepointed.items.map((item) => item.taskId),
    ...summary.linksDropped.items.map((item) => item.taskId),
  ];
  if (named.length === 0) return summary;
  const seen = new Set(
    (
      await prisma.task.findMany({
        where: {
          AND: [
            { orgId: viewer.orgId, number: { in: named.map(BigInt) } },
            taskVisibleWhere(viewer),
          ],
        },
        select: { number: true },
      })
    ).map((row) => row.number.toString()),
  );
  return {
    ...summary,
    subtasks: {
      ...summary.subtasks,
      ids: summary.subtasks.ids.filter((id) => seen.has(id)),
    },
    linksRepointed: {
      ...summary.linksRepointed,
      items: summary.linksRepointed.items.filter((item) =>
        seen.has(item.taskId),
      ),
    },
    linksDropped: {
      ...summary.linksDropped,
      items: summary.linksDropped.items.filter((item) => seen.has(item.taskId)),
    },
  };
}

function endsOf(source: TaskRow, plan: MergePlan): MergeEnds {
  return {
    review: plan.reviewId === null ? null : { id: plan.reviewId.toString() },
    recurrence: source.recurrence
      ? {
          rrule: source.recurrence.rrule,
          shorthand: source.recurrence.shorthand,
        }
      : null,
    relativeReminders: plan.remindersRemoved.filter((row) => row.relative)
      .length,
  };
}

export interface MergePreview {
  dryRun: true;
  source: { id: string; title: string };
  target: { id: string; title: string };
  // NOTE: whoever sees the target but not the source would read what moves: only the source
  // project's owner or an admin may merge then, and `allowed` says whether the caller is one.
  widensAudience: boolean;
  // NOTE: fazer-ai/projects#1314. A key of the readers the source would gain, null when it gains
  // none: a merge that widens the audience is written only with this key (`confirmAudience`).
  audienceKey: string | null;
  allowed: boolean;
  // NOTE: the refusal the merge itself would answer, null when it would go through.
  refusal: "uploads_pending" | "cycle" | "privacy" | null;
  moves: MergeSummary;
  ends: MergeEnds;
}

export interface MergeResult {
  task: TaskDetail;
  moved: MergeSummary;
  ends: MergeEnds;
}

// NOTE: Both tasks locked in id order, so two merges naming the same pair cannot deadlock, then read
// through the caller's visibility. Neither may be merged already: a merged task is a redirect.
async function lockPair(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
  intoId: bigint,
): Promise<{ source: TaskRow; target: TaskRow }> {
  const [first, second] = id < intoId ? [id, intoId] : [intoId, id];
  await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${first} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${second} FOR UPDATE`;
  const rows = await tx.task.findMany({
    where: { AND: [{ id: { in: [id, intoId] } }, taskVisibleWhere(viewer)] },
    select: { id: true },
  });
  if (
    !rows.some((row) => row.id === id) ||
    !rows.some((row) => row.id === intoId)
  )
    throw new TaskNotFoundError("task");
  return { source: await readTask(tx, id), target: await readTask(tx, intoId) };
}

async function preparePair(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
  intoId: bigint,
): Promise<{ source: TaskRow; target: TaskRow }> {
  if (id === intoId) {
    if (
      !(await tx.task.findFirst({
        where: { AND: [{ id }, taskVisibleWhere(viewer)] },
        select: { id: true },
      }))
    )
      throw new TaskNotFoundError("task");
    throw new TaskRuleError("merge_self");
  }
  const pair = await lockPair(tx, viewer, id, intoId);
  if (pair.source.mergedIntoId !== null || pair.target.mergedIntoId !== null)
    throw new TaskMergeError("merged");
  return pair;
}

// NOTE: `POST /tasks/:id/merge` with `dryRun`: the same reading the merge makes, in a transaction of
// its own that writes nothing.
export async function previewMerge(
  id: bigint,
  intoId: bigint,
  actor: TaskActor,
): Promise<MergePreview> {
  const { viewer } = actor;
  return prisma.$transaction(async (tx) => {
    const { source, target } = await preparePair(tx, viewer, id, intoId);
    const pending = await assertNoUploadsPending(
      tx,
      { taskId: id },
      false,
    ).then(
      () => false,
      (error) => {
        if (error instanceof TaskMergeError) return true;
        throw error;
      },
    );
    const plan = await planMerge(tx, viewer, source, target);
    return {
      dryRun: true as const,
      source: { id: source.number.toString(), title: source.title },
      target: { id: target.number.toString(), title: target.title },
      widensAudience: plan.widensAudience,
      audienceKey: plan.audienceKey,
      allowed: plan.allowed,
      refusal: pending
        ? "uploads_pending"
        : plan.cycle
          ? "cycle"
          : plan.allowed
            ? null
            : "privacy",
      moves: await summaryOf(tx, viewer, source, target, plan),
      ends: endsOf(source, plan),
    };
  });
}

async function announcePartners(
  tx: TransactionClient,
  emit: (change: {
    taskId: bigint;
    projectId: bigint;
    action: "links";
  }) => void,
  ids: readonly bigint[],
): Promise<void> {
  if (ids.length === 0) return;
  const tasks = await tx.task.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: { id: true, projectId: true },
  });
  for (const task of tasks) {
    emit({ taskId: task.id, projectId: task.projectId, action: "links" });
  }
}

export async function mergeTask(
  id: bigint,
  intoId: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
  // NOTE: fazer-ai/projects#1314. The dry run's `audienceKey` the caller showed and the person
  // confirmed. A merge that widens the audience is refused (409 `audience_unconfirmed`) unless it
  // matches the key computed here, inside the merge's transaction, so a confirmation never covers
  // readers the person was not shown.
  { confirmAudience }: { confirmAudience?: string } = {},
): Promise<MergeResult> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const { source, target } = await preparePair(tx, viewer, id, intoId);
    // NOTE: fazer-ai/projects#1360. The statuses their reminders are re-planned by at the end, before the
    // tree's lock: a linked create holds its status while it waits for the tree.
    await lockTaskStatuses(tx, [id, intoId]);
    // NOTE: the SUBTASK_OF tree's lock, after the tasks as `createTaskLink` takes it: the cycle check
    // below holds only while nobody else changes the tree.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`;
    await assertNoUploadsPending(tx, { taskId: id });
    const plan = await planMerge(tx, viewer, source, target);
    if (plan.cycle) throw new TaskMergeError("cycle");
    if (!plan.allowed) throw new TaskMergeForbiddenError();
    if (plan.widensAudience && plan.audienceKey !== confirmAudience)
      throw new TaskMergeError("audience_unconfirmed");
    const moved = await summaryOf(tx, viewer, source, target, plan);
    const ends = endsOf(source, plan);
    const mergedAt = new Date();

    // NOTE: the source is a redirect first, so settling its review below reads it as merged.
    await tx.task.update({
      where: { id },
      data: { mergedIntoId: intoId },
    });

    // NOTE: roots before replies: a reply must sit on its root's task at every row the trigger
    // `comments_parent_is_root` checks.
    const commentIds = plan.comments.map((row) => row.id);
    const commentsMarked = plan.comments
      .filter((row) => row.mergedFromTaskId === null)
      .map((row) => row.id);
    if (commentIds.length > 0) {
      await tx.$executeRaw`
        UPDATE "comments"
        SET "entity_id" = ${intoId},
            "merged_from_task_id" = COALESCE("merged_from_task_id", ${id})
        WHERE "entity_type" = 'TASK' AND "entity_id" = ${id} AND "parent_id" IS NULL
      `;
      await tx.$executeRaw`
        UPDATE "comments"
        SET "entity_id" = ${intoId},
            "merged_from_task_id" = COALESCE("merged_from_task_id", ${id})
        WHERE "entity_type" = 'TASK' AND "entity_id" = ${id}
      `;
    }
    const attachmentIds = plan.attachments.map((row) => row.id);
    if (attachmentIds.length > 0) {
      await tx.attachment.updateMany({
        where: { id: { in: attachmentIds } },
        data: { taskId: intoId },
      });
    }
    if (plan.assigneesAdded.length > 0) {
      await tx.taskAssignee.createMany({
        data: plan.assigneesAdded.map((userId) => ({
          orgId: viewer.orgId,
          taskId: intoId,
          userId,
          assignedById: viewer.userId,
          createdAt: mergedAt,
        })),
        skipDuplicates: true,
      });
    }
    if (plan.labelsAdded.length > 0) {
      await tx.taskLabel.createMany({
        data: plan.labelsAdded.map((labelId) => ({
          orgId: viewer.orgId,
          taskId: intoId,
          labelId,
          createdAt: mergedAt,
        })),
        skipDuplicates: true,
      });
    }
    let subscriptionsWritten: Array<{ userId: bigint; reasons: string[] }> = [];
    if (plan.subscriptions.length > 0) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SUBSCRIPTION_LOCK_KEY}::bigint)`;
      subscriptionsWritten = await tx.$queryRaw<
        Array<{ userId: bigint; reasons: string[] }>
      >`
        INSERT INTO "entity_subscriptions" ("entity_type", "entity_id", "user_id", "reasons", "org_id", "created_at", "updated_at")
        SELECT 'TASK'::"EntityType", ${intoId}, s."user_id", s."reasons", s."org_id", ${mergedAt}, ${mergedAt}
        FROM "entity_subscriptions" s
        WHERE s."entity_type" = 'TASK' AND s."entity_id" = ${id}
          AND s."user_id" = ANY(${plan.subscriptions.map((row) => row.userId)}::bigint[])
        ON CONFLICT ("entity_type", "entity_id", "user_id") DO NOTHING
        RETURNING "user_id" AS "userId", "reasons"::text[] AS "reasons"
      `;
    }
    const subscriptionsAdded = subscriptionsWritten.map((row) => row.userId);
    if (plan.agentSessionsMoved.length > 0) {
      await tx.agentSession.updateMany({
        where: { id: { in: plan.agentSessionsMoved } },
        data: { taskId: intoId },
      });
    }
    if (plan.remindersMoved.length > 0) {
      await tx.reminder.updateMany({
        where: { id: { in: plan.remindersMoved } },
        data: { taskId: intoId },
      });
    }
    for (const { row } of plan.remindersRemoved) {
      await cancelReminderJobs(tx, BigInt(row.id));
    }
    if (plan.remindersRemoved.length > 0) {
      await tx.reminder.deleteMany({
        where: {
          id: { in: plan.remindersRemoved.map(({ row }) => BigInt(row.id)) },
        },
      });
    }
    const linksRepointed: MergeManifest["linksRepointed"] = [];
    for (const link of plan.linksRepointed) {
      await tx.entityLink.delete({ where: { id: link.before.id } });
      const [created] = await tx.$queryRaw<
        Array<{ id: bigint; createdAt: Date }>
      >`
        INSERT INTO "entity_links" ("from_type", "from_id", "to_type", "to_id", "kind", "created_by_id", "org_id", "created_at")
        VALUES ('TASK', ${link.after.fromId}, 'TASK', ${link.after.toId}, ${link.after.kind}::"LinkKind",
          ${link.before.createdById}, ${viewer.orgId}, ${link.before.createdAt})
        RETURNING "id", "created_at" AS "createdAt"
      `;
      if (!created) throw new Error("a re-pointed link was not written");
      linksRepointed.push({
        before: linkJson(link.before),
        after: linkJson({
          ...link.after,
          id: created.id,
          createdById: link.before.createdById,
          createdAt: created.createdAt,
        }),
      });
    }
    if (plan.linksDropped.length > 0) {
      await tx.entityLink.deleteMany({
        where: { id: { in: plan.linksDropped.map((link) => link.id) } },
      });
    }
    // NOTE: written only by this merge's links, so a cycle the planning missed is still refused.
    if (
      plan.linksRepointed.length > 0 &&
      (await closesSubtaskCycle(tx, { fromId: intoId, toId: intoId }))
    )
      throw new TaskMergeError("cycle");
    if (plan.recurrence) {
      await tx.taskRecurrence.delete({ where: { taskId: id } });
    }

    const data: Prisma.TaskUncheckedUpdateInput = { ...plan.data };
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    if (plan.filled.priority !== undefined) {
      before.priority = target.priority;
      after.priority = source.priority;
    }
    if (plan.filled.dates) {
      before.startAt = null;
      before.dueAt = null;
      after.startAt = source.startAt
        ? formatInstant(source.startAt, source.timezone)
        : null;
      after.dueAt = source.dueAt
        ? formatInstant(source.dueAt, source.timezone)
        : null;
      if (source.allDay !== target.allDay) {
        before.allDay = target.allDay;
        after.allDay = source.allDay;
      }
      if (source.timezone !== target.timezone) {
        before.timezone = target.timezone;
        after.timezone = source.timezone;
      }
    }
    // NOTE: a single date taken alone keeps the target's zone, which it is shown in.
    if (plan.filled.startAt !== undefined && source.startAt) {
      before.startAt = null;
      after.startAt = formatInstant(source.startAt, target.timezone);
    }
    if (plan.filled.dueAt !== undefined && source.dueAt) {
      before.dueAt = null;
      after.dueAt = formatInstant(source.dueAt, target.timezone);
    }
    if (plan.description !== undefined) {
      const derived = await deriveFromDescription(
        tx,
        plan.description,
        viewer.orgId,
      );
      data.description = plan.description;
      data.descriptionText = derived.descriptionText;
      data.mentionUserIds = derived.mentionUserIds;
      before.description = target.description;
      after.description = plan.description;
    }
    // NOTE: the target changed even when only its comments, links or people did.
    data.updatedAt = new Date();
    await tx.task.update({ where: { id: intoId }, data });

    // NOTE: a redirect is always one hop (as a merged project's): what was merged into the source
    // earlier now goes to the target.
    const redirects = await tx.task.findMany({
      where: { mergedIntoId: id },
      select: { id: true, projectId: true },
      orderBy: { id: "asc" },
    });
    if (redirects.length > 0) {
      await tx.task.updateMany({
        where: { mergedIntoId: id },
        data: { mergedIntoId: intoId },
      });
    }

    const settled = await settleReviews(tx, [id], reviewActor(actor));
    const detail = await detailOf(tx, viewer, await readTask(tx, intoId));

    const manifest: MergeManifest = {
      intoId: intoId.toString(),
      mergedAt: mergedAt.toISOString(),
      comments: commentIds.map(String),
      commentsMarked: commentsMarked.map(String),
      attachments: attachmentIds.map(String),
      assigneesAdded: plan.assigneesAdded.map(String),
      labelsAdded: plan.labelsAdded.map(String),
      subscriptionsAdded: subscriptionsWritten.map((row) => ({
        userId: row.userId.toString(),
        reasons: [...row.reasons].sort(),
      })),
      agentSessions: plan.agentSessionsMoved.map(String),
      remindersMoved: plan.remindersMoved.map(String),
      remindersAsMoved: plan.remindersAsMoved,
      remindersRemoved: plan.remindersRemoved.map(({ row }) => row),
      linksRepointed,
      linksDropped: plan.linksDropped.map(linkJson),
      recurrence: plan.recurrence,
      filled: plan.filled,
      filledWith: {
        ...(plan.filled.priority !== undefined
          ? { priority: source.priority }
          : {}),
        ...(plan.filled.dates
          ? {
              dates: {
                startAt: iso(source.startAt),
                dueAt: iso(source.dueAt),
                allDay: source.allDay,
                timezone: source.timezone,
              },
            }
          : {}),
        ...(plan.filled.startAt !== undefined && source.startAt
          ? { startAt: source.startAt.toISOString() }
          : {}),
        ...(plan.filled.dueAt !== undefined && source.dueAt
          ? { dueAt: source.dueAt.toISOString() }
          : {}),
        ...(plan.filled.startAt !== undefined || plan.filled.dueAt !== undefined
          ? { days: { allDay: target.allDay, timezone: target.timezone } }
          : {}),
      },
      description:
        plan.description == null
          ? null
          : { before: target.description, after: plan.description },
      redirects: redirects.map((row) => row.id.toString()),
      reviewId: plan.reviewId?.toString() ?? null,
    };
    const counts = {
      comments: moved.comments.count,
      attachments: attachmentIds.length,
      subtasks: moved.subtasks.count,
      linksRepointed: moved.linksRepointed.count,
      linksDropped: moved.linksDropped.count,
      assigneesAdded: plan.assigneesAdded.length,
      labelsAdded: plan.labelsAdded.length,
      subscribersAdded: subscriptionsAdded.length,
    };
    const base = {
      orgId: viewer.orgId,
      entityType: "TASK" as const,
      actorId: viewer.userId,
      actorVia: actor.via,
    };
    const activities: RecordActivityInput[] = [
      ...redirects.map(
        (row): RecordActivityInput => ({
          ...base,
          entityId: row.id,
          action: "task.merged",
          before: { mergedIntoId: id.toString() },
          after: { mergedIntoId: intoId.toString() },
          meta: { retargetedFrom: id.toString() },
        }),
      ),
      {
        ...base,
        entityId: intoId,
        action: "task.merged_here",
        ...(Object.keys(after).length > 0 ? { before, after } : {}),
        // NOTE: `notifyUserIds` are the source's followers, those who already followed the target
        // too: each hears once that the task they followed lives on here, the one who merged it
        // excepted (the `merged` kind, docs/notifications.md).
        meta: {
          sourceId: id.toString(),
          sourceNumber: source.number.toString(),
          moved: counts,
          notifyUserIds: plan.sourceFollowers
            .filter((userId) => userId !== viewer.userId)
            .map(String),
        },
      },
    ];
    await recordActivities(tx, activities);
    await forgetOlderManifests(tx, id);
    await recordActivity(tx, {
      ...base,
      entityId: id,
      action: "task.merged",
      before: { mergedIntoId: null },
      after: { mergedIntoId: intoId.toString() },
      meta: {
        intoId: intoId.toString(),
        moved: counts,
      },
    });
    await tx.taskMerge.create({
      data: {
        orgId: viewer.orgId,
        sourceId: id,
        targetId: intoId,
        manifest: manifest as unknown as Prisma.InputJsonValue,
      },
    });

    emit({ taskId: id, projectId: source.projectId, action: "updated" });
    emit({ taskId: intoId, projectId: target.projectId, action: "updated" });
    for (const event of settled) emit(event);
    for (const row of redirects) {
      emit({ taskId: row.id, projectId: row.projectId, action: "updated" });
    }
    await announcePartners(
      tx,
      emit,
      [...plan.linksRepointed.map((link) => link.before), ...plan.linksDropped]
        .map((link) => (link.fromId === id ? link.toId : link.fromId))
        .filter((other) => other !== intoId),
    );
    return { task: detail, moved, ends };
  });
}

// NOTE: fazer-ai/projects#1317. v1.38.0 finds an undo's manifest only in the source's newest
// `task.merged` that carries one (`meta.mergeManifest`), and this release writes none there. So an
// earlier merge of the source, undone by now (a merged task takes no merge), would be the one it finds
// after a rollback, and it would undo this merge with that merge's rows. Every such copy goes when the
// source is merged again: the undo of a merge already undone needs none, and the backfill copied the
// older ones to `task_merges`. Without one, v1.38.0 refuses the undo (`not_merged`) and undoes nothing
// wrong (docs/collaboration.md, "Rollout and rollback").
async function forgetOlderManifests(
  tx: TransactionClient,
  id: bigint,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE "activities" SET "meta" = "meta" - 'mergeManifest'
    WHERE "entity_type" = 'TASK' AND "entity_id" = ${id} AND "action" = 'task.merged'
      AND "meta" ? 'mergeManifest'
  `;
}

// NOTE: The source's last merge, which its undo returns: the target its last own `task.merged` names
// (`meta.intoId`, which a redirect sent on by a later merge does not carry) and that merge's manifest.
// This release keeps the manifest in `task_merges` alone. One before it (v1.38.0) keeps it only in the
// source's `task.merged` activity (`meta.mergeManifest`), and during a rolling update that release
// still makes merges, so the activity carries it when it has one (fazer-ai/projects#1317). Otherwise it
// is the last `task_merges` row of the same pair, and none when that row went with a purged target:
// never an older merge's, already undone (fazer-ai/projects#1318). The migration copied the older ones
// to `task_merges` too.
async function lastMerge(
  tx: TransactionClient,
  id: bigint,
): Promise<{ intoId: bigint; manifest: MergeManifest | null } | null> {
  const [last] = await tx.$queryRaw<
    Array<{ intoId: string; manifest: MergeManifest | null }>
  >`
    SELECT "meta" ->> 'intoId' AS "intoId", "meta" -> 'mergeManifest' AS "manifest"
    FROM "activities"
    WHERE "entity_type" = 'TASK' AND "entity_id" = ${id} AND "action" = 'task.merged'
      AND "meta" ? 'intoId'
    ORDER BY "id" DESC
    LIMIT 1
  `;
  if (!last) return null;
  const intoId = BigInt(last.intoId);
  if (last.manifest) return { intoId, manifest: last.manifest };
  const row = await tx.taskMerge.findFirst({
    where: { sourceId: id, targetId: intoId },
    orderBy: { id: "desc" },
    select: { manifest: true },
  });
  return {
    intoId,
    manifest: (row?.manifest as unknown as MergeManifest | undefined) ?? null,
  };
}

// NOTE: fazer-ai/projects#1317. Whether one of the two tasks was ever merged into the other, by any
// release: a `task_merges` row, or a `task.merged` activity, which every release writes, naming the
// target (`meta.intoId`, an internal id).
export async function mergedBetween(
  db: TransactionClient | typeof prisma,
  a: bigint,
  b: bigint,
): Promise<boolean> {
  const [row] = await db.$queryRaw<Array<{ found: boolean }>>`
    SELECT (
      EXISTS (
        SELECT 1 FROM "task_merges"
        WHERE ("source_id" = ${a} AND "target_id" = ${b}) OR ("source_id" = ${b} AND "target_id" = ${a})
      ) OR EXISTS (
        SELECT 1 FROM "activities"
        WHERE "entity_type" = 'TASK' AND "action" = 'task.merged'
          AND (("entity_id" = ${a} AND "meta" ->> 'intoId' = ${b.toString()})
            OR ("entity_id" = ${b} AND "meta" ->> 'intoId' = ${a.toString()}))
      )
    ) AS "found"
  `;
  return row?.found ?? false;
}

const ids = (values: readonly string[]) => values.map((value) => BigInt(value));

// NOTE: What an undo left as it is, because someone changed it after the merge.
export type UnmergeKept =
  "priority" | "dates" | "description" | "assignees" | "labels" | "subscribers";

export interface UnmergeResult {
  task: TaskDetail;
  kept: UnmergeKept[];
}

// NOTE: Whoever sees the source but not the target would read, once the undo carries it back, what
// was written on the target since the merge: a reply to a moved thread and its files, an edit of a
// moved comment, a reaction to one, a file added to one, a moved reminder given another person or
// time, a moved agent session used since. That takes the target project's owner or an admin, as the
// merge did the other way. The moved comments and their replies are locked by the caller first
// (`lockMovedThreads`), so none of this changes between the check and the move.
async function writtenSinceMerge(
  tx: TransactionClient,
  target: TaskRow,
  manifest: MergeManifest,
  comments: readonly bigint[],
  mergedAt: Date,
): Promise<boolean> {
  if (comments.length > 0) {
    const comment = await tx.comment.findFirst({
      where: {
        entityType: "TASK",
        entityId: target.id,
        OR: [
          { parentId: { in: [...comments] }, id: { notIn: [...comments] } },
          { id: { in: [...comments] }, editedAt: { gt: mergedAt } },
        ],
      },
      select: { id: true },
    });
    if (comment) return true;
    const reaction = await tx.commentReaction.findFirst({
      where: { commentId: { in: [...comments] }, createdAt: { gt: mergedAt } },
      select: { commentId: true },
    });
    if (reaction) return true;
    const file = await tx.attachment.findFirst({
      where: {
        commentId: { in: [...comments] },
        taskId: target.id,
        createdAt: { gt: mergedAt },
      },
      select: { id: true },
    });
    if (file) return true;
  }
  const asMoved = manifest.remindersAsMoved ?? [];
  if (asMoved.length > 0) {
    const now = await tx.reminder.findMany({
      where: {
        id: { in: asMoved.map((row) => BigInt(row.id)) },
        taskId: target.id,
      },
      select: { id: true, userId: true, kind: true, remindAt: true },
    });
    const was = new Map(asMoved.map((row) => [row.id, row]));
    const changed = now.some((row) => {
      const before = was.get(row.id.toString());
      return (
        !before ||
        before.userId !== row.userId.toString() ||
        before.kind !== row.kind ||
        before.remindAt !== (row.remindAt?.toISOString() ?? null)
      );
    });
    if (changed) return true;
  }
  if (manifest.agentSessions.length > 0) {
    const session = await tx.agentSession.findFirst({
      where: {
        id: { in: ids(manifest.agentSessions) },
        taskId: target.id,
        lastSeenAt: { gt: mergedAt },
      },
      select: { id: true },
    });
    if (session) return true;
  }
  return false;
}

// NOTE: fazer-ai/projects#1317. A file still uploading (PENDING) on the task that would lose it holds
// the merge and its undo off (409 `uploads_pending`): carried to the other task, it would finish
// there, in front of another audience. The task's row lock, already held, is what keeps a new upload
// from beginning meanwhile (`beginUpload` shares it), so this reads without locking the files, and a
// publish waiting on the same task lock is seen here as PENDING. For the undo, only the files it
// would carry back count: the merge's own, and those of the threads it returns. One that can never
// finish (past the hour, no URL alive, `tombstoneAbandonedUploads`) holds nothing: it becomes a
// tombstone here, as the sweep would make it, which also covers an installation that turned
// attachments off, where no sweep runs and the row would otherwise hold the merge forever. The dry run
// (`write` false) leaves it as it is and does not count it either.
async function assertNoUploadsPending(
  tx: TransactionClient,
  where: {
    taskId: bigint;
    ids?: readonly bigint[];
    threads?: readonly bigint[];
  },
  write = true,
): Promise<void> {
  const now = new Date();
  const scoped = where.ids !== undefined || where.threads !== undefined;
  const ids = [...(where.ids ?? [])];
  const threads = [...(where.threads ?? [])];
  const scope = Prisma.sql`a."task_id" = ${where.taskId}
    AND (${!scoped} OR a."id" = ANY(${ids}::bigint[]) OR a."comment_id" IN (
      SELECT c."id" FROM "comments" c
      WHERE c."id" = ANY(${threads}::bigint[]) OR c."parent_id" = ANY(${threads}::bigint[])
    ))`;
  if (write) await tombstoneAbandonedUploads(tx, scope, now);
  const [row] = await tx.$queryRaw<Array<{ id: bigint }>>`
    SELECT a."id" FROM "attachments" a
    WHERE ${scope} AND a."status" = 'PENDING' AND a."deleted_at" IS NULL
      AND NOT ${abandonedUploadSql(now)}
    LIMIT 1
  `;
  if (row) throw new TaskMergeError("uploads_pending");
}

// NOTE: The moved comments and every reply on them, locked until the undo commits: an edit takes the
// comment's own lock and a reaction shares it, and neither takes the task's, so the task locks alone
// would let one land between the audience check and the move.
async function lockMovedThreads(
  tx: TransactionClient,
  intoId: bigint,
  comments: readonly bigint[],
): Promise<void> {
  if (comments.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "comments"
    WHERE "entity_type" = 'TASK' AND "entity_id" = ${intoId}
      AND ("id" = ANY(${[...comments]}::bigint[]) OR "parent_id" = ANY(${[...comments]}::bigint[]))
    ORDER BY "id"
    FOR UPDATE
  `;
}

async function assertUndoAudience(
  tx: TransactionClient,
  viewer: ProjectViewer,
  source: TaskRow,
  target: TaskRow,
  manifest: MergeManifest,
  comments: readonly bigint[],
  mergedAt: Date,
): Promise<void> {
  if (source.projectId === target.projectId) return;
  const written = await writtenSinceMerge(
    tx,
    target,
    manifest,
    comments,
    mergedAt,
  );
  if (!written) return;
  const audiences = await projectAudienceSnapshots(tx, [
    source.projectId,
    target.projectId,
  ]);
  const from = audiences.get(target.projectId);
  const into = audiences.get(source.projectId);
  const widens =
    !!from &&
    !!into &&
    !from.everyone &&
    (into.everyone || into.userIds.some((id) => !from.userIds.includes(id)));
  if (!widens) return;
  const project = await tx.project.findUnique({
    where: { id: target.projectId },
    select: { ownerId: true },
  });
  if (project?.ownerId !== viewer.visibleAs && !viewer.isAdmin)
    throw new TaskMergeForbiddenError("unmerge");
}

// NOTE: The graph the merge left must still be there for its undo to restore the one before it: the
// links it wrote, and every task at their other end, neither merged into another nor purged since.
// Anything else is refused whole (`undo_conflict`), writing nothing, rather than reconciled.
async function assertUndoGraph(
  tx: TransactionClient,
  id: bigint,
  intoId: bigint,
  manifest: MergeManifest,
): Promise<void> {
  const partners = new Set<bigint>();
  for (const link of [
    ...manifest.linksRepointed.map((row) => row.before),
    ...manifest.linksDropped,
  ]) {
    for (const end of [link.fromId, link.toId]) {
      const value = BigInt(end);
      if (value !== id && value !== intoId) partners.add(value);
    }
  }
  if (partners.size > 0) {
    const rows = await tx.task.findMany({
      where: { id: { in: [...partners] } },
      select: { id: true, mergedIntoId: true },
    });
    if (
      rows.length !== partners.size ||
      rows.some((row) => row.mergedIntoId !== null)
    )
      throw new TaskMergeError("undo_conflict");
  }
  const written = manifest.linksRepointed.map((row) => row.after);
  if (written.length > 0) {
    const rows = await tx.entityLink.findMany({
      where: { id: { in: written.map((row) => BigInt(row.id)) } },
      select: { id: true, fromId: true, toId: true, kind: true },
    });
    const byId = new Map(rows.map((row) => [row.id.toString(), row]));
    for (const link of written) {
      const row = byId.get(link.id);
      if (
        !row ||
        row.fromId.toString() !== link.fromId ||
        row.toId.toString() !== link.toId ||
        row.kind !== link.kind
      )
        throw new TaskMergeError("undo_conflict");
    }
  }
}

const sameReasons = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length &&
  [...a].sort().every((x, i) => x === [...b].sort()[i]);

// NOTE: `POST /tasks/:id/unmerge`, on the source. The undo is conservative: it returns only what is
// still as the merge left it, and what someone changed since stays (`kept`). Everything the merge
// moved goes back, a reply to a moved thread written on the target since included; a new comment or
// link written on the target stays there. The target's fields go back only while they still hold
// what the merge wrote, and an assignee, label or follower the merge added leaves only while it is
// still the row the merge wrote. A review the merge ended stays ended. Refused when the task is not
// merged (a second undo), when the target was merged into another task since, and when a linked
// task or a link the merge wrote changed since (`undo_conflict`).
export async function unmergeTask(
  id: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
  // NOTE: fazer-ai/projects#1317. The target the caller was shown (its number), when it names one:
  // an undo asked from an old notice is refused (`undo_stale`) once the task's last merge is another.
  expected?: { intoNumber?: string },
): Promise<UnmergeResult> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
    const head = await tx.task.findFirst({
      where: { AND: [{ id }, taskVisibleWhere(viewer)] },
      select: { mergedIntoId: true },
    });
    if (!head) throw new TaskNotFoundError("task");
    if (head.mergedIntoId === null) throw new TaskMergeError("not_merged");
    const last = await lastMerge(tx, id);
    if (!last) throw new TaskMergeError("not_merged");
    const { intoId } = last;
    if (expected?.intoNumber !== undefined) {
      const into = await tx.task.findUnique({
        where: { id: intoId },
        select: { number: true },
      });
      if (into?.number.toString() !== expected.intoNumber)
        throw new TaskMergeError("undo_stale");
    }
    // NOTE: the last merge's manifest went with its target, purged since (fazer-ai/projects#1318).
    const manifest = last.manifest;
    if (!manifest) throw new TaskMergeError("undo_conflict");
    if (head.mergedIntoId !== intoId) throw new TaskMergeError("target_merged");
    const { source, target } = await lockPair(tx, viewer, id, intoId);
    if (target.mergedIntoId !== null) throw new TaskMergeError("target_merged");
    // NOTE: before the tree's lock, as in the merge.
    await lockTaskStatuses(tx, [id, intoId]);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`;
    const mergedAt = new Date(manifest.mergedAt);
    const comments = ids(manifest.comments);
    await assertUndoGraph(tx, id, intoId, manifest);
    await lockMovedThreads(tx, intoId, comments);
    await assertNoUploadsPending(tx, {
      taskId: intoId,
      ids: ids(manifest.attachments),
      threads: comments,
    });
    await assertUndoAudience(
      tx,
      viewer,
      source,
      target,
      manifest,
      comments,
      mergedAt,
    );
    const kept: UnmergeKept[] = [];

    await tx.task.update({ where: { id }, data: { mergedIntoId: null } });

    if (comments.length > 0) {
      // NOTE: roots first, then their replies, a reply written on the target since included.
      await tx.$executeRaw`
        UPDATE "comments" SET "entity_id" = ${id}
        WHERE "id" = ANY(${comments}::bigint[]) AND "entity_type" = 'TASK'
          AND "entity_id" = ${intoId} AND "parent_id" IS NULL
      `;
      const back = await tx.$queryRaw<Array<{ id: bigint }>>`
        UPDATE "comments" SET "entity_id" = ${id}
        WHERE "entity_type" = 'TASK' AND "entity_id" = ${intoId}
          AND ("id" = ANY(${comments}::bigint[]) OR "parent_id" = ANY(${comments}::bigint[]))
        RETURNING "id"
      `;
      // NOTE: a file posted with a reply written on the target since goes back with its reply.
      if (back.length > 0) {
        await tx.attachment.updateMany({
          where: {
            commentId: { in: back.map((row) => row.id) },
            taskId: intoId,
          },
          data: { taskId: id },
        });
      }
      const marked = ids(manifest.commentsMarked);
      if (marked.length > 0) {
        await tx.comment.updateMany({
          where: { id: { in: marked }, mergedFromTaskId: id },
          data: { mergedFromTaskId: null },
        });
      }
    }
    const attachments = ids(manifest.attachments);
    if (attachments.length > 0) {
      await tx.attachment.updateMany({
        where: { id: { in: attachments }, taskId: intoId },
        data: { taskId: id },
      });
    }
    if (manifest.assigneesAdded.length > 0) {
      const users = ids(manifest.assigneesAdded);
      await tx.taskAssignee.deleteMany({
        where: {
          taskId: intoId,
          userId: { in: users },
          createdAt: { lte: mergedAt },
        },
      });
      if (
        await tx.taskAssignee.count({
          where: { taskId: intoId, userId: { in: users } },
        })
      )
        kept.push("assignees");
    }
    if (manifest.labelsAdded.length > 0) {
      const labels = ids(manifest.labelsAdded);
      await tx.taskLabel.deleteMany({
        where: {
          taskId: intoId,
          labelId: { in: labels },
          createdAt: { lte: mergedAt },
        },
      });
      if (
        await tx.taskLabel.count({
          where: { taskId: intoId, labelId: { in: labels } },
        })
      )
        kept.push("labels");
    }
    if (manifest.subscriptionsAdded.length > 0) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SUBSCRIPTION_LOCK_KEY}::bigint)`;
      const rows = await tx.entitySubscription.findMany({
        where: {
          entityType: "TASK",
          entityId: intoId,
          userId: {
            in: manifest.subscriptionsAdded.map((row) => BigInt(row.userId)),
          },
        },
        select: { userId: true, reasons: true, createdAt: true },
      });
      const written = new Map(
        manifest.subscriptionsAdded.map((row) => [row.userId, row.reasons]),
      );
      const ours = rows.filter(
        (row) =>
          row.createdAt.getTime() <= mergedAt.getTime() &&
          sameReasons(row.reasons, written.get(row.userId.toString()) ?? []),
      );
      if (ours.length > 0) {
        await tx.entitySubscription.deleteMany({
          where: {
            entityType: "TASK",
            entityId: intoId,
            userId: { in: ours.map((row) => row.userId) },
          },
        });
      }
      if (ours.length < rows.length) kept.push("subscribers");
    }
    if (manifest.agentSessions.length > 0) {
      await tx.$executeRaw`
        UPDATE "agent_sessions" s SET "task_id" = ${id}
        WHERE s."id" = ANY(${ids(manifest.agentSessions)}::bigint[]) AND s."task_id" = ${intoId}
          AND NOT EXISTS (
            SELECT 1 FROM "agent_sessions" o
            WHERE o."org_id" = s."org_id" AND o."agent_id" = s."agent_id" AND o."client" = s."client"
              AND o."session_id" = s."session_id" AND o."task_id" = ${id}
          )
      `;
    }
    if (manifest.remindersMoved.length > 0) {
      await tx.reminder.updateMany({
        where: { id: { in: ids(manifest.remindersMoved) }, taskId: intoId },
        data: { taskId: id },
      });
    }
    if (manifest.remindersRemoved.length > 0) {
      await tx.reminder.createMany({
        data: manifest.remindersRemoved.map((row) => ({
          id: BigInt(row.id),
          orgId: viewer.orgId,
          taskId: id,
          userId: BigInt(row.userId),
          kind: row.kind,
          remindAt: row.remindAt === null ? null : new Date(row.remindAt),
          relativeTo: row.relativeTo,
          relativeSeconds: row.relativeSeconds,
          createdById: BigInt(row.createdById),
          externalSource: row.externalSource,
          externalId: row.externalId,
          createdAt: new Date(row.createdAt),
        })),
        skipDuplicates: true,
      });
    }
    const partners: bigint[] = [];
    for (const link of manifest.linksRepointed) {
      await tx.entityLink.deleteMany({ where: { id: BigInt(link.after.id) } });
      await restoreLink(tx, viewer.orgId, link.before);
      partners.push(
        BigInt(
          link.before.fromId === id.toString()
            ? link.before.toId
            : link.before.fromId,
        ),
      );
    }
    for (const link of manifest.linksDropped) {
      await restoreLink(tx, viewer.orgId, link);
      partners.push(
        BigInt(link.fromId === id.toString() ? link.toId : link.fromId),
      );
    }
    if (await closesSubtaskCycle(tx, { fromId: id, toId: id }))
      throw new TaskMergeError("cycle");
    if (manifest.recurrence) {
      const rule = manifest.recurrence;
      await tx.taskRecurrence.createMany({
        data: [
          {
            id: BigInt(rule.id),
            orgId: viewer.orgId,
            taskId: id,
            rrule: rule.rrule,
            dtstart: new Date(`${rule.dtstart}T00:00:00.000Z`),
            rollSeq: rule.rollSeq,
            timezone: rule.timezone,
            offsetDays: rule.offsetDays,
            mode: rule.mode,
            shorthand: rule.shorthand,
            lastRolledAt:
              rule.lastRolledAt === null ? null : new Date(rule.lastRolledAt),
            createdAt: new Date(rule.createdAt),
          },
        ],
        skipDuplicates: true,
      });
      if (rule.completionIds.length > 0) {
        await tx.taskCompletion.updateMany({
          where: {
            id: { in: ids(rule.completionIds) },
            taskId: id,
            recurrenceId: null,
          },
          data: { recurrenceId: BigInt(rule.id) },
        });
      }
    }

    const data: Prisma.TaskUncheckedUpdateInput = { updatedAt: new Date() };
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const wrote = manifest.filledWith;
    if (manifest.filled.priority !== undefined) {
      if (target.priority === wrote.priority) {
        data.priority = manifest.filled.priority;
        before.priority = target.priority;
        after.priority = manifest.filled.priority;
      } else kept.push("priority");
    }
    if (manifest.filled.dates) {
      const dates = manifest.filled.dates;
      const still =
        !!wrote.dates &&
        iso(target.startAt) === wrote.dates.startAt &&
        iso(target.dueAt) === wrote.dates.dueAt &&
        target.allDay === wrote.dates.allDay &&
        target.timezone === wrote.dates.timezone;
      if (still) {
        data.startAt = null;
        data.dueAt = null;
        data.allDay = dates.allDay;
        data.timezone = dates.timezone;
        before.startAt = target.startAt
          ? formatInstant(target.startAt, target.timezone)
          : null;
        before.dueAt = target.dueAt
          ? formatInstant(target.dueAt, target.timezone)
          : null;
        after.startAt = null;
        after.dueAt = null;
      } else kept.push("dates");
    }
    // NOTE: a date the merge filled alone goes back to empty while it is still the one it wrote, on the
    // same kind of day and zone (fazer-ai/projects#1318).
    const days = wrote.days ?? {
      allDay: source.allDay,
      timezone: source.allDay ? source.timezone : target.timezone,
    };
    const sameDays =
      target.allDay === days.allDay && target.timezone === days.timezone;
    let datesKept = false;
    if (manifest.filled.startAt !== undefined) {
      if (
        sameDays &&
        iso(target.startAt) === (wrote.startAt ?? null) &&
        target.startAt
      ) {
        data.startAt = null;
        before.startAt = formatInstant(target.startAt, target.timezone);
        after.startAt = null;
      } else datesKept = true;
    }
    if (manifest.filled.dueAt !== undefined) {
      if (
        sameDays &&
        iso(target.dueAt) === (wrote.dueAt ?? null) &&
        target.dueAt
      ) {
        data.dueAt = null;
        before.dueAt = formatInstant(target.dueAt, target.timezone);
        after.dueAt = null;
      } else datesKept = true;
    }
    if (datesKept && !kept.includes("dates")) kept.push("dates");
    // NOTE: with no date left the task is one with no dates, which is never a whole day (docs/data-model.md).
    const startAfter =
      data.startAt === undefined ? target.startAt : data.startAt;
    const dueAfter = data.dueAt === undefined ? target.dueAt : data.dueAt;
    if (
      target.allDay &&
      data.allDay === undefined &&
      startAfter === null &&
      dueAfter === null
    ) {
      data.allDay = false;
      before.allDay = true;
      after.allDay = false;
    }
    if (manifest.description) {
      if (target.description === manifest.description.after) {
        const previous = manifest.description.before;
        const derived = await deriveFromDescription(tx, previous, viewer.orgId);
        data.description = previous;
        data.descriptionText = derived.descriptionText;
        data.mentionUserIds = derived.mentionUserIds;
        before.description = target.description;
        after.description = previous;
      } else kept.push("description");
    }
    await tx.task.update({ where: { id: intoId }, data });

    const redirects = ids(manifest.redirects);
    if (redirects.length > 0) {
      await tx.task.updateMany({
        where: { id: { in: redirects }, mergedIntoId: intoId },
        data: { mergedIntoId: id },
      });
    }
    // NOTE: the source is back in the lists; its counts and the target's changed.
    await tx.task.update({ where: { id }, data: { updatedAt: new Date() } });

    const detail = await detailOf(tx, viewer, await readTask(tx, id));
    const base = {
      orgId: viewer.orgId,
      entityType: "TASK" as const,
      actorId: viewer.userId,
      actorVia: actor.via,
    };
    await recordActivities(tx, [
      {
        ...base,
        entityId: intoId,
        action: "task.unmerged_here",
        ...(Object.keys(after).length > 0 ? { before, after } : {}),
        meta: {
          sourceId: id.toString(),
          sourceNumber: source.number.toString(),
          ...(kept.length > 0 ? { kept } : {}),
        },
      },
      {
        ...base,
        entityId: id,
        action: "task.unmerged",
        before: { mergedIntoId: intoId.toString() },
        after: { mergedIntoId: null },
        meta: { intoId: intoId.toString() },
      },
    ]);
    emit({ taskId: id, projectId: source.projectId, action: "updated" });
    emit({ taskId: intoId, projectId: target.projectId, action: "updated" });
    await announcePartners(
      tx,
      emit,
      partners.filter((other) => other !== intoId && other !== id),
    );
    return { task: detail, kept };
  });
}

async function restoreLink(
  tx: TransactionClient,
  orgId: bigint,
  link: LinkRowJson,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO "entity_links" ("id", "from_type", "from_id", "to_type", "to_id", "kind", "created_by_id", "org_id", "created_at")
    VALUES (${BigInt(link.id)}, 'TASK', ${BigInt(link.fromId)}, 'TASK', ${BigInt(link.toId)}, ${link.kind}::"LinkKind",
      ${BigInt(link.createdById)}, ${orgId}, ${new Date(link.createdAt)})
    ON CONFLICT DO NOTHING
  `;
}
