import { AsyncLocalStorage } from "node:async_hooks";
import {
  Prisma,
  type ProjectKind,
  type StatusCategory,
  type UserKind,
} from "@/../generated/prisma/client";
import {
  type ActorVia,
  activitiesLast,
  type RecordActivityInput,
  recordActivities,
  recordActivity,
  registerFormerViewers,
  registerPayloadFilter,
  registerVisibleEntities,
} from "@/api/features/core/activity/activity.service";
import {
  ACTIVE_USER_WHERE,
  memberCount,
} from "@/api/features/core/principals/active-user";
import {
  AVATAR_SELECT,
  avatarUrlOf,
  type OwnerView,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import { resolveMentions } from "@/api/features/core/principals/mentions";
import {
  type ProjectAudience,
  publishTaskChange,
  type TaskChangeAction,
} from "@/api/features/realtime/realtime.service";
import {
  type NewsSince,
  newsOfTasks,
} from "@/api/features/tasks/links/links.news";
import {
  linksOfTasks,
  type TaskLinkView,
} from "@/api/features/tasks/links/links.read";
// NOTE: A deliberate import cycle: the projects service calls the three hooks at the bottom of this
// file, and tasks reuse THE visibility predicate and the Inbox from it instead of restating them.
// Both sides only touch the other's exports inside function bodies, so evaluation order is moot.
import {
  type PersonWithoutAccess,
  peopleWithoutAccess,
} from "@/api/features/tasks/projects/access.service";
import { PROJECT_TREE_LOCK_KEY } from "@/api/features/tasks/projects/projects.lock";
import {
  type AudienceSnapshot,
  audienceBeforeSql,
  ensureInbox,
  findInbox,
  namedProjectFilter,
  type ProjectViewer,
  privacySql,
  privacyWhere,
  projectAudienceSnapshots,
  projectAudiences,
  recordInboxCreated,
  viewerOf,
  visibleWhere,
} from "@/api/features/tasks/projects/projects.service";
import {
  completeOccurrence,
  completionForOccurrence,
  finalCompletionId,
  forgetFinalCompletion,
  type OccurrenceOutcome,
  occurrenceIdentity,
  type Rolled,
  undoLastRoll,
} from "@/api/features/tasks/recurrence/recurrence.roll";
import {
  RECURRENCE_SELECT,
  type RecurrenceView,
  serializeRecurrence,
} from "@/api/features/tasks/recurrence/recurrence.rules";
import {
  lockTaskStatuses,
  syncTaskReminders,
} from "@/api/features/tasks/reminders/reminders.schedule";
import {
  APPROVAL_SELECT,
  type ApprovalView,
  OPEN_REVIEW_OF_TASK,
  type ReviewView,
  serializeApproval,
  serializeReview,
} from "@/api/features/tasks/reviews/reviews.rules";
// NOTE: A deliberate import cycle, see the note in `reviews.service.ts`.
import { settleReviews } from "@/api/features/tasks/reviews/reviews.service";
import { CLOSING } from "@/api/features/tasks/statuses/statuses.rules";
import {
  addSubscriptions,
  recordSubscriptionChanges,
  type SubscriptionChange,
} from "@/api/features/tasks/subscriptions/subscriptions.store";
import {
  compareIds,
  planReorder,
  resolveIdSet,
  sortTasks,
  TASK_SORT_ORDER_MAX,
  TASK_SORT_STEP,
} from "@/api/features/tasks/tasks/tasks.rules";
import type { Principal } from "@/api/lib/auth";
import { clock } from "@/api/lib/clock";
import { inOrganizationOf, scanClient } from "@/api/lib/cross-org";
import { numbersOfIds } from "@/api/lib/entity-numbers";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { type ChecklistToggle, toggleChecklistItem } from "@/shared/checklist";
import {
  allDayInstant,
  calendarDateIn,
  formatInstant,
  parseExactInstant,
  resolveDateInput,
} from "@/shared/dates";
import { isValidTimezone } from "@/shared/handles";
import {
  type ImportedAuthorView,
  importedAuthorView,
} from "@/shared/imported-author";
import { markdownToText } from "@/shared/markdown";

// NOTE: Who is acting on a task: what they can see (the project viewer), how they reached the
// system, whether they are a person (only a person has an Inbox) and their timezone, which is what
// `hoje`/`amanhã` and a new task's own zone are read in.
export interface TaskActor {
  viewer: ProjectViewer;
  via: ActorVia;
  kind: UserKind;
  timezone: string;
}

export function actorOf(principal: Principal): TaskActor {
  return {
    viewer: viewerOf(principal),
    via: principal.via,
    kind: principal.user.kind,
    timezone: principal.user.timezone,
  };
}

// NOTE: What a write tells the realtime topic once it has committed. Collected while the
// transaction runs and published by whoever owns the commit (see `inTransaction` below and the
// controller), so nothing is announced for a write that rolled back. `fromProjectId` is the project
// a moved task left, whose readers hear about the move too.
export interface TaskEvent {
  taskId: bigint;
  // NOTE: the task's number when the writer has it and the row may be gone by the time the
  // audiences are read (a purge); otherwise `withAudiences` reads it (S4b).
  taskNumber?: bigint;
  projectId: bigint;
  action: TaskChangeAction;
  fromProjectId?: bigint;
}

// NOTE: A `TaskEvent` with who may hear it, read inside the write's transaction from the projects
// it leaves (`projectAudiences`, the rule `projects.changed` follows): a task in a private or
// personal project is announced only to the people who can see that project (fazer-ai/projects#141).
export interface TaskChange {
  taskId: bigint;
  taskNumber?: bigint;
  projectId: bigint;
  action: TaskChangeAction;
  audience: ProjectAudience;
  from?: { projectId: bigint; audience: ProjectAudience };
  // NOTE: people whose Inbox the write changed, told `notifications.changed` after the commit
  // (fazer-ai/projects#470: a comment deleted takes its notifications in the same write).
  inboxOf?: readonly bigint[];
}

export async function withAudiences(
  tx: TransactionClient,
  events: readonly TaskEvent[],
): Promise<TaskChange[]> {
  // NOTE: S4b. Each task's number, its id on the wire, read in the write's transaction; a purge
  // names its own, read before the row went.
  const numbers = await numbersOfIds(
    "task",
    events.flatMap((event) =>
      event.taskNumber === undefined && event.taskId !== 0n
        ? [event.taskId]
        : [],
    ),
    tx,
  );
  const audiences = await projectAudiences(
    tx,
    events.flatMap((event) =>
      event.fromProjectId === undefined
        ? [event.projectId]
        : [event.projectId, event.fromProjectId],
    ),
  );
  // NOTE: a project the write left is always there (deleted ones included), so this only guards
  // the types; nobody hears about a task whose project cannot be read. Organization 0 does not
  // exist, so no socket listens on its topics either.
  const nobody: ProjectAudience = { orgId: 0n, everyone: false, userIds: [] };
  return events.map(({ fromProjectId, ...event }) => ({
    ...event,
    taskNumber: event.taskNumber ?? numbers.get(event.taskId),
    audience: audiences.get(event.projectId) ?? nobody,
    ...(fromProjectId === undefined
      ? {}
      : {
          from: {
            projectId: fromProjectId,
            audience: audiences.get(fromProjectId) ?? nobody,
          },
        }),
  }));
}

export class TaskNotFoundError extends Error {
  // NOTE: `person` is who a write on the task names, unknown here or without access to it
  // (fazer-ai/projects#736), and `project_person` the same for a write on a project (#1584).
  constructor(
    readonly which: "task" | "project" | "person" | "project_person",
  ) {
    super(`${which} not found`);
    this.name = "TaskNotFoundError";
  }
}

// NOTE: fazer-ai/projects#432. A PATCH made on a task as it was at `ifUpdatedAt` reached a task
// that changed since: nothing is written, and the refusal carries the task as it is now, read by the
// caller, so a client shows both values instead of overwriting in silence.
export class TaskConflictError extends Error {
  constructor(readonly current: TaskDetail) {
    super("task changed since ifUpdatedAt");
    this.name = "TaskConflictError";
  }
}

// NOTE: fazer-ai/projects#454. A box toggled on a description that no longer has that item as the
// caller saw it (another state, another text, or no N-th item at all): nothing is written, and the
// refusal carries the task as it is now, so the panel shows what is really there.
export class TaskChecklistConflictError extends Error {
  constructor(readonly current: TaskDetail) {
    super("the checklist item changed");
    this.name = "TaskChecklistConflictError";
  }
}

export type TaskRule =
  | "agent_needs_project"
  | "foreign_inbox"
  | "project_merged"
  | "unknown_status"
  | "status_outside_workflow"
  | "unknown_assignee"
  | "not_a_member"
  | "unknown_label"
  | "title_blank"
  | "invalid_date"
  | "invalid_timezone"
  | "all_day_mismatch"
  | "reorder_duplicate"
  | "reorder_projects"
  | "reopen_not_undoable"
  // NOTE: fazer-ai/projects#1241. A task merged into itself, as a project's `merge_self`.
  | "merge_self";

export class TaskRuleError extends Error {
  constructor(readonly rule: TaskRule) {
    super(`task rule violated: ${rule}`);
    this.name = "TaskRuleError";
  }
}

// NOTE: fazer-ai/projects#1241. A refusal about a merge, answered 409 with its rule as `code`: a
// merged task is a redirect that takes no write (`merged`, merging it again or into it included), a
// merge that would put the target under itself in the subtask tree (`cycle`), an undo of a task that
// is not merged (`not_merged`), and an undo whose target was merged into another task since
// (`target_merged`).
export type TaskMergeRule =
  | "merged"
  | "cycle"
  | "not_merged"
  | "target_merged"
  | "undo_conflict"
  // NOTE: fazer-ai/projects#1317. An undo naming a target that is not the task's last merge's.
  | "undo_stale"
  // NOTE: fazer-ai/projects#1317. A file still uploading on the task that would lose it.
  | "uploads_pending"
  // NOTE: fazer-ai/projects#1314. A merge that would show the source to more people, written without
  // the dry run's `audienceKey` for those readers: the caller reviewed an audience that is not the one
  // at the write.
  | "audience_unconfirmed";

export class TaskMergeError extends Error {
  constructor(readonly rule: TaskMergeRule) {
    super(`task merge refused: ${rule}`);
    this.name = "TaskMergeError";
  }
}

// NOTE: fazer-ai/projects#1241. A merge that would show the source's comments and files to people who
// could not see it, asked by someone who is neither the source project's owner nor an admin.
export class TaskMergeForbiddenError extends Error {
  // NOTE: `unmerge` when the undo would carry back what was written on the target to more people.
  constructor(readonly way: "merge" | "unmerge" = "merge") {
    super("only the project's owner or an admin may widen who sees it");
    this.name = "TaskMergeForbiddenError";
  }
}

// NOTE: Round 39 review, renamed round 40 (`occurrenceDueAt` -> `occurrence`, team decision, see
// decisions[]): a due-less recurring task's occurrence is its `startAt`, not its `dueAt`, and the
// old name said otherwise. `completeTask`'s input, `TaskPatch`'s own field, always echoes back an
// exact ISO instant this API itself produced on an earlier response, never a relative word
// (`resolveDateInput`'s vocabulary, for `startAt`/`dueAt` themselves, does not apply here) -- a plain
// `Date` parse is all it needs. `undefined` (omitted) skips `rollIfRecurring`'s guard entirely; `null`
// is a real value (the caller displayed a task with no due date at all); anything that fails to parse
// is a 422, same vocabulary as `invalid_date`.
function parseOccurrence(
  raw: string | null | undefined,
): Date | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new TaskRuleError("invalid_date");
  return parsed;
}

const STATUS_SELECT = {
  id: true,
  workflowId: true,
  name: true,
  category: true,
  color: true,
} as const;

const TASK_SELECT = {
  id: true,
  number: true,
  projectId: true,
  statusId: true,
  title: true,
  description: true,
  descriptionFormat: true,
  descriptionText: true,
  mentionUserIds: true,
  priority: true,
  startAt: true,
  dueAt: true,
  allDay: true,
  timezone: true,
  doneAt: true,
  doneById: true,
  sortOrder: true,
  createdById: true,
  createdVia: true,
  importedAuthor: true,
  externalSource: true,
  externalId: true,
  mergedIntoId: true,
  mergedInto: { select: { number: true, title: true } },
  createdAt: true,
  updatedAt: true,
  project: { select: { id: true, number: true, title: true, kind: true } },
  status: { select: STATUS_SELECT },
  // NOTE: name and avatar for the panel's "Created by" line (fazer-ai/projects#418), as the assignees.
  createdBy: {
    select: { id: true, handle: true, name: true, ...AVATAR_SELECT },
  },
  assignees: {
    select: {
      user: {
        select: {
          id: true,
          handle: true,
          name: true,
          ownerId: true,
          ...AVATAR_SELECT,
        },
      },
    },
  },
  labels: {
    select: { label: { select: { id: true, title: true, color: true } } },
  },
  recurrence: { select: RECURRENCE_SELECT },
  waits: OPEN_REVIEW_OF_TASK,
} as const satisfies Prisma.TaskSelect;

export type TaskRow = Prisma.TaskGetPayload<{ select: typeof TASK_SELECT }>;

interface StatusRow {
  id: bigint;
  name: string;
  category: StatusCategory;
  color: string | null;
}

export interface TaskDetail {
  id: string;
  // NOTE: fazer-ai/projects#1241. The task a merge sent this one into, as `{ id, title }`, null when
  // it was not merged and also when this reader cannot see that task, as a project's `mergedIntoId`
  // is. `merged` says whether it was merged at all: a merged task is out of every list and refuses
  // every write, and a client opening it goes to `mergedInto`.
  mergedInto: { id: string; title: string } | null;
  merged: boolean;
  projectId: string;
  // NOTE: `kind` tells the personal project apart, whose default title a client shows in the
  // reader's language (fazer-ai/projects#84).
  project: { id: string; title: string; kind: ProjectKind };
  statusId: string;
  status: {
    id: string;
    // NOTE: the workflow the status belongs to, which is the task's project's: the statuses a
    // client offers for this task are this workflow's.
    workflowId: string;
    name: string;
    category: StatusCategory;
    color: string | null;
  };
  title: string;
  description: string | null;
  descriptionFormat: "MARKDOWN";
  descriptionText: string | null;
  mentionUserIds: string[];
  priority: number;
  startAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  timezone: string;
  doneAt: string | null;
  doneById: string | null;
  // NOTE: THE answer to "is this task open", `isOpenTask` itself, alongside `doneAt` rather than
  // leaving a reader to reconstruct it. `doneAt` alone under-reports (a CANCELED task can have no
  // `doneAt`, see the NOTE on `openTaskWhere`), so a client rendering a task fetched with
  // `done=true` (or `show=all`) cannot otherwise tell an open task from a closed one.
  isOpen: boolean;
  sortOrder: number;
  createdById: string;
  createdBy: {
    id: string;
    handle: string;
    kind: UserKind;
    // NOTE: fazer-ai/projects#418. Always sent; optional in the type for the callers that build a
    // task by hand.
    name?: string | null;
    avatarUrl?: string | null;
    owner?: OwnerView | null;
  };
  createdVia: ActorVia;
  // NOTE: fazer-ai/projects#969 (docs/portability.md 4.5): who wrote it in the archive it was imported
  // from, when that person is nobody here (or was an agent), and the screens show it in place of
  // `createdBy`, who ran the import. Name and source only: the archive's e-mail stays in the archive.
  importedAuthor: ImportedAuthorView | null;
  assignees: Array<{
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
    avatarUrl: string | null;
    // NOTE: the person behind an assigned agent, null for a person: whether whoever asks for a
    // review is one of the assignees is read by the person (`defaultOnApprove`,
    // fazer-ai/projects#336), on the server and on the screen that preselects it. Always sent;
    // optional in the type for the callers that build a task by hand.
    ownerId?: string | null;
    // NOTE: fazer-ai/projects#337. Whose agent it is, for the badge on its avatar; null for a human.
    owner?: OwnerView | null;
  }>;
  labels: Array<{ id: string; title: string; color: string | null }>;
  recurrence: RecurrenceView | null;
  // NOTE: fazer-ai/projects#259. The open review request, null without one: the task is waiting on
  // `approver` since `requestedAt`.
  review: ReviewView | null;
  // NOTE: fazer-ai/projects#340. On a closed task whose last request ended approved, who approved it
  // and when; null on an open task and on any other ending.
  lastApproval: ApprovalView | null;
  links: TaskLinkView[];
  linksCount: number;
  commentsCount: number;
  // NOTE: Complete attachments that are not removed (fazer-ai/projects#210).
  attachmentsCount: number;
  // NOTE: The occurrences recorded as completed (a recurring task's history, kept when its rule is
  // removed), so a panel reads that history only when there is some (fazer-ai/projects#297).
  completionsCount: number;
  // NOTE: fazer-ai/projects#1237. The reader's own latest session that wrote on the task, for the
  // row's shortcut that copies its resume command; null for everyone else (docs/agent-sessions.md).
  lastAgentSession: TaskAgentSessionView | null;
  externalSource: string | null;
  externalId: string | null;
  createdAt: string;
  updatedAt: string;
}

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

function idString(value: bigint | null): string | null {
  return value?.toString() ?? null;
}

// NOTE: The same order everywhere a label list is shown: case-insensitive title, then the title
// itself, so `bug` and `Feature` sort as a person reads them regardless of the database collation.
export function compareTitles(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface TaskAgentSessionView {
  // NOTE: the person whose session it is, the reader (an agent reads as its person). The row offers
  // it only to that person, so a list read before someone else signed in on this browser never
  // hands the newcomer the session.
  ownerId: string;
  client: string;
  sessionId: string;
  // NOTE: the proved launch directory, else the first one the session sent, as the panel shows it.
  cwd: string | null;
  url: string | null;
  title: string | null;
  lastSeenAt: string;
}

// NOTE: What a task carries beyond its own row, and depends on who reads it: the links whose other
// side the reader can see, the comments that are not deleted, and the reader's own last session.
interface TaskExtras {
  // NOTE: fazer-ai/projects#1241. Whether the reader sees the task this one was merged into.
  mergedIntoVisible: boolean;
  links: TaskLinkView[];
  commentsCount: number;
  attachmentsCount: number;
  completionsCount: number;
  lastApproval: ApprovalView | null;
  lastAgentSession: TaskAgentSessionView | null;
}

function serializeTask(row: TaskRow, extras: TaskExtras): TaskDetail {
  return {
    // NOTE: the task's and its project's numbers in the organization, which are their ids on the
    // wire (docs/organizations.md, section 4.2).
    id: row.number.toString(),
    mergedInto:
      row.mergedInto && extras.mergedIntoVisible
        ? { id: row.mergedInto.number.toString(), title: row.mergedInto.title }
        : null,
    merged: row.mergedIntoId !== null,
    projectId: row.project.number.toString(),
    project: {
      id: row.project.number.toString(),
      title: row.project.title,
      kind: row.project.kind,
    },
    statusId: row.statusId.toString(),
    status: {
      id: row.status.id.toString(),
      workflowId: row.status.workflowId.toString(),
      name: row.status.name,
      category: row.status.category,
      color: row.status.color,
    },
    title: row.title,
    description: row.description,
    descriptionFormat: row.descriptionFormat,
    descriptionText: row.descriptionText,
    mentionUserIds: (row.mentionUserIds ?? []).map(String),
    priority: row.priority,
    // NOTE: A task's dates are shown in the task's own zone, with its offset: that is the hour it
    // was written in, and a whole day reads as noon of the right date.
    startAt: row.startAt ? formatInstant(row.startAt, row.timezone) : null,
    dueAt: row.dueAt ? formatInstant(row.dueAt, row.timezone) : null,
    allDay: row.allDay,
    timezone: row.timezone,
    doneAt: iso(row.doneAt),
    doneById: idString(row.doneById),
    isOpen: isOpenTask(row),
    sortOrder: row.sortOrder,
    createdById: row.createdById.toString(),
    createdBy: {
      id: row.createdBy.id.toString(),
      handle: row.createdBy.handle,
      kind: row.createdBy.kind,
      name: row.createdBy.name,
      avatarUrl: avatarUrlOf(row.createdBy),
      owner: ownerOf(row.createdBy),
    },
    createdVia: row.createdVia,
    importedAuthor: importedAuthorView(row.importedAuthor),
    assignees: row.assignees
      .map(({ user }) => ({
        id: user.id.toString(),
        handle: user.handle,
        name: user.name,
        kind: user.kind,
        avatarUrl: avatarUrlOf(user),
        ownerId: idString(user.ownerId),
        owner: ownerOf(user),
      }))
      .sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0)),
    labels: row.labels
      .map(({ label }) => ({
        id: label.id.toString(),
        title: label.title,
        color: label.color,
      }))
      .sort((a, b) => compareTitles(a.title, b.title)),
    recurrence: row.recurrence ? serializeRecurrence(row.recurrence) : null,
    review: serializeReview(row.waits[0]),
    lastApproval: extras.lastApproval,
    links: extras.links,
    linksCount: extras.links.length,
    commentsCount: extras.commentsCount,
    attachmentsCount: extras.attachmentsCount,
    completionsCount: extras.completionsCount,
    lastAgentSession: extras.lastAgentSession,
    externalSource: row.externalSource,
    externalId: row.externalId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// NOTE: A task is visible exactly when its project is (the visibility is inherited, never its own)
// and it is not in the trash. The search (issue #8) applies it to every filter.
export function taskVisibleWhere(viewer: ProjectViewer): Prisma.TaskWhereInput {
  return { deletedAt: null, project: visibleWhere(viewer) };
}

// NOTE: THE definition of an open task, for every count and filter that says "open": the tree's
// `openCount`, `done=false`, a reopen that has nothing to do, and the views and counters of the
// search. Not completed, not in a closing category, not in the trash. CANCELED closes a task
// without `doneAt` (cancelling is not completing, and recurrence records completions), so `doneAt`
// alone does not tell whether a task is still something to do.
// NOTE: fazer-ai/projects#1241. A merged task is neither open nor closed: it lives on only as the
// redirect to the task that absorbed it.
export function openTaskWhere(): Prisma.TaskWhereInput {
  return { deletedAt: null, mergedIntoId: null, ...openStateWhere() };
}

// NOTE: The complement of `openTaskWhere` outside the trash and the merged: completed or cancelled.
export function closedTaskWhere(): Prisma.TaskWhereInput {
  return { deletedAt: null, mergedIntoId: null, NOT: openStateWhere() };
}

// NOTE: fazer-ai/projects#1241. What a list, a view, a search or a count reads: the visible tasks
// that were not merged into another. `taskVisibleWhere` alone is what opens ONE task, which a merged
// one still answers (as the redirect to where it went).
export function listedTaskWhere(viewer: ProjectViewer): Prisma.TaskWhereInput {
  return { ...taskVisibleWhere(viewer), mergedIntoId: null };
}

function openStateWhere(): Prisma.TaskWhereInput {
  return { doneAt: null, status: { category: { notIn: [...CLOSING] } } };
}

export function isOpenTask(row: {
  doneAt: Date | null;
  deletedAt?: Date | null;
  mergedIntoId?: bigint | null;
  status: { category: StatusCategory };
}): boolean {
  // NOTE: fazer-ai/projects#1241. A merged task is a redirect, never open, as in `openTaskWhere`.
  return (
    row.doneAt === null &&
    (row.deletedAt ?? null) === null &&
    !row.mergedIntoId &&
    !CLOSING.includes(row.status.category)
  );
}

// NOTE: Whether the task with id `taskId` (an SQL expression) is one this reader may see: its
// project's privacy, ignoring deletion of either (fazer-ai/projects#22). A task id with no row is not
// visible. For the `/changes` feed's predicates, here and in `links.service.ts`.
export function taskVisibleSql(
  principal: Principal,
  taskId: Prisma.Sql,
): Prisma.Sql {
  return Prisma.sql`EXISTS (
    SELECT 1 FROM tasks ft JOIN projects ftp ON ftp.id = ft.project_id
    WHERE ft.id = ${taskId} AND ${privacySql(viewerOf(principal), Prisma.raw("ftp"))})`;
}

// NOTE: The feed hides by privacy only, not by deletion, exactly like projects: `task.deleted` is
// the line a client caching the task needs, and the task is gone by then.
// NOTE: a purged task has no row left, so its `task.purged` is judged by the project it recorded,
// with this credential's access (an admin key sees a private project's purge, Codex r3 on #431).
registerVisibleEntities(
  "TASK",
  (
    principal,
  ) => Prisma.sql`(${taskVisibleSql(principal, Prisma.sql`a.entity_id`)}
    OR (a.action = 'task.purged' AND EXISTS (
      SELECT 1 FROM projects pp
      WHERE pp.id = (a.meta ->> 'projectId')::bigint
        AND ${privacySql(viewerOf(principal), Prisma.raw("pp"))})))`,
);

// NOTE: A task's `task.deleted`, and every `task.moved` to another project, record who saw the task
// then as `meta.audienceBefore` (Codex r13 and r15 on #213): the feed judges a task against its
// project's privacy of today, so without it a reader who cached the task would miss its deletion once
// the branch above narrows, and would never hear that it moved away from them. A move between two
// projects the same people see records it too: the destination can narrow before that reader polls,
// and nothing else tells them the task left the project they cached it in. Such a reader gets the row
// redacted, as for a project (see `audienceBeforeSql`).
registerFormerViewers("TASK", (principal) => audienceBeforeSql(principal));

// NOTE: fazer-ai/projects#371. A task's activity names projects: where a move took it from and to
// (`projectId` in `before`/`after`), the project a merge took it from (`meta.mergedFromId`) and the
// task's own project (`meta.projectId`). A reader who sees the task may not see where it came from
// or went, and gets null there, in `/changes` and in the task's own history (`listTaskActivity`).
const taskProjectFilter = namedProjectFilter({
  state: ["projectId"],
  meta: ["mergedFromId", "projectId"],
});

type TaskActivityRows = Awaited<ReturnType<typeof taskProjectFilter>>;

// NOTE: fazer-ai/projects#1241. A merge names other tasks too: where the task went (`mergedIntoId` in
// `before`/`after`, `meta.intoId`), on the task that absorbed it the source (`meta.sourceId`, with its
// `meta.sourceNumber`), and on a redirect sent on, the task it pointed at (`meta.retargetedFrom`). A
// reader who cannot see that task gets null there, judged by privacy alone as for projects, before
// `activitiesOnWire` turns the ids into numbers.
const TASK_STATE_KEYS = ["mergedIntoId"] as const;
const TASK_META_KEYS = ["intoId", "sourceId", "retargetedFrom"] as const;

async function namedTaskFilter(
  viewer: ProjectViewer,
  rows: TaskActivityRows,
  db: Db,
): Promise<TaskActivityRows> {
  const record = (value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const idsIn = (value: unknown, keys: readonly string[]) => {
    const object = record(value);
    return object
      ? keys.flatMap((key) => {
          const id = object[key];
          return typeof id === "string" && /^\d+$/.test(id) ? [id] : [];
        })
      : [];
  };
  const named = new Set(
    rows.flatMap((row) => [
      ...idsIn(row.before, TASK_STATE_KEYS),
      ...idsIn(row.after, TASK_STATE_KEYS),
      ...idsIn(row.meta, TASK_META_KEYS),
    ]),
  );
  if (named.size === 0) return rows;
  const seen = new Set(
    (
      await db.task.findMany({
        where: {
          AND: [
            { id: { in: [...named].map(BigInt) } },
            { project: privacyWhere(viewer) },
          ],
        },
        select: { id: true },
      })
    ).map((row) => row.id.toString()),
  );
  const hide = (value: unknown, keys: readonly string[]) => {
    const object = record(value);
    if (!object) return value;
    const out = { ...object };
    for (const key of keys) {
      const id = out[key];
      if (typeof id === "string" && !seen.has(id)) {
        out[key] = null;
        if (key === "sourceId" && "sourceNumber" in out)
          out.sourceNumber = null;
      }
    }
    return out;
  };
  return rows.map((row) => ({
    ...row,
    before: hide(row.before, TASK_STATE_KEYS),
    after: hide(row.after, TASK_STATE_KEYS),
    meta: hide(row.meta, TASK_META_KEYS),
  })) as TaskActivityRows;
}

export async function taskActivityFilter(
  viewer: ProjectViewer,
  rows: Parameters<typeof taskProjectFilter>[1],
  db: Db = prisma,
): Promise<TaskActivityRows> {
  return namedTaskFilter(viewer, await taskProjectFilter(viewer, rows, db), db);
}

registerPayloadFilter("TASK", (principal, rows) =>
  taskActivityFilter(viewerOf(principal), rows),
);

// NOTE: `{ audienceBefore }` for a task leaving `from`: who sees `from` now.
async function taskMoveAudience(
  tx: TransactionClient,
  from: bigint,
): Promise<{ audienceBefore: AudienceSnapshot } | undefined> {
  const was = (await projectAudienceSnapshots(tx, [from])).get(from);
  return was ? { audienceBefore: was } : undefined;
}

export type Db = TransactionClient | typeof prisma;

async function commentCounts(
  db: Db,
  ids: readonly bigint[],
): Promise<Map<bigint, number>> {
  if (ids.length === 0) return new Map();
  const rows = await db.comment.groupBy({
    by: ["entityId"],
    where: { entityType: "TASK", entityId: { in: [...ids] }, deletedAt: null },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.entityId, row._count._all]));
}

// NOTE: fazer-ai/projects#1237. A write's answer is recorded once and replayed to whoever retries
// with the same key, and a narrower key of the same person may be the one retrying. Every write
// answer, REST or MCP, fresh or replayed, passes here on its way out: a credential without `read`
// gets no session, wherever a task detail sits in the body.
export function hideUnreadableAgentSessions(
  viewer: Pick<ProjectViewer, "readsAgentSessions">,
  node: unknown,
): void {
  if (viewer.readsAgentSessions) return;
  if (Array.isArray(node)) {
    for (const item of node) hideUnreadableAgentSessions(viewer, item);
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const record = node as Record<string, unknown>;
  if ("lastAgentSession" in record) record.lastAgentSession = null;
  for (const value of Object.values(record)) {
    hideUnreadableAgentSessions(viewer, value);
  }
}

// NOTE: fazer-ai/projects#1237. Per task, the reader's (an agent reads as its person) most recently
// seen session that wrote on it: one that only read it is an agent looking, not working. Nobody
// else's session is ever read here, as the task's own session list answers anyone else nothing.
async function lastAgentSessions(
  db: Db,
  viewer: ProjectViewer,
  ids: readonly bigint[],
): Promise<Map<bigint, TaskAgentSessionView>> {
  if (ids.length === 0 || !viewer.readsAgentSessions) return new Map();
  const rows = await db.$queryRaw<
    Array<{
      taskId: bigint;
      client: string;
      sessionId: string;
      cwd: string | null;
      url: string | null;
      title: string | null;
      lastSeenAt: Date;
    }>
  >`
    SELECT DISTINCT ON (s."task_id")
           s."task_id" AS "taskId", s."client", s."session_id" AS "sessionId",
           COALESCE(s."launch_dir", s."cwd") AS "cwd", s."url", s."title",
           s."last_seen_at" AS "lastSeenAt"
    FROM "agent_sessions" s
    WHERE s."org_id" = ${viewer.orgId}
      AND s."owner_id" = ${viewer.visibleAs}
      AND s."task_id" = ANY(${[...ids]}::bigint[])
      AND s."wrote"
    ORDER BY s."task_id", s."last_seen_at" DESC, s."id" DESC
  `;
  return new Map(
    rows.map((row) => [
      row.taskId,
      {
        ownerId: viewer.visibleAs.toString(),
        client: row.client,
        sessionId: row.sessionId,
        cwd: row.cwd,
        url: row.url,
        title: row.title,
        lastSeenAt: row.lastSeenAt.toISOString(),
      },
    ]),
  );
}

async function attachmentCounts(
  db: Db,
  ids: readonly bigint[],
): Promise<Map<bigint, number>> {
  if (ids.length === 0) return new Map();
  const rows = await db.attachment.groupBy({
    by: ["taskId"],
    where: { taskId: { in: [...ids] }, status: "READY", deletedAt: null },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.taskId, row._count._all]));
}

async function completionCounts(
  db: Db,
  ids: readonly bigint[],
): Promise<Map<bigint, number>> {
  if (ids.length === 0) return new Map();
  const rows = await db.taskCompletion.groupBy({
    by: ["taskId"],
    where: { taskId: { in: [...ids] } },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.taskId, row._count._all]));
}

// NOTE: fazer-ai/projects#340. The last ended request of each closed task, kept only when it ended
// approved (`serializeApproval`): a request cleared some other way after an approval is the newer
// answer.
// NOTE: fazer-ai/projects#340. The approval that closed each completed task as it is now: of the
// task's activities that open, close or roll it, the latest two are that approval (`review.approved`
// with `meta.effect: "complete"`, which an approver completing a `return` request by hand records
// too) and the completion it made, in either order. A reopening since, an approval that returned the
// task, or one that rolled a series whose last occurrence was then completed by hand leaves none
// (Codex r14 to r17 and r22 on #392).
async function lastApprovals(
  db: Db,
  rows: readonly TaskRow[],
): Promise<Map<bigint, ApprovalView>> {
  // NOTE: Codex r21 on #392. Only a completed task (`doneAt`) can be one an approval closed: a
  // canceled one is closed too, but cancelling is not completing.
  const ids = rows.filter((row) => row.doneAt !== null).map((row) => row.id);
  if (ids.length === 0) return new Map();
  const recent = await db.$queryRaw<
    Array<{ entityId: bigint; action: string; meta: unknown; createdAt: Date }>
  >`
    SELECT "entityId", "action", "meta", "createdAt" FROM (
      SELECT a."entity_id" AS "entityId", a."action", a."meta", a."created_at" AS "createdAt",
             row_number() OVER (PARTITION BY a."entity_id" ORDER BY a."id" DESC) AS "rank"
      FROM "activities" a
      WHERE a."entity_type" = 'TASK'
        AND a."entity_id" = ANY(${ids}::bigint[])
        AND a."action" IN ('review.approved', 'task.reopened', 'task.completed', 'task.rolled')
    ) ranked
    WHERE "rank" <= 2
    ORDER BY "entityId", "rank"
  `;
  const logged = new Map<bigint, typeof recent>();
  for (const row of recent) {
    logged.set(row.entityId, [...(logged.get(row.entityId) ?? []), row]);
  }
  // NOTE: Codex r18 on #392. A write answers with the task before its activities are inserted
  // (`activitiesLast`), so the approval that just completed it is not in the log yet: the task's
  // latest ended request, approved after everything logged, is that approval.
  const ended = await db.taskWait.findMany({
    where: { taskId: { in: ids }, kind: "REVIEW", resolvedAt: { not: null } },
    orderBy: [{ taskId: "asc" }, { resolvedAt: "desc" }, { id: "desc" }],
    distinct: ["taskId"],
    select: {
      ...APPROVAL_SELECT,
      id: true,
      externalSource: true,
      completionId: true,
      resolvedById: true,
    },
  });
  // NOTE: fazer-ai/projects#966. A task an import wrote has none of these activities (its history is
  // its import, docs/portability.md section 13), so for it the request itself says whether its
  // approval closed the task: an approval that recorded a completion closed it when that completion is
  // still the task's last; one that recorded none closed it when its approver completed the task at
  // the moment it ended (a `complete` approval, or completing a `return` request by hand). A `return`
  // approval followed by a completion of someone else's, or later, is not it, and neither is an
  // approval whose task was reopened and completed again before the export.
  const imported = ended.filter(
    (wait) =>
      wait.externalSource !== null &&
      !logged.has(wait.taskId) &&
      wait.outcome === "APPROVED" &&
      wait.completionId !== null,
  );
  // NOTE: The task's last completion, kept only when it ended the series (no next date): an approval
  // that rolled an occurrence did not close the task, even when the rule was removed and the task
  // completed by hand after it.
  const taskOf = new Map(rows.map((row) => [row.id, row]));
  const lastCompletion = new Map<bigint, bigint>();
  if (imported.length > 0) {
    // NOTE: one row per task, its latest, chosen in PostgreSQL rather than after fetching the history.
    const rows = await db.$queryRaw<
      Array<{
        taskId: bigint;
        id: bigint;
        nextDueAt: Date | null;
        completedAt: Date;
      }>
    >`
      SELECT DISTINCT ON (c."task_id") c."task_id" AS "taskId", c."id", c."next_due_at" AS "nextDueAt",
        c."completed_at" AS "completedAt"
      FROM "task_completions" c
      WHERE c."task_id" = ANY(${imported.map((wait) => wait.taskId)}::bigint[])
      ORDER BY c."task_id", c."id" DESC
    `;
    // NOTE: and only when it is the completion that closes the task now (the series' last occurrence and
    // its move to done share one timestamp): a rule removed and the task completed by hand later is not.
    for (const row of rows) {
      const task = taskOf.get(row.taskId);
      if (
        row.nextDueAt === null &&
        task?.doneAt != null &&
        Math.abs(task.doneAt.getTime() - row.completedAt.getTime()) < 1000
      )
        lastCompletion.set(row.taskId, row.id);
    }
  }
  const approvals = new Map<bigint, ApprovalView>();
  const fromLog: bigint[] = [];
  for (const wait of ended) {
    const [last, before] = logged.get(wait.taskId) ?? [];
    if (wait.externalSource !== null && !last) {
      const task = taskOf.get(wait.taskId);
      const closed =
        wait.outcome === "APPROVED" &&
        (wait.completionId !== null
          ? lastCompletion.get(wait.taskId) === wait.completionId
          : task?.doneAt != null &&
            wait.resolvedAt !== null &&
            task.doneById === wait.resolvedById &&
            Math.abs(task.doneAt.getTime() - wait.resolvedAt.getTime()) < 1000);
      const approval = closed ? serializeApproval(wait) : null;
      if (approval) approvals.set(wait.taskId, approval);
      continue;
    }
    const metaOf = (row: (typeof recent)[number] | undefined) =>
      row?.meta as { effect?: unknown; reviewId?: unknown } | null | undefined;
    // NOTE: an imported request is never the approval a write just made (fazer-ai/projects#966): a
    // newer archive may add one to a task completed here, and it closed nothing here.
    const unlogged =
      wait.externalSource === null &&
      wait.outcome === "APPROVED" &&
      wait.resolvedAt !== null &&
      (!last || last.createdAt < wait.resolvedAt) &&
      metaOf(last)?.reviewId !== wait.id.toString() &&
      metaOf(before)?.reviewId !== wait.id.toString();
    if (unlogged) {
      const approval = serializeApproval(wait);
      if (approval) approvals.set(wait.taskId, approval);
      continue;
    }
    const approved = [last, before].find(
      (row) =>
        row?.action === "review.approved" &&
        metaOf(row)?.effect === "complete" &&
        typeof metaOf(row)?.reviewId === "string",
    );
    const completed = [last, before].some(
      (row) => row?.action === "task.completed",
    );
    if (approved && completed) {
      fromLog.push(BigInt(metaOf(approved)?.reviewId as string));
    }
  }
  if (fromLog.length > 0) {
    const waits = await db.taskWait.findMany({
      where: { id: { in: fromLog } },
      select: APPROVAL_SELECT,
    });
    for (const wait of waits) {
      const approval = serializeApproval(wait);
      if (approval) approvals.set(wait.taskId, approval);
    }
  }
  return approvals;
}

// NOTE: fazer-ai/projects#1241. Which of these tasks' merge targets the reader sees.
async function visibleMergeTargets(
  db: Db,
  viewer: ProjectViewer,
  rows: readonly TaskRow[],
): Promise<Set<bigint>> {
  const targets = [
    ...new Set(
      rows.flatMap((row) =>
        row.mergedIntoId === null ? [] : [row.mergedIntoId],
      ),
    ),
  ];
  if (targets.length === 0) return new Set();
  const visible = await db.task.findMany({
    where: { AND: [{ id: { in: targets } }, taskVisibleWhere(viewer)] },
    select: { id: true },
  });
  return new Set(visible.map((task) => task.id));
}

// NOTE: Every task a route returns goes through here, so its links and its comment count are the
// same wherever it shows up, and computed for the reader asking: a link whose other side that
// reader cannot see is neither listed nor counted.
async function detailsOf(
  db: Db,
  viewer: ProjectViewer,
  rows: readonly TaskRow[],
): Promise<TaskDetail[]> {
  const ids = rows.map((row) => row.id);
  const merged = await visibleMergeTargets(db, viewer, rows);
  const links = await linksOfTasks(db, ids, taskVisibleWhere(viewer));
  const comments = await commentCounts(db, ids);
  const attachments = await attachmentCounts(db, ids);
  const completions = await completionCounts(db, ids);
  const approvals = await lastApprovals(db, rows);
  const sessions = await lastAgentSessions(db, viewer, ids);
  return rows.map((row) =>
    serializeTask(row, {
      mergedIntoVisible:
        row.mergedIntoId !== null && merged.has(row.mergedIntoId),
      links: links.get(row.id) ?? [],
      commentsCount: comments.get(row.id) ?? 0,
      attachmentsCount: attachments.get(row.id) ?? 0,
      completionsCount: completions.get(row.id) ?? 0,
      lastApproval: approvals.get(row.id) ?? null,
      lastAgentSession: sessions.get(row.id) ?? null,
    }),
  );
}

export async function detailOf(
  db: Db,
  viewer: ProjectViewer,
  row: TaskRow,
): Promise<TaskDetail> {
  const [detail] = await detailsOf(db, viewer, [row]);
  return detail as TaskDetail;
}

export async function readTask(db: Db, id: bigint): Promise<TaskRow> {
  const row = await db.task.findUnique({ where: { id }, select: TASK_SELECT });
  if (!row) throw new TaskNotFoundError("task");
  return row;
}

// NOTE: The task as a write answers with it, read back inside the write's own transaction. For the
// writes that live in other modules and run under this one's lock (fazer-ai/projects#259).
export async function taskDetailIn(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<TaskDetail> {
  return detailOf(tx, viewer, await readTask(tx, id));
}

// NOTE: Who a write that can end a review request acted as (fazer-ai/projects#259): the approver
// completing a task is the approval, anyone else completing it clears the request.
export function reviewActor(actor: TaskActor) {
  return {
    userId: actor.viewer.userId,
    visibleAs: actor.viewer.visibleAs,
    via: actor.via,
    orgId: actor.viewer.orgId,
  };
}

// NOTE: fazer-ai/projects#1241. The one caller that writes on a redirect: the undo of an import, which
// removes the rows its run wrote, a merged task among them (`imports.undo.ts`). Every other write on a
// merged task stays refused.
const redirectWrites = new AsyncLocalStorage<true>();

export function asImportUndo<T>(run: () => Promise<T>): Promise<T> {
  return redirectWrites.run(true, run);
}

// NOTE: The preimage of every write is read UNDER the row lock, so two concurrent writes chain in
// the audit trail instead of both describing a change from the same state. Prisma has no
// `FOR UPDATE`, so the lock is taken raw and the row is then read through the visibility
// predicate, which sees the latest committed state because nobody else can change it any more.
export async function lockVisibleTask(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<TaskRow> {
  const row = await lockVisibleTaskRow(tx, viewer, id);
  // NOTE: fazer-ai/projects#1241. A merged task is a redirect: every write on it is refused.
  if (row.mergedIntoId && !redirectWrites.getStore())
    throw new TaskMergeError("merged");
  return row;
}

// NOTE: `lockVisibleTask` without the refusal of a merged task, for the merge and its undo.
export async function lockVisibleTaskRow(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<TaskRow> {
  await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
  const row = await tx.task.findFirst({
    where: { AND: [{ id }, taskVisibleWhere(viewer)] },
    select: TASK_SELECT,
  });
  if (!row) throw new TaskNotFoundError("task");
  return row;
}

// NOTE: A task that another write hangs off (a comment, a link, a subscription). Share-locked
// first, so a concurrent delete or move (both take the row FOR UPDATE) either lands before this
// looks, and is seen, or waits for this write to commit; then read through the visibility
// predicate like every other lookup.
export async function requireVisibleTask(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<{ id: bigint; projectId: bigint }> {
  await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR SHARE`;
  const row = await tx.task.findFirst({
    where: { AND: [{ id }, taskVisibleWhere(viewer)] },
    select: { id: true, projectId: true, mergedIntoId: true },
  });
  if (!row) throw new TaskNotFoundError("task");
  // NOTE: fazer-ai/projects#1241. Nothing new hangs off a merged task (a comment, a link, a file, a
  // subscription): it all lives on the task that absorbed it.
  if (row.mergedIntoId && !redirectWrites.getStore())
    throw new TaskMergeError("merged");
  return { id: row.id, projectId: row.projectId };
}

export async function isTaskVisible(
  viewer: ProjectViewer,
  id: bigint,
  db: Db = prisma,
): Promise<boolean> {
  const row = await db.task.findFirst({
    where: { AND: [{ id }, taskVisibleWhere(viewer)] },
    select: { id: true },
  });
  return row !== null;
}

// NOTE: The task's dates (and roll sequence) as the request saw them, read BEFORE `lockVisibleTask`
// waits for the row. It is what tells a recurring task's second completion of the same occurrence
// (sent while the first one held the lock and rolled the date) from a completion of the next
// occurrence: see `completeOccurrence`. Read as ONE raw SQL statement rather than Prisma's own
// `select: { recurrence: {...} } }`, which the default "query" relation strategy (`relationJoins` is
// not enabled here) compiles into TWO SEPARATE statements, with no lock protecting either (this read
// happens BEFORE the row lock, on purpose). A completion that commits between the two can change
// both the task's dates AND the rule's `rollSeq`, leaving this read with the OLD dates paired with
// the NEW seq, a combination `completeOccurrence`'s duplicate check never recognizes as either "this
// exact occurrence" or "the seq already consumed", so it rolls again and skips the occurrence the
// winner just completed. One statement, one snapshot for both halves, the same way `lockVisibleTask`
// takes its lock raw because Prisma has no `FOR UPDATE`.
async function datesBeforeLock(
  tx: TransactionClient,
  id: bigint,
): Promise<{
  dueAt: Date | null;
  startAt: Date | null;
  rollSeq: number | null;
  recurrenceId: bigint | null;
} | null> {
  return (await datesAndRollSeqFor(tx, [id])).get(id) ?? null;
}

// NOTE: Shared by `datesBeforeLock` (one task) and `reorderTasks`'s own pre/post-lock listing
// (several): one raw statement, one snapshot, for the reason in `datesBeforeLock`'s NOTE above.
// `ANY($1::bigint[])` rather than Prisma's own `IN` because `tx.$queryRaw`'s tagged-template
// interpolation of a JS array does not become a SQL array literal on its own.
async function datesAndRollSeqFor(
  tx: TransactionClient,
  ids: bigint[],
): Promise<
  Map<
    bigint,
    {
      dueAt: Date | null;
      startAt: Date | null;
      recurrenceId: bigint | null;
      rollSeq: number | null;
    }
  >
> {
  if (ids.length === 0) return new Map();
  const rows = await tx.$queryRaw<
    Array<{
      id: bigint;
      dueAt: Date | null;
      startAt: Date | null;
      recurrenceId: bigint | null;
      rollSeq: number | null;
    }>
  >`
    SELECT t."id" AS "id", t."due_at" AS "dueAt", t."start_at" AS "startAt",
           r."id" AS "recurrenceId", r."roll_seq" AS "rollSeq"
    FROM "tasks" t
    LEFT JOIN "task_recurrences" r ON r."task_id" = t."id"
    WHERE t."id" = ANY(${ids}::bigint[])
  `;
  return new Map(rows.map((row) => [row.id, row]));
}

// NOTE: Someone else's Inbox is a 422 as a task's destination, not the 404 an invisible project
// gets: every person has one, so its existence is no secret, and the caller (an admin included)
// learns why the write is refused.
async function refuseForeignInbox(
  db: Db,
  viewer: ProjectViewer,
  projectId: bigint,
): Promise<void> {
  const inbox = await db.project.findFirst({
    where: { id: projectId, kind: "PERSONAL", deletedAt: null },
    select: { ownerId: true },
  });
  if (inbox && inbox.ownerId !== viewer.visibleAs) {
    throw new TaskRuleError("foreign_inbox");
  }
}

// NOTE: Whether a project may receive this viewer's task.
async function destinationOf(
  db: Db,
  viewer: ProjectViewer,
  projectId: bigint,
): Promise<{ id: bigint; mergedIntoId: bigint | null }> {
  await refuseForeignInbox(db, viewer, projectId);
  const project = await db.project.findFirst({
    where: { AND: [{ id: projectId }, visibleWhere(viewer)] },
    select: { id: true, mergedIntoId: true },
  });
  if (!project) throw new TaskNotFoundError("project");
  return project;
}

// NOTE: A place a task can be put, checked inside the write. The target's row is share-locked
// first, so a concurrent merge or delete of it (both take it FOR UPDATE) either finishes before
// this looks, and is seen, or waits for this write, and then carries the task along.
// NOTE: Share-locks the project a task is about to land in, before its workflow is read: a change of
// the project's workflow (`setProjectWorkflow`, FOR UPDATE) then either finishes first and is read,
// or waits for the task to commit and remaps it. Every way a task picks a destination takes it (an
// explicit project, the implicit Inbox, a restore elsewhere); without it the task would pick a status
// of the old workflow and fail the commit-time check (Codex r4 on #580).
async function lockDestination(
  tx: TransactionClient,
  projectId: bigint,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${projectId} FOR SHARE`;
}

async function requireTaskProject(
  tx: TransactionClient,
  viewer: ProjectViewer,
  projectId: bigint,
): Promise<bigint> {
  await lockDestination(tx, projectId);
  const project = await destinationOf(tx, viewer, projectId);
  // NOTE: A merged project is a redirect, not a place.
  if (project.mergedIntoId !== null) throw new TaskRuleError("project_merged");
  return project.id;
}

// NOTE: The reauthorization every write route runs BEFORE the idempotency ledger is consulted, for
// the credential asking NOW, replays included. A recorded response was authorized once, for the
// credential that recorded it; replayed to a narrower key of the same person (an admin session's
// write, replayed by that person's key without the admin scope) it would hand over a task that key
// could never have read. They check privacy and not deletion, the same line the feed draws: the
// replay of a DELETE finds its task in the trash and still owes the 200 it recorded, while a write
// that is not a replay meets the deletion inside its transaction, with the same 404.
export async function authorizeTasks(
  viewer: ProjectViewer,
  ids: readonly bigint[],
): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const visible = await prisma.task.count({
    where: { id: { in: unique }, project: privacyWhere(viewer) },
  });
  if (visible !== unique.length) throw new TaskNotFoundError("task");
}

// NOTE: `authorizeTasks` reauthorizes the task(s) the REQUEST names, but a task's own response also
// EMBEDS other tasks it does not name: its `links`, found only while the ORIGINAL call serialized
// it, for the credential that made it. A replay to a narrower key of the same person (an admin
// session's PATCH of a public task linked to someone else's private one, replayed by that person's
// key without the admin scope) would otherwise hand over the private partner's title, id and
// project id straight from the cached body. A fresh execution needs none of this: `detailsOf` asks
// `taskVisibleWhere` for the viewer asking now.
export async function reauthorizeReplayedLinks(
  viewer: ProjectViewer,
  links: readonly TaskLinkView[],
): Promise<TaskLinkView[]> {
  if (links.length === 0) return [];
  // NOTE: the cached body names the partners by number, the wire's id, in the viewer's
  // organization (S4b).
  const numbers = [...new Set(links.map((link) => BigInt(link.task.id)))];
  const rows = await prisma.task.findMany({
    where: {
      AND: [
        { orgId: viewer.orgId, number: { in: numbers } },
        taskVisibleWhere(viewer),
      ],
    },
    select: { number: true },
  });
  const visible = new Set(rows.map((row) => row.number.toString()));
  return links.filter((link) => visible.has(link.task.id));
}

export async function authorizeDestination(
  viewer: ProjectViewer,
  projectId: bigint,
): Promise<void> {
  await refuseForeignInbox(prisma, viewer, projectId);
  const project = await prisma.project.findFirst({
    where: { AND: [{ id: projectId }, privacyWhere(viewer)] },
    select: { id: true },
  });
  if (!project) throw new TaskNotFoundError("project");
}

// NOTE: A per-project advisory lock, held only while a task's `sortOrder` is being decided: an
// append (`reserveSortOrders`, called from create, move and the merge) and a reorder can never
// interleave, whichever gets here first serializes the other behind it. Locking every existing row
// instead, the way `reorderTasks` already does for its OWN internal consistency, would also make
// every append wait on any PATCH, complete or reopen of ANOTHER task in the same project, none of
// which touch `sortOrder`: this lock covers only the operations that actually write it. Negated, so
// a lock keyed by a real (always positive) project id can never collide with a fixed key like
// `PROJECT_TREE_LOCK_KEY` or `SETUP_ADVISORY_LOCK_KEY`.
// NOTE: fazer-ai/projects#1360. The order lock comes after the statuses a write picks from, in every
// write that takes both holding the project FOR SHARE (a create, a move, a restore, a reorder), the
// status of a task whose reminders are re-planned at the end included: a replacement of the statuses holds one and waits for the next, so one write holding the
// order lock and asking for a status, with another holding a status and asking for the order lock,
// closes a cycle through it. A project merge holds the project FOR UPDATE, so none runs beside it.
async function lockTaskOrder(
  tx: TransactionClient,
  projectId: bigint,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${-projectId}::bigint)`;
}

// NOTE: fazer-ai/projects#1242. The locks `createTask` takes before its insert, in its order, for a
// linked create that must take them before it locks the tasks its links name (`lockLinkTargets`).
// Answers the project, null when it is an Inbox that does not exist yet.
export interface CreatePlace {
  projectId: bigint | null;
  statusId?: bigint;
  labelIds?: readonly bigint[];
}

export async function lockCreateDestination(
  tx: TransactionClient,
  viewer: ProjectViewer,
  place: CreatePlace,
): Promise<bigint | null> {
  const { projectId } = await lockPlace(tx, viewer, place);
  await requireLabels(tx, dedupe(place.labelIds) ?? [], viewer.orgId);
  if (projectId !== null) await lockTaskOrder(tx, projectId);
  return projectId;
}

// NOTE: where a new task lands: the project's row, its workflow and the status, locked in that order.
async function lockPlace(
  tx: TransactionClient,
  viewer: ProjectViewer,
  place: CreatePlace,
): Promise<{
  projectId: bigint | null;
  workflowId: bigint;
  status: StatusRow;
}> {
  let projectId: bigint | null;
  if (place.projectId === null) {
    // NOTE: A task without a project is captured in the Inbox of whoever the caller sees as: a
    // person's own, and for an agent its owner's (fazer-ai/projects#80). The task is still
    // authored by the agent. An Inbox that does not exist yet is created after the status, people
    // and label locks: its insert takes the organization's number counter, held to the commit, and
    // a capture waiting on a label with the counter held closed a cycle with a label delete and a
    // restore (Codex r8 on #730). It is born in the default workflow.
    const inbox = await findInbox(viewer.visibleAs, viewer.orgId, tx);
    if (inbox) await lockDestination(tx, inbox.id);
    projectId = inbox?.id ?? null;
  } else {
    projectId = await requireTaskProject(tx, viewer, place.projectId);
  }
  // NOTE: the default workflow key-share locked before its status, the order the Inbox's insert
  // takes them in: a status replacement holds the workflow and waits on its statuses, so a status
  // held first would wait on it from the insert and close a cycle (Codex r9 on #730).
  const workflowId =
    projectId === null
      ? await lockDefaultWorkflow(tx, viewer.orgId)
      : await projectWorkflow(tx, projectId);
  const status = await statusIn(tx, place.statusId, workflowId);
  return { projectId, workflowId, status };
}

function statusIn(
  tx: TransactionClient,
  statusId: bigint | undefined,
  workflowId: bigint,
): Promise<StatusRow> {
  return statusId === undefined
    ? defaultStatus(tx, workflowId)
    : requireStatus(tx, statusId, workflowId);
}

async function lastSortOrder(
  tx: TransactionClient,
  projectId: bigint,
): Promise<number | null> {
  const result = await tx.task.aggregate({
    where: { projectId, deletedAt: null },
    _max: { sortOrder: true },
  });
  return result._max.sortOrder ?? null;
}

// NOTE: The first of `count` consecutive slots at the end of a project, one step apart. Locks the
// project's task order first (see `lockTaskOrder`): without it, this unlocked aggregate can read
// the order a concurrent reorder is about to change, and land a new task's row between two the
// reorder just moved, splitting the block it asked for. When the plain `last + step * count` would
// cross the `integer` ceiling (a project that took millions of appends, or a value written by
// hand), the project's tasks are locked and renumbered in their current order first, which is
// silent like any reindex: the write that asked for the slots is the signal to re-read the order.
async function reserveSortOrders(
  tx: TransactionClient,
  projectId: bigint,
  count: number,
): Promise<number> {
  await lockTaskOrder(tx, projectId);
  const last = await lastSortOrder(tx, projectId);
  if (last === null) return TASK_SORT_STEP;
  if (last <= TASK_SORT_ORDER_MAX - TASK_SORT_STEP * count) {
    return last + TASK_SORT_STEP;
  }
  const rows = await tx.$queryRaw<Array<{ id: bigint; sortOrder: number }>>`
    SELECT "id", "sort_order" AS "sortOrder" FROM "tasks"
    WHERE "project_id" = ${projectId} AND "deleted_at" IS NULL
    ORDER BY "id" FOR UPDATE
  `;
  const ordered = sortTasks(rows);
  for (const [index, row] of ordered.entries()) {
    const sortOrder = TASK_SORT_STEP * (index + 1);
    if (row.sortOrder !== sortOrder) {
      await tx.task.update({ where: { id: row.id }, data: { sortOrder } });
    }
  }
  return TASK_SORT_STEP * (ordered.length + 1);
}

// NOTE: The workflow a project's tasks move through. A task's own status is always in it (the
// migration's commit-time check), so `statusWorkflow` of a task's status answers the same for it.
async function lockDefaultWorkflow(
  tx: TransactionClient,
  orgId: bigint,
): Promise<bigint> {
  const [workflow] = await tx.$queryRaw<Array<{ id: bigint }>>`
    SELECT "id" FROM "task_workflows" WHERE "org_id" = ${orgId} AND "is_default" FOR KEY SHARE
  `;
  if (!workflow)
    throw new Error(`organization ${orgId} has no default workflow`);
  return workflow.id;
}

async function projectWorkflow(
  tx: TransactionClient,
  projectId: bigint,
): Promise<bigint> {
  const project = await tx.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { workflowId: true },
  });
  return project.workflowId;
}

async function statusWorkflow(
  tx: TransactionClient,
  statusId: bigint,
): Promise<bigint> {
  const status = await tx.taskStatus.findUniqueOrThrow({
    where: { id: statusId },
    select: { workflowId: true },
  });
  return status.workflowId;
}

// NOTE: Share-locked, so a `PUT /statuses` changing this status's category concurrently either
// commits first (and this reads the new category) or waits for this transaction, rather than
// leaving a task whose completion was derived from a category that no longer holds by the time the
// row is written (measured: an insert referencing the status as a foreign key blocks on that
// status row's exclusive lock and can otherwise land with a category that disagrees with `doneAt`).
// A status of another workflow than the task's project is refused with its own rule, so a caller
// that picked a status from the wrong project learns which mistake it made.
async function requireStatus(
  tx: TransactionClient,
  id: bigint,
  workflowId: bigint,
): Promise<StatusRow> {
  const rows = await tx.$queryRaw<Array<StatusRow & { workflowId: bigint }>>`
    SELECT "id", "name", "category", "color", "workflow_id" AS "workflowId"
    FROM "task_statuses" WHERE "id" = ${id} FOR SHARE
  `;
  const status = rows[0];
  if (!status) throw new TaskRuleError("unknown_status");
  if (status.workflowId !== workflowId) {
    throw new TaskRuleError("status_outside_workflow");
  }
  const { workflowId: _, ...row } = status;
  return row;
}

// NOTE: Where a new task lands and where a reopened one goes back to. Every workflow has one (the
// partial unique index allows at most one, the service never leaves a workflow without it).
// Share-locked for the same reason as `requireStatus`.
async function defaultStatus(
  tx: TransactionClient,
  workflowId: bigint,
): Promise<StatusRow> {
  const rows = await tx.$queryRaw<StatusRow[]>`
    SELECT "id", "name", "category", "color" FROM "task_statuses"
    WHERE "workflow_id" = ${workflowId} AND "is_default" = true FOR SHARE
  `;
  const status = rows[0];
  if (!status) throw new Error(`no default status in workflow ${workflowId}`);
  return status;
}

// NOTE: The status `complete` uses: the workflow's first DONE one by `sortOrder`. Share-locked for
// the same reason as `requireStatus`; the `LIMIT 1` keeps the lock to the one row actually selected.
async function firstDoneStatus(
  tx: TransactionClient,
  workflowId: bigint,
): Promise<StatusRow> {
  const rows = await tx.$queryRaw<StatusRow[]>`
    SELECT "id", "name", "category", "color" FROM "task_statuses"
    WHERE "workflow_id" = ${workflowId} AND "category" = 'DONE'
    ORDER BY "sort_order" ASC, "id" ASC LIMIT 1 FOR SHARE
  `;
  const status = rows[0];
  if (!status) throw new Error(`no DONE status in workflow ${workflowId}`);
  return status;
}

// NOTE: Share-locks every status of `workflowId` and the source statuses `fromIds`, in ONE statement
// and in id order, the order `replaceStatuses` takes them FOR UPDATE. A remap of several source
// statuses (a merge, a project changing workflow) takes them all here before its first ranking:
// locking them one ranking at a time takes them out of order across the loop, and a concurrent
// `PUT /statuses` holding one of them deadlocks with it. Locking a row this transaction already
// holds is free, so `statusInWorkflow` calling it again costs nothing.
export async function lockStatusesForRemap(
  tx: TransactionClient,
  workflowId: bigint,
  fromIds: readonly bigint[],
): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "task_statuses"
    WHERE "workflow_id" = ${workflowId} OR "id" = ANY(${[...fromIds]}::bigint[])
    ORDER BY "id" FOR SHARE
  `;
}

// NOTE: Where a task on status `fromId` goes when it lands in a project of `workflowId`: the same
// status when the workflow already has it, else the status with the same name (trimmed, ignoring
// case) AND category, else the first of the same category, else the workflow's default. The
// category wins over the name so a move never completes or reopens a task by accident: every
// workflow has a DONE status, so a done task stays done. A cancelled task in a workflow without a
// CANCELED status is the one case that changes meaning, and it goes to the default (open), since
// completing it would record a completion nobody made. The default counts only when no status
// shares the category, so the first of the category wins even when the default is later in it.
//
// Every status of the workflow (and the source) is share-locked BEFORE the ranking, in id order
// like `replaceStatuses`' FOR UPDATE: a ranking that waited on a lock would return the row's new
// category without ranking it again, so a status recategorized while the move waited (an unused
// DONE turned TODO) could hand a done task an open status. Locked first, the ranking reads the
// committed list.
export async function statusInWorkflow(
  tx: TransactionClient,
  fromId: bigint,
  workflowId: bigint,
): Promise<StatusRow> {
  await lockStatusesForRemap(tx, workflowId, [fromId]);
  const rows = await tx.$queryRaw<StatusRow[]>`
    SELECT s."id", s."name", s."category", s."color"
    FROM "task_statuses" s, "task_statuses" f
    WHERE f."id" = ${fromId} AND s."workflow_id" = ${workflowId}
    ORDER BY
      (s."id" = f."id") DESC,
      (lower(btrim(s."name")) = lower(btrim(f."name")) AND s."category" = f."category") DESC,
      (s."category" = f."category") DESC,
      (s."category" <> f."category" AND s."is_default") DESC,
      s."sort_order" ASC,
      s."id" ASC
    LIMIT 1
  `;
  const status = rows[0];
  if (!status) throw new Error(`no status in workflow ${workflowId}`);
  return status;
}

// NOTE: The write of a status `statusForProject` chose. `statusInWorkflow` keeps the category
// (DONE always maps to DONE), so a move never crosses into or out of DONE and `doneAt` stays as it
// was; the one crossing it allows, CANCELED to the default, leaves `doneAt` null on both sides.
function statusData(status: StatusRow | null): { statusId?: bigint } {
  return status ? { statusId: status.id } : {};
}

// NOTE: The status a task on `statusId` takes when it lands in `projectId`: null when the project
// uses the workflow the status already belongs to (the move keeps it), else `statusInWorkflow`'s
// answer. Every write that changes a task's project goes through here, or the commit-time check of
// the migration refuses it.
async function statusForProject(
  tx: TransactionClient,
  statusId: bigint,
  projectId: bigint,
): Promise<StatusRow | null> {
  const workflowId = await projectWorkflow(tx, projectId);
  if ((await statusWorkflow(tx, statusId)) === workflowId) return null;
  return statusInWorkflow(tx, statusId, workflowId);
}

async function requireActiveUsers(
  tx: TransactionClient,
  ids: readonly bigint[],
  orgId: bigint,
): Promise<void> {
  if (ids.length === 0) return;
  const found = await tx.user.count({
    where: { id: { in: [...ids] }, ...ACTIVE_USER_WHERE },
  });
  if (found !== ids.length) throw new TaskRuleError("unknown_assignee");
  if ((await memberCount(tx, orgId, ids)) !== ids.length) {
    throw new TaskRuleError("not_a_member");
  }
}

// NOTE: Share-locked, so a label deleted concurrently either goes first (and is missing here, a
// 422) or waits for this write to commit and then takes the task's new tag away with it: never an
// insert that points at a label that no longer exists.
async function requireLabels(
  tx: TransactionClient,
  ids: readonly bigint[],
  orgId: bigint,
): Promise<void> {
  if (ids.length === 0) return;
  const found = await tx.$queryRaw<Array<{ id: bigint }>>`
    SELECT "id" FROM "labels" WHERE "id" = ANY(${[...ids]}::bigint[]) AND "org_id" = ${orgId} FOR SHARE
  `;
  if (found.length !== ids.length) throw new TaskRuleError("unknown_label");
}

function normalizeTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new TaskRuleError("title_blank");
  return title;
}

// NOTE: Stored in its canonical spelling (`utc` is `UTC`), so comparing two of them is comparing
// bytes and a patch that repeats the zone in another case is not a change.
export function canonicalTimezone(raw: string): string {
  if (!isValidTimezone(raw)) throw new TaskRuleError("invalid_timezone");
  return new Intl.DateTimeFormat("en-US", { timeZone: raw }).resolvedOptions()
    .timeZone;
}

interface Derived {
  descriptionText: string | null;
  mentionUserIds: bigint[];
}

// NOTE: What the server derives from a description: the text search reads, and the people it
// mentions (`resolveMentions`, the same reading a comment gets).
export async function deriveFromDescription(
  tx: TransactionClient,
  description: string | null,
  orgId: bigint,
): Promise<Derived> {
  if (description === null)
    return { descriptionText: null, mentionUserIds: [] };
  return {
    descriptionText: markdownToText(description),
    mentionUserIds: (await resolveMentions(tx, description, orgId)).userIds,
  };
}

interface DateFields {
  startAt: Date | null;
  dueAt: Date | null;
  allDay: boolean;
}

// NOTE: One `allDay` flag describes BOTH dates, so they have to agree: a whole-day due date next to
// an exact start hour has no single reading and is refused rather than guessed. An omitted date
// keeps its value (re-anchored at noon of the same calendar day when the task changes zone and it
// is a whole day), `null` clears it, and with no date left `allDay` is false.
function resolveDates(params: {
  current: DateFields & { timezone: string };
  startAt?: string | null;
  dueAt?: string | null;
  timezone: string;
  callerTimezone: string;
}): DateFields {
  const { current, timezone } = params;
  const context = {
    callerTimezone: params.callerTimezone,
    taskTimezone: timezone,
    now: new Date(clock.now().epochMilliseconds),
  };
  const pick = (
    raw: string | null | undefined,
    existing: Date | null,
  ): { at: Date; allDay: boolean } | null => {
    if (raw === null) return null;
    if (raw === undefined) {
      if (existing === null) return null;
      if (current.allDay && timezone !== current.timezone) {
        return {
          at: allDayInstant(
            calendarDateIn(existing, current.timezone),
            timezone,
          ),
          allDay: true,
        };
      }
      return { at: existing, allDay: current.allDay };
    }
    const resolved = resolveDateInput(raw, context);
    if (!resolved) throw new TaskRuleError("invalid_date");
    return resolved;
  };
  const start = pick(params.startAt, current.startAt);
  const due = pick(params.dueAt, current.dueAt);
  if (start && due && start.allDay !== due.allDay) {
    throw new TaskRuleError("all_day_mismatch");
  }
  return {
    startAt: start?.at ?? null,
    dueAt: due?.at ?? null,
    allDay: (start ?? due)?.allDay ?? false,
  };
}

function sameInstant(a: Date | null, b: Date | null): boolean {
  return (a?.getTime() ?? null) === (b?.getTime() ?? null);
}

function sameIds(a: readonly bigint[], b: readonly bigint[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function idStrings(ids: readonly bigint[]): string[] {
  return ids.map(String);
}

function dedupe(ids: readonly bigint[] | undefined): bigint[] | undefined {
  return ids ? [...new Set(ids)] : undefined;
}

// NOTE: The one place a status change is interpreted. Entering a DONE status IS completing (doneAt
// and doneById are stamped); leaving DONE IS reopening (both cleared); anything else is a plain
// field change. Completing is idempotent by construction: a task that already has `doneAt` is not
// completed again, whoever asks.
interface StatusMove {
  kind: "completed" | "reopened" | "changed";
  data: { statusId: bigint; doneAt?: Date | null; doneById?: bigint | null };
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

function statusMove(
  row: { statusId: bigint; doneAt: Date | null; doneById: bigint | null },
  status: StatusRow,
  actorId: bigint,
  now: Date,
): StatusMove {
  if (status.category === "DONE" && row.doneAt === null) {
    return {
      kind: "completed",
      data: { statusId: status.id, doneAt: now, doneById: actorId },
      before: {
        statusId: row.statusId.toString(),
        doneAt: null,
        doneById: null,
      },
      after: {
        statusId: status.id.toString(),
        doneAt: now.toISOString(),
        doneById: actorId.toString(),
      },
    };
  }
  if (status.category !== "DONE" && row.doneAt !== null) {
    return {
      kind: "reopened",
      data: { statusId: status.id, doneAt: null, doneById: null },
      before: {
        statusId: row.statusId.toString(),
        doneAt: row.doneAt.toISOString(),
        doneById: idString(row.doneById),
      },
      after: { statusId: status.id.toString(), doneAt: null, doneById: null },
    };
  }
  return {
    kind: "changed",
    data: { statusId: status.id },
    before: { statusId: row.statusId.toString() },
    after: { statusId: status.id.toString() },
  };
}

function statusMoveActivity(
  taskId: bigint,
  move: StatusMove,
  actor: TaskActor,
  meta?: Record<string, unknown>,
): RecordActivityInput | null {
  if (move.kind === "changed") return null;
  return {
    orgId: actor.viewer.orgId,
    entityType: "TASK",
    entityId: taskId,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: move.kind === "completed" ? "task.completed" : "task.reopened",
    before: move.before,
    after: move.after,
    meta,
  };
}

async function recordStatusMove(
  tx: TransactionClient,
  taskId: bigint,
  move: StatusMove,
  actor: TaskActor,
  meta?: Record<string, unknown>,
): Promise<void> {
  const input = statusMoveActivity(taskId, move, actor, meta);
  if (input) await recordActivity(tx, input);
}

// NOTE: One batch insert, not `recordActivity` per assignee: a PATCH that assigns or unassigns
// many people at once would otherwise hold the first activity's row uncommitted for the whole
// loop, the same class of bug documented on `recordActivities` in the activity service.
//
// `atCreation` marks the assignments a task was born with: the notification dispatcher tells "an
// agent created this for you" (`agent_created`) from a later assignment by it.
async function recordAssignments(
  tx: TransactionClient,
  taskId: bigint,
  added: readonly bigint[],
  removed: readonly bigint[],
  actor: TaskActor,
  atCreation = false,
): Promise<void> {
  await recordActivities(tx, [
    ...added.map(
      (userId): RecordActivityInput => ({
        orgId: actor.viewer.orgId,
        entityType: "TASK",
        entityId: taskId,
        actorId: actor.viewer.userId,
        actorVia: actor.via,
        action: "task.assigned",
        meta: atCreation
          ? { userId: userId.toString(), atCreation: true }
          : { userId: userId.toString() },
      }),
    ),
    ...removed.map(
      (userId): RecordActivityInput => ({
        orgId: actor.viewer.orgId,
        entityType: "TASK",
        entityId: taskId,
        actorId: actor.viewer.userId,
        actorVia: actor.via,
        action: "task.unassigned",
        meta: { userId: userId.toString() },
      }),
    ),
  ]);
}

export type Emit = (change: TaskEvent) => void;

// NOTE: Inside someone else's transaction (the controller's idempotency ledger) the changes go to
// the caller, who publishes them after ITS commit. On its own, the service opens the transaction
// and publishes after it commits.
//
// Every task a write touched (every `emit`) also has its reminders re-planned before the commit,
// in the same transaction (`syncTaskReminders`, fazer-ai/projects#88): the one place every path that
// moves a date, rolls, closes, reopens or deletes a task goes through, so none of them can leave a
// reminder firing for an occurrence that is gone. It costs one query for a task without reminders.
// It runs before the write's own activities, which are held back until it is done (`activitiesLast`):
// it takes the task's status row FOR SHARE, which a status recategorization can hold for longer than
// the feed's two-second window, and an activity already inserted would wait uncommitted behind it
// (Codex r18 on #92).
export async function inTransaction<T>(
  client: TransactionClient | undefined,
  changes: TaskChange[] | undefined,
  run: (tx: TransactionClient, emit: Emit) => Promise<T>,
): Promise<T> {
  const touched = new Set<bigint>();
  const replan = (tx: TransactionClient) =>
    syncTaskReminders(
      tx,
      [...touched],
      new Date(clock.now().epochMilliseconds),
    );
  // NOTE: the re-plan may wait on a status row's lock, so the write's activities are held back and
  // inserted after it (`activitiesLast`, Codex r18 on #92): still the last statements of the write.
  const runThenReplan = async (tx: TransactionClient, events: TaskEvent[]) =>
    activitiesLast(tx, async () => {
      const result = await run(tx, (event) => {
        // NOTE: fazer-ai/projects#1360. A link moves no date and closes nothing, and the re-plan would
        // ask for the status of a linked task nobody locked, holding the subtask tree.
        if (event.action !== "links") touched.add(event.taskId);
        events.push(event);
      });
      await replan(tx);
      return result;
    });
  if (client) {
    const events: TaskEvent[] = [];
    const result = await runThenReplan(client, events);
    if (changes) changes.push(...(await withAudiences(client, events)));
    return result;
  }
  const [result, pending] = await prisma.$transaction(async (tx) => {
    const events: TaskEvent[] = [];
    const result = await runThenReplan(tx, events);
    return [result, await withAudiences(tx, events)] as const;
  });
  for (const change of pending) publishTaskChange(change);
  return result;
}

// NOTE: The row and its extras (`links`, comment count) are read in one REPEATABLE READ
// transaction, not the row followed by a separate, unguarded `detailOf`: access revoked between
// the two would otherwise leave `detailOf`'s own queries (`linksOfTasks`, `commentCounts`) free to
// answer from whatever was true a moment later, the same check-then-fetch gap `listTaskLinks` and
// `listComments` already close this way.
export async function getTask(
  viewer: ProjectViewer,
  id: bigint,
  options: { news?: boolean } = {},
): Promise<TaskDetail | null> {
  return getTaskWith(viewer, id, async () => ({}), options);
}

// NOTE: `getTask` plus whatever else the caller reads about the task, in the same REPEATABLE READ
// snapshot as the visibility check, so access revoked in between cannot leak what the check would
// have refused (`task_get`'s attachments, Codex r1 on #234).
export async function getTaskWith<T extends object>(
  viewer: ProjectViewer,
  id: bigint,
  extra: (tx: Prisma.TransactionClient, id: bigint) => Promise<T>,
  options: { news?: boolean } = {},
): Promise<(TaskDetail & T) | null> {
  return prisma.$transaction(
    async (tx) => {
      const row = await tx.task.findFirst({
        where: { AND: [{ id }, taskVisibleWhere(viewer)] },
        select: TASK_SELECT,
      });
      if (!row) return null;
      const detail = await detailOf(tx, viewer, row);
      // NOTE: only on a read the caller asked for with the read scope (GET /tasks/:id, task_get):
      // a write's response is rebuilt through `getTask` too, and a write-only key must not get
      // linked comment bodies back from it (Codex r1 on #1244).
      if (options.news) await attachLinkNews(tx, viewer, row, detail);
      return { ...detail, ...(await extra(tx, id)) };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

// NOTE: fazer-ai/projects#1238. Each linked task's news after this task last changed, left out of
// the lists (`detailsOf`), where it would cost a query per page for something read one task at a
// time. The reader's own writes are not news to it.
async function attachLinkNews(
  tx: Prisma.TransactionClient,
  viewer: ProjectViewer,
  row: TaskRow,
  detail: TaskDetail,
): Promise<void> {
  if (detail.links.length === 0) return;
  const numbers = [
    ...new Set(detail.links.map((link) => BigInt(link.task.id))),
  ];
  const partners = await tx.task.findMany({
    where: { orgId: viewer.orgId, number: { in: numbers } },
    select: { id: true, number: true },
  });
  const idOf = new Map(partners.map((task) => [task.number, task.id]));
  const since = new Map<bigint, NewsSince>();
  for (const id of idOf.values()) {
    since.set(id, { kind: "time", at: row.updatedAt });
  }
  const news = await newsOfTasks(tx, since, viewer.userId);
  for (const link of detail.links) {
    const id = idOf.get(BigInt(link.task.id));
    const found = id === undefined ? undefined : news.get(id);
    if (found) link.task.news = found;
  }
}

export const TASKS_DEFAULT_LIMIT = 50;
export const TASKS_MAX_LIMIT = 200;

// NOTE: The plain list of a project, in manual order. `null` when the project is not visible, which
// the route answers as a 404. Search and views are issue #8. The existence check, the page and its
// extras (`detailsOf`'s own `linksOfTasks`/`commentCounts`) all run in one REPEATABLE READ
// transaction: three round trips otherwise leave the same gap `getTask`, `listTaskLinks` and
// `listComments` already close, a PATCH that turns the project private (or drops the viewer from
// its members) between any two of them answering from whatever was true a moment before.
export async function listProjectTasks(
  viewer: ProjectViewer,
  projectId: bigint,
  options: { done?: boolean; limit: number; offset: number },
): Promise<{
  data: TaskDetail[];
  total: number;
  limit: number;
  offset: number;
} | null> {
  return prisma.$transaction(
    async (tx) => {
      const project = await tx.project.findFirst({
        where: { AND: [{ id: projectId }, visibleWhere(viewer)] },
        select: { id: true },
      });
      if (!project) return null;
      // NOTE: `taskVisibleWhere`, not a bare `deletedAt: null`: re-applying the same predicate
      // here means the data actually returned is authorized by this same transaction's snapshot,
      // not just by the existence check above.
      const where: Prisma.TaskWhereInput = {
        ...listedTaskWhere(viewer),
        projectId,
        ...(options.done === undefined
          ? {}
          : options.done
            ? closedTaskWhere()
            : openTaskWhere()),
      };
      const [total, rows] = await Promise.all([
        tx.task.count({ where }),
        tx.task.findMany({
          where,
          orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
          skip: options.offset,
          take: options.limit,
          select: TASK_SELECT,
        }),
      ]);
      return {
        data: await detailsOf(tx, viewer, rows),
        total,
        limit: options.limit,
        offset: options.offset,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

// NOTE: A page of tasks for a `where` the caller built (the search compiles one from a filter, with
// `taskVisibleWhere` inside it), serialized like every other task read: through `detailsOf`, so its
// `links` and comment count are the reader's own, not a bare `serializeTask` with no extras. The
// count and the page run in `db`, so a caller that needs them in one snapshot passes a transaction.
export async function findTaskPage(
  viewer: ProjectViewer,
  where: Prisma.TaskWhereInput,
  options: {
    orderBy: Prisma.TaskOrderByWithRelationInput[];
    skip: number;
    take: number;
  },
  db: Db = prisma,
): Promise<{ data: TaskDetail[]; total: number }> {
  const [total, rows] = await Promise.all([
    db.task.count({ where }),
    db.task.findMany({
      where,
      orderBy: options.orderBy,
      skip: options.skip,
      take: options.take,
      select: TASK_SELECT,
    }),
  ]);
  return { data: await detailsOf(db, viewer, rows), total };
}

export interface CreateTaskInput {
  title: string;
  projectId?: bigint | null;
  statusId?: bigint;
  description?: string | null;
  priority?: number | null;
  startAt?: string | null;
  dueAt?: string | null;
  timezone?: string;
  assigneeIds?: bigint[];
  labelIds?: bigint[];
}

// NOTE: fazer-ai/projects#1126. Whom the write assigned, or mentioned in the description, that cannot
// see the task.
export interface NamedWithoutAccess {
  withoutAccess: PersonWithoutAccess[];
}

export async function createTask(
  input: CreateTaskInput,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<TaskDetail & NamedWithoutAccess> {
  const title = normalizeTitle(input.title);
  const timezone = canonicalTimezone(input.timezone ?? actor.timezone);
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const place = await lockPlace(tx, viewer, {
      projectId: input.projectId ?? null,
      statusId: input.statusId,
    });
    let { projectId, status } = place;
    // NOTE: The Inbox's OWN `project.created`, if this call is what creates it, deferred until
    // every blocking operation below (the status and label locks) is done: see the NOTE on
    // `recordInboxCreated`.
    let newInboxOwnerId: bigint | null = null;
    const dates = resolveDates({
      current: {
        startAt: null,
        dueAt: null,
        allDay: false,
        timezone,
      },
      startAt: input.startAt,
      dueAt: input.dueAt,
      timezone,
      callerTimezone: actor.timezone,
    });
    const assigneeIds = (dedupe(input.assigneeIds) ?? []).sort(compareIds);
    const labelIds = (dedupe(input.labelIds) ?? []).sort(compareIds);
    await requireActiveUsers(tx, assigneeIds, viewer.orgId);
    await requireLabels(tx, labelIds, viewer.orgId);
    const description = input.description ?? null;
    const derived = await deriveFromDescription(tx, description, viewer.orgId);
    if (projectId === null) {
      const inbox = await ensureInbox(viewer.visibleAs, viewer.orgId, tx);
      if (inbox === null) throw new TaskRuleError("agent_needs_project");
      await lockDestination(tx, inbox.id);
      projectId = inbox.id;
      if (inbox.created) newInboxOwnerId = viewer.visibleAs;
      // NOTE: an Inbox someone else created meanwhile may already be in another workflow, and the
      // status has to be one of its own (Codex r9 on #730).
      const inboxWorkflowId = await projectWorkflow(tx, projectId);
      if (inboxWorkflowId !== place.workflowId)
        status = await statusIn(tx, input.statusId, inboxWorkflowId);
    }
    const priority = input.priority ?? 0;
    // NOTE: A task created straight into a DONE status is born completed.
    const done = status.category === "DONE";
    const now = new Date();

    const created = await tx.task.create({
      data: {
        orgId: viewer.orgId,
        projectId,
        statusId: status.id,
        title,
        description,
        descriptionText: derived.descriptionText,
        mentionUserIds: derived.mentionUserIds,
        priority,
        startAt: dates.startAt,
        dueAt: dates.dueAt,
        allDay: dates.allDay,
        timezone,
        doneAt: done ? now : null,
        doneById: done ? viewer.userId : null,
        sortOrder: await reserveSortOrders(tx, projectId, 1),
        createdById: viewer.userId,
        createdVia: actor.via,
        assignees: {
          // NOTE: an assignment and a label take the task's organization through the composite key.
          create: assigneeIds.map((userId) => ({
            userId,
            assignedById: viewer.userId,
          })),
        },
        labels: {
          create: labelIds.map((labelId) => ({ labelId })),
        },
      },
      select: { id: true },
    });
    const row = await readTask(tx, created.id);
    const detail = await detailOf(tx, viewer, row);
    const withoutAccess = await peopleWithoutAccess(tx, projectId, {
      assigned: assigneeIds,
      mentioned: derived.mentionUserIds,
    });
    // NOTE: Whoever created the task, whoever it is assigned to and whoever its description
    // mentions follow it from the start.
    const entity = { type: "TASK" as const, id: row.id };
    const subscribed = [
      ...(await addSubscriptions(
        tx,
        viewer.orgId,
        entity,
        [viewer.userId],
        "AUTHOR",
      )),
      ...(await addSubscriptions(
        tx,
        viewer.orgId,
        entity,
        assigneeIds,
        "ASSIGNEE",
      )),
      ...(await addSubscriptions(
        tx,
        viewer.orgId,
        entity,
        derived.mentionUserIds,
        "MENTIONED",
      )),
    ];

    // NOTE: The activities come last, right before the commit (see docs/api.md on why the window
    // of `/changes` depends on it). The Inbox's own `project.created`, if this call created it,
    // goes first among them: see the NOTE on `recordInboxCreated`.
    if (newInboxOwnerId !== null) {
      await recordInboxCreated(tx, projectId, newInboxOwnerId, viewer.orgId);
    }
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "TASK",
      entityId: row.id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "task.created",
      after: {
        title,
        projectId: projectId.toString(),
        statusId: detail.statusId,
        description,
        priority,
        startAt: detail.startAt,
        dueAt: detail.dueAt,
        allDay: detail.allDay,
        timezone,
        doneAt: detail.doneAt,
        assigneeIds: idStrings(assigneeIds),
        labelIds: idStrings(labelIds),
        mentionUserIds: detail.mentionUserIds,
      },
    });
    await recordAssignments(tx, row.id, assigneeIds, [], actor, true);
    await recordSubscriptionChanges(tx, entity, subscribed, {
      actorId: viewer.userId,
      via: actor.via,
      orgId: viewer.orgId,
    });
    emit({ taskId: row.id, projectId, action: "created" });
    return { ...detail, withoutAccess };
  });
}

export interface TaskPatch {
  title?: string;
  statusId?: bigint;
  description?: string | null;
  priority?: number | null;
  startAt?: string | null;
  dueAt?: string | null;
  timezone?: string;
  assigneeIds?: bigint[];
  addAssigneeIds?: bigint[];
  removeAssigneeIds?: bigint[];
  labelIds?: bigint[];
  addLabelIds?: bigint[];
  removeLabelIds?: bigint[];
  // NOTE: Round 39 review, renamed round 40 (`occurrenceDueAt` -> `occurrence`, team decision, see
  // decisions[]): same field, same semantics as `completeTask`'s own `occurrence`. Additive, and
  // only ever consulted when THIS patch also moves `statusId` into DONE on a recurring task
  // (`updateTask`'s own `rolling` branch below) -- an ordinary field PATCH ignores it entirely,
  // exactly like a caller that omits it. Always checked against the LOCKED row's own dates, never
  // against a date this SAME patch is also requesting (round 40 review, finding 2): a combined
  // date-edit-and-complete PATCH is completing the occurrence that was on the table before this
  // request touched it, not the one it is asking to move to.
  occurrence?: string | null;
  // NOTE: fazer-ai/projects#432. The `updatedAt` the caller saw; a task changed since is a
  // `TaskConflictError`, even for a patch that would change nothing.
  ifUpdatedAt?: string;
}

export async function updateTask(
  id: bigint,
  patch: TaskPatch,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<
  TaskDetail &
    NamedWithoutAccess & { completionId?: string; rolled?: Rolled | null }
> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const seen =
      patch.statusId === undefined ? null : await datesBeforeLock(tx, id);
    // NOTE: an exact instant with its offset and a real calendar date; `Date.parse` took bare dates,
    // no offset and 2026-02-30 (rolled to March 2), so a malformed value could match (Codex r1 on #435).
    const asOf =
      patch.ifUpdatedAt === undefined
        ? undefined
        : parseExactInstant(patch.ifUpdatedAt)?.epochMilliseconds;
    if (patch.ifUpdatedAt !== undefined && asOf === undefined)
      throw new TaskRuleError("invalid_date");
    const row = await lockVisibleTask(tx, viewer, id);
    // NOTE: the lock above does not hold the project still, so a project made private and renamed
    // in between could reach the caller in `current.project` (Codex r3 on #435). Visibility is
    // checked again AFTER the snapshot is read, in this same transaction: a change that committed
    // before the snapshot's reads is seen by the check and answered 404, and one after it left the
    // snapshot with what the caller could still see. No second transaction, which would wait on a
    // pool this one already holds (Codex r4).
    if (asOf !== undefined && asOf !== row.updatedAt.getTime()) {
      const current = await detailOf(tx, viewer, await readTask(tx, id));
      const still = await tx.task.findFirst({
        where: { AND: [{ id }, taskVisibleWhere(viewer)] },
        select: { id: true },
      });
      if (!still) throw new TaskNotFoundError("task");
      throw new TaskConflictError(current);
    }
    const now = new Date(clock.now().epochMilliseconds);

    // NOTE: Only what differs from the locked preimage is written and recorded. Omitted means
    // untouched, `null` clears (and `priority: null` is back to 0), and a value equal to the current
    // one is not a change.
    const data: Prisma.TaskUncheckedUpdateInput = {};
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const change = (field: string, from: unknown, to: unknown) => {
      before[field] = from;
      after[field] = to;
    };

    if (patch.title !== undefined) {
      const title = normalizeTitle(patch.title);
      if (title !== row.title) {
        data.title = title;
        change("title", row.title, title);
      }
    }
    let newlyMentioned: bigint[] = [];
    if (
      patch.description !== undefined &&
      patch.description !== row.description
    ) {
      const derived = await deriveFromDescription(
        tx,
        patch.description,
        viewer.orgId,
      );
      data.description = patch.description;
      data.descriptionText = derived.descriptionText;
      change("description", row.description, patch.description);
      const currentMentions = row.mentionUserIds ?? [];
      if (!sameIds(derived.mentionUserIds, currentMentions)) {
        newlyMentioned = derived.mentionUserIds.filter(
          (userId) => !currentMentions.includes(userId),
        );
        data.mentionUserIds = derived.mentionUserIds;
        change(
          "mentionUserIds",
          idStrings(currentMentions),
          idStrings(derived.mentionUserIds),
        );
      }
    }
    if (patch.priority !== undefined) {
      const priority = patch.priority ?? 0;
      if (priority !== row.priority) {
        data.priority = priority;
        change("priority", row.priority, priority);
      }
    }
    const timezone =
      patch.timezone === undefined
        ? row.timezone
        : canonicalTimezone(patch.timezone);
    if (timezone !== row.timezone) {
      data.timezone = timezone;
      change("timezone", row.timezone, timezone);
    }
    const dates = resolveDates({
      current: row,
      startAt: patch.startAt,
      dueAt: patch.dueAt,
      timezone,
      callerTimezone: actor.timezone,
    });
    // NOTE: Held separately from `data`/`before`/`after` until it is known whether this request is
    // rolling a recurring task: a PATCH that also completes writes its own requested date here, but
    // that date belongs to the occurrence the roll is ABOUT to evaluate, not one already written to
    // the row. Merging it in early let a duplicate outcome's already-applied date write survive
    // uncontested (a losing, racing PATCH could revert an already-rolled task back onto a stale
    // occurrence), so it is only merged into `data`/`before`/`after` once the outcome says it should
    // (see below).
    //
    // Split in two, because "the outcome says it should" is not the same answer for every key.
    // `dateMove`: the patch's OWN explicit `startAt`/`dueAt` (and any `allDay` flip they cause) is a
    // request to move the occurrence the roll is about to evaluate; once that roll is a `duplicate`,
    // the occurrence it was about is already gone, so the move is stale and dropped.
    // `dateReanchor`: an all-day date the patch left unspecified but `resolveDates` re-anchored to
    // noon in a NEWLY REQUESTED timezone is not a move at all, it is the same occurrence kept
    // wall-clock-invariant across the zone change, computed off `row` (this transaction's own locked,
    // pre-roll read). A `duplicate` outcome never touches the task's own `dueAt`/`startAt`, so `row`'s
    // values are still exactly what is on the table; the reanchor stays correct regardless of who won
    // the roll and is applied unconditionally.
    const explicitDate = {
      startAt: patch.startAt !== undefined,
      dueAt: patch.dueAt !== undefined,
    };
    const dateMove: Prisma.TaskUncheckedUpdateInput = {};
    const dateReanchor: Prisma.TaskUncheckedUpdateInput = {};
    const moveBefore: Record<string, unknown> = {};
    const moveAfter: Record<string, unknown> = {};
    const reanchorBefore: Record<string, unknown> = {};
    const reanchorAfter: Record<string, unknown> = {};
    for (const field of ["startAt", "dueAt"] as const) {
      if (!sameInstant(dates[field], row[field])) {
        const isMove = explicitDate[field];
        const value = dates[field];
        const before_ = row[field]
          ? formatInstant(row[field], row.timezone)
          : null;
        const after_ = value ? formatInstant(value, timezone) : null;
        if (isMove) {
          dateMove[field] = value;
          moveBefore[field] = before_;
          moveAfter[field] = after_;
        } else {
          dateReanchor[field] = value;
          reanchorBefore[field] = before_;
          reanchorAfter[field] = after_;
        }
      }
    }
    if (dates.allDay !== row.allDay) {
      // NOTE: `resolveDates`'s implicit (unspecified-date) branch always returns `current.allDay`
      // unchanged, so an `allDay` flip only ever comes from an explicit date; it belongs with the
      // move, never the reanchor.
      dateMove.allDay = dates.allDay;
      moveBefore.allDay = row.allDay;
      moveAfter.allDay = dates.allDay;
    }
    const dateData: Prisma.TaskUncheckedUpdateInput = {
      ...dateReanchor,
      ...dateMove,
    };
    const dateBefore: Record<string, unknown> = {
      ...reanchorBefore,
      ...moveBefore,
    };
    const dateAfter: Record<string, unknown> = {
      ...reanchorAfter,
      ...moveAfter,
    };

    let move: StatusMove | null = null;
    let rolling = false;
    if (patch.statusId !== undefined && patch.statusId !== row.statusId) {
      const status = await requireStatus(
        tx,
        patch.statusId,
        await projectWorkflow(tx, row.projectId),
      );
      move = statusMove(row, status, viewer.userId, now);
      // NOTE: A recurring task entering DONE rolls instead of closing, after the rest of the patch is
      // written, so a date moved in the same request is the date of the occurrence it completes.
      rolling = move.kind === "completed" && row.recurrence !== null;
      if (!rolling) Object.assign(data, move.data);
      if (move.kind === "changed") change("statusId", ...statusIds(move));
    }

    const assignees = resolveIdSet({
      current: row.assignees.map(({ user }) => user.id),
      replace: dedupe(patch.assigneeIds),
      add: dedupe(patch.addAssigneeIds),
      remove: dedupe(patch.removeAssigneeIds),
      set: "assignees",
    });
    await requireActiveUsers(tx, assignees.added, viewer.orgId);
    const currentLabels = row.labels.map(({ label }) => label.id);
    const labels = resolveIdSet({
      current: currentLabels,
      replace: dedupe(patch.labelIds),
      add: dedupe(patch.addLabelIds),
      remove: dedupe(patch.removeLabelIds),
      set: "labels",
    });
    await requireLabels(tx, labels.added, viewer.orgId);
    const assigneesChanged =
      assignees.added.length > 0 || assignees.removed.length > 0;
    const labelsChanged = labels.added.length > 0 || labels.removed.length > 0;
    if (assigneesChanged) {
      change(
        "assigneeIds",
        idStrings(row.assignees.map(({ user }) => user.id).sort(compareIds)),
        idStrings(assignees.next),
      );
    }
    if (labelsChanged) {
      change(
        "labelIds",
        idStrings([...currentLabels].sort(compareIds)),
        idStrings(labels.next),
      );
    }

    const nothingElse =
      Object.keys(data).length === 0 &&
      Object.keys(dateData).length === 0 &&
      !assigneesChanged &&
      !labelsChanged;
    if (nothingElse && !rolling)
      return { ...(await detailOf(tx, viewer, row)), withoutAccess: [] };
    // NOTE: Not rolling: nothing downstream can supersede this request's own date, so it applies now,
    // same as any other field. Rolling: deferred to the outcome branches below.
    if (!rolling && Object.keys(dateData).length > 0) {
      Object.assign(data, dateData);
      Object.assign(before, dateBefore);
      Object.assign(after, dateAfter);
    }
    // NOTE: Prisma's `@updatedAt` only fires when `update()` changes at least one other field: an
    // update called with a genuinely empty `data` is a no-op for that column (measured). An
    // assignment- or label-only PATCH leaves `data` empty (nothing on the task's own row changed),
    // but the task itself did, since its join tables did, so `updatedAt` is set explicitly for
    // exactly that case; skipping the update here left it reporting the task's last SCALAR change.
    // Skipped only while `rolling` AND nothing else in the request is already guaranteed to change
    // (no assignee/label edit survives every roll outcome the same way a date write does not): such a
    // request might still turn out to be a genuine duplicate no-op (see the outcome branches below),
    // and forcing the bump here, before the roll even runs, would silently touch the row for one that
    // changes nothing. A roll that actually succeeds bumps it anyway, since `completeOccurrence`'s own
    // write always carries `dueAt`/`startAt`/`allDay`; an assignee/label edit that survives a
    // `duplicate` outcome (the roll itself is the only part that didn't happen) still needs this,
    // since it did not go through `completeOccurrence`'s own write at all (measured: `updatedAt`
    // stayed at its pre-request value despite the join tables changing and activity being recorded).
    const dataAloneCouldStillBeNothing =
      rolling && !assigneesChanged && !labelsChanged;
    if (Object.keys(data).length === 0 && !dataAloneCouldStillBeNothing) {
      data.updatedAt = new Date();
    }
    await tx.task.update({ where: { id }, data });
    if (assignees.removed.length > 0) {
      await tx.taskAssignee.deleteMany({
        where: { taskId: id, userId: { in: assignees.removed } },
      });
    }
    if (assignees.added.length > 0) {
      await tx.taskAssignee.createMany({
        data: assignees.added.map((userId) => ({
          orgId: viewer.orgId,
          taskId: id,
          userId,
          assignedById: viewer.userId,
        })),
      });
    }
    if (labels.removed.length > 0) {
      await tx.taskLabel.deleteMany({
        where: { taskId: id, labelId: { in: labels.removed } },
      });
    }
    if (labels.added.length > 0) {
      await tx.taskLabel.createMany({
        data: labels.added.map((labelId) => ({
          taskId: id,
          labelId,
          orgId: viewer.orgId,
        })),
      });
    }
    const outcome =
      rolling && move
        ? await rollIfRecurring(
            tx,
            { ...row, ...dates, timezone },
            seen,
            actor,
            now,
            undefined,
            // NOTE: `row`'s own shape, only when this PATCH's own date/allDay edit is what made the
            // occurrence being completed differ from what was on the table (see `editedFrom` at the
            // fix site in recurrence.roll.ts); a plain field-only PATCH (`dates` unchanged from
            // `row`) passes nothing, keeping `task.rolled`'s before/after exactly as before.
            Object.keys(dateData).length > 0
              ? { dueAt: row.dueAt, startAt: row.startAt, allDay: row.allDay }
              : undefined,
            parseOccurrence(patch.occurrence),
            // NOTE: round 40 review, finding 2: ALWAYS the locked row's own dates, never
            // `{ ...row, ...dates }` -- a combined date-edit-and-complete PATCH's `expectedOccurrence`
            // (this same request's OWN pre-edit belief) must compare against what was on the table
            // before this request touched it, not against the new date it is also asking for.
            row,
          )
        : null;
    if (outcome?.kind === "duplicate") {
      // NOTE: `nothingElse` (computed before the roll ran) still counts this request's own
      // `dateData`, which a duplicate outcome discards below (see the NOTE two lines down: the
      // occurrence it asked to complete already rolled under a different request, so the date THIS
      // one wanted to move is stale). Recomputed here without it, or a duplicate completing PATCH
      // that ALSO moved a date reached `emit` and published `tasks.changed` (`action: "updated"`)
      // despite writing nothing and recording no activity for it (measured). A timezone change is
      // its own case, handled by the reanchor just below, so it is excluded here rather than
      // short-circuited past.
      const nothingSurvivesTheDuplicate =
        Object.keys(data).length === 0 &&
        !assigneesChanged &&
        !labelsChanged &&
        timezone === row.timezone;
      if (nothingSurvivesTheDuplicate) {
        return {
          ...(await detailOf(tx, viewer, row)),
          withoutAccess: [],
          completionId: outcomeCompletionId(outcome),
        };
      }
    }
    // NOTE: `outcome.kind === "duplicate"` deliberately does NOT apply `dateMove` here: the
    // occurrence it asked to complete is already gone, so its own requested date is stale and must be
    // dropped, not written on top of whatever the winning request already rolled the task to. A
    // timezone change on this same PATCH still needs to re-anchor whatever is ACTUALLY on the table
    // now (`row`, this transaction's own locked read, already the winner's rolled value), regardless
    // of whether the field this patch moved was itself explicit or left to `resolveDates`'s own
    // implicit branch: `dateReanchor` above only ever covers the fields this patch left unspecified,
    // so a field it explicitly (and now staled-out) moved never got a reanchor computed for it at
    // all, leaving the winning date under the OLD timezone's offset instead of re-placed at noon in
    // the new one (measured: a winner rolled to 12:00 UTC, a losing PATCH moving `dueAt` while also
    // switching to `America/Sao_Paulo`, left 09:00 in the new zone instead of noon). Recomputed here
    // from scratch, ignoring the patch's own date input entirely, since none of it survives anyway.
    if (outcome?.kind === "duplicate" && timezone !== row.timezone) {
      const reanchored = resolveDates({
        current: row,
        timezone,
        callerTimezone: actor.timezone,
      });
      const duplicateReanchor: Prisma.TaskUncheckedUpdateInput = {};
      for (const field of ["startAt", "dueAt"] as const) {
        if (!sameInstant(reanchored[field], row[field])) {
          duplicateReanchor[field] = reanchored[field];
          before[field] = row[field]
            ? formatInstant(row[field], row.timezone)
            : null;
          after[field] = reanchored[field]
            ? formatInstant(reanchored[field], timezone)
            : null;
        }
      }
      if (Object.keys(duplicateReanchor).length > 0) {
        await tx.task.update({ where: { id }, data: duplicateReanchor });
      }
    }
    if (outcome?.kind === "final" && move) {
      await tx.task.update({
        where: { id },
        data: { ...move.data, ...dateData },
      });
      Object.assign(before, dateBefore);
      Object.assign(after, dateAfter);
    }
    if (move?.kind === "reopened") await forgetFinalCompletion(tx, row);
    // NOTE: fazer-ai/projects#259. A status that completes or closes the task ends its review request.
    if (move) {
      await settleReviews(
        tx,
        [id],
        reviewActor(actor),
        new Map([[id, outcome]]),
      );
    }
    const updated = await detailOf(tx, viewer, await readTask(tx, id));
    const withoutAccess = await peopleWithoutAccess(tx, row.projectId, {
      assigned: assignees.added,
      mentioned: newlyMentioned,
    });
    // NOTE: Only what this patch ADDED subscribes: a person assigned or mentioned before, who has
    // since unsubscribed, is not put back by an edit that merely keeps them.
    const entity = { type: "TASK" as const, id };
    const subscribed: SubscriptionChange[] = [
      ...(await addSubscriptions(
        tx,
        viewer.orgId,
        entity,
        assignees.added,
        "ASSIGNEE",
      )),
      ...(await addSubscriptions(
        tx,
        viewer.orgId,
        entity,
        newlyMentioned,
        "MENTIONED",
      )),
    ];

    if (Object.keys(after).length > 0) {
      await recordActivity(tx, {
        orgId: viewer.orgId,
        entityType: "TASK",
        entityId: id,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "task.updated",
        before,
        after,
      });
    }
    // NOTE: A rolled task records `task.rolled`; one whose roll was a duplicate records no status
    // move, since its status never moved.
    const statusKind = rolling
      ? outcome?.kind === "final"
        ? "completed"
        : null
      : move && move.kind !== "changed"
        ? move.kind
        : null;
    if (outcome?.kind === "rolled") await recordActivity(tx, outcome.activity);
    else if (move && statusKind) await recordStatusMove(tx, id, move, actor);
    await recordAssignments(tx, id, assignees.added, assignees.removed, actor);
    await recordSubscriptionChanges(tx, entity, subscribed, {
      actorId: viewer.userId,
      via: actor.via,
      orgId: viewer.orgId,
    });
    emit({
      taskId: id,
      projectId: row.projectId,
      action: outcome?.kind === "rolled" ? "rolled" : (statusKind ?? "updated"),
    });
    // NOTE: fazer-ai/projects#272. A `statusId` PATCH that rolled a recurring task says so as
    // `/complete` does (`rolled`), so the client follows it with the same toast and Undo.
    return {
      ...updated,
      withoutAccess,
      completionId: outcomeCompletionId(outcome),
      ...(outcome?.kind === "rolled" ? { rolled: outcome.rolled } : {}),
    };
  });
}

// NOTE: fazer-ai/projects#454. One box of the description flipped, read on the description as it is
// under the lock (not on a copy the client holds), so two people ticking different boxes both land
// and an edit in between is never overwritten: an item that is not there as the caller saw it is a
// 409 with the task as it is now. The write itself is an ordinary description edit, `task.updated`
// with the description before and after, notifications and mentions included (an edit acts only on
// the mentions it adds, and a box adds none).
export async function toggleTaskChecklistItem(
  id: bigint,
  toggle: ChecklistToggle,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<TaskDetail> {
  const { viewer } = actor;
  const row = await lockVisibleTask(tx, viewer, id);
  const description = toggleChecklistItem(row.description ?? "", toggle);
  if (description === null) {
    const current = await detailOf(tx, viewer, await readTask(tx, id));
    const still = await tx.task.findFirst({
      where: { AND: [{ id }, taskVisibleWhere(viewer)] },
      select: { id: true },
    });
    if (!still) throw new TaskNotFoundError("task");
    throw new TaskChecklistConflictError(current);
  }
  const {
    completionId: _completion,
    rolled: _rolled,
    withoutAccess: _withoutAccess,
    ...task
  } = await updateTask(id, { description }, actor, tx, changes);
  return task;
}

// NOTE: Round 36 review, finding 3 (and its sweep): the ONE place that reads a completion id off an
// `OccurrenceOutcome`, shared by every route that can enter DONE through `rollIfRecurring`
// (`completeTask`, `updateTask`'s `statusId` PATCH, `reorderTasks`'s `statusId` reorder) -- so all
// three answer with the SAME shape and `reopenTask`'s `undoCompletionId` check protects an Undo
// toast regardless of which route produced it. `"rolled"` always carries one; `"final"` carries one
// unless the occurrence had neither a due nor a start date to log against (`recurrence.roll.ts`);
// `"duplicate"` carries one when an earlier completion (a race, or a sequential retry `rollIfRecurring`
// caught by `occurrenceDueAt`, round 39 review) produced or found one, `undefined` when the mismatch
// itself is what answered (no completion was ever recorded, see `lastCompletionId`); `null` (no
// recurrence, or the task was already done) has none.
function outcomeCompletionId(
  outcome: OccurrenceOutcome | null,
): string | undefined {
  return outcome?.completionId?.toString();
}

function statusIds(move: StatusMove): [unknown, unknown] {
  return [move.before.statusId, move.after.statusId];
}

// NOTE: THE one path by which a task entering DONE is rolled, whichever route got it there. `null`
// for a task with no recurrence or one that is already done, which then completes like any task.
async function rollIfRecurring(
  tx: TransactionClient,
  task: {
    id: bigint;
    statusId: bigint;
    status: { category: StatusCategory };
    doneAt: Date | null;
    dueAt: Date | null;
    startAt: Date | null;
    allDay: boolean;
    timezone: string;
    recurrence: TaskRow["recurrence"];
  },
  seen: {
    dueAt: Date | null;
    startAt: Date | null;
    rollSeq: number | null;
    recurrenceId: bigint | null;
  } | null,
  actor: TaskActor,
  now: Date,
  note?: string,
  editedFrom?: { dueAt: Date | null; startAt: Date | null; allDay: boolean },
  // NOTE: Round 39 review, team decision, refined round 40 (see decisions[]): the occurrence the
  // CALLER was displaying -- `undefined` (the default, every caller before round 39) skips the check
  // entirely, same as omitting the field on the wire. Given, a value that no longer matches the
  // occurrence this task ACTUALLY has means the row already moved past the one the caller believes
  // it is completing (an earlier, sequential attempt's response was lost, then retried, exactly the
  // shape r39's own P1 finding reproduced: `TaskRow` re-enables its checkbox on a failed complete
  // before a reread lands, a second click sends a fresh key against the ALREADY-ADVANCED row, and
  // the pre-lock duplicate check below -- keyed on `rollSeq`/`occurrenceDueAt` as THIS request's own
  // pre-lock read saw them, which by definition already reflects the first attempt's own roll for a
  // truly sequential retry -- has nothing stale left to catch it against). Refusing to roll again
  // and answering with the CURRENT state instead (the same `"duplicate"` shape `completeOccurrence`
  // already answers a genuine race with) fixes it without needing the pre-lock check itself to know
  // anything about retries: this is a second, independent guard, evaluated BEFORE the lock is even
  // taken.
  expectedOccurrence?: Date | null,
  // NOTE: Round 40 review, finding 2 (team decision, see decisions[]): the occurrence check above
  // must run against the PREIMAGE -- the row's own dueAt/startAt as locked, before THIS request's
  // own date edit is applied -- never against `task`, which for `updateTask`'s combined
  // date-edit-and-complete PATCH already carries the NEW, requested dates. Comparing against `task`
  // there made a genuinely matching `expectedOccurrence` compare against the date this SAME request
  // is asking to move to, not the one on the table, so a legitimate combined edit-and-complete
  // silently read as a mismatch and discarded both the edit and the completion. Defaults to `task`
  // itself: `completeTask`/`reorderTasks` never edit dates in the same request, so their own `task`
  // already IS the untouched preimage.
  preimage: { dueAt: Date | null; startAt: Date | null } = task,
): Promise<OccurrenceOutcome | null> {
  if (!task.recurrence || task.doneAt !== null) return null;
  if (
    expectedOccurrence !== undefined &&
    (expectedOccurrence?.getTime() ?? null) !==
      (occurrenceIdentity(preimage)?.getTime() ?? null)
  ) {
    return {
      kind: "duplicate",
      completionId: await completionForOccurrence(
        tx,
        task.id,
        expectedOccurrence,
      ),
    };
  }
  const outcome = await completeOccurrence(
    tx,
    { ...task, recurrence: task.recurrence },
    {
      seen,
      actor: {
        userId: actor.viewer.userId,
        via: actor.via,
        orgId: actor.viewer.orgId,
      },
      now,
      note,
      editedFrom,
    },
  );
  if (outcome.kind !== "rolled" || !CLOSING.includes(task.status.category)) {
    return outcome;
  }
  // NOTE: A rolled task is open (`isOpenTask`), so one rolled out of CANCELED goes back to the
  // default status, where `reopen` takes a cancelled task, instead of staying closed on its next date.
  const status = await defaultStatus(
    tx,
    await statusWorkflow(tx, task.statusId),
  );
  await tx.task.update({
    where: { id: task.id },
    data: { statusId: status.id },
  });
  const { activity } = outcome;
  return {
    ...outcome,
    activity: {
      ...activity,
      before: {
        ...(activity.before as object),
        statusId: task.statusId.toString(),
      },
      after: { ...(activity.after as object), statusId: status.id.toString() },
    },
  };
}

export async function completeTask(
  id: bigint,
  // NOTE: `occurrence`, round 39 review, renamed round 40 (team decision, see decisions[]): additive
  // -- omitted, nothing changes from before round 39. The occurrence identity the CALLER was
  // displaying for this task (its dueAt, or its startAt when it has no due date -- `occurrenceIdentity`,
  // recurrence.roll.ts), an exact ISO instant this API itself produced (`parseOccurrence` below),
  // never a relative word -- a value that no longer matches the task's ACTUAL occurrence under the
  // lock means this attempt is stale (the row already rolled past it, most likely this exact
  // caller's own sequential retry of a lost response), so `rollIfRecurring` refuses to roll again and
  // answers with the task's current state instead.
  input: { note?: string; occurrence?: string | null },
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<{
  task: TaskDetail;
  rolled: Rolled | null;
  // NOTE: Round 35 review, finding 2. The id of the completion this call recorded or found (a
  // recurring task, open OR closed for good -- `rollIfRecurring`'s "rolled"/"duplicate"/"final" all
  // carry one when they created or matched a row); absent for a non-recurring completion, or one
  // that had nothing left to roll from, where there is nothing a later `reopen` needs to check
  // against. The client threads it straight into that toast's own Undo, so the SERVER decides
  // whether an undo click still matches the completion it came from (`reopenTask`'s
  // `undoCompletionId`), never a client-side map.
  completionId?: string;
}> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const seen = await datesBeforeLock(tx, id);
    const row = await lockVisibleTask(tx, viewer, id);
    // NOTE: Idempotent: a second completion, whoever sends it, finds `doneAt` under the lock and
    // changes nothing, records nothing. Still reads a completion id (round 36 review, finding 3), so
    // THIS caller's own Undo toast is bound to it too, exactly like the caller that actually closed
    // the task -- a read, not a roll, so it costs nothing to answer it here even for a non-recurring
    // task (where it is simply `undefined`).
    //
    // Round 41 review, finding 1: when `input.occurrence` is given, honor THAT occurrence instead of
    // always answering the task's own final one. A finite series closed by someone else (occurrence
    // B) while this caller still displayed an earlier occurrence (A) used to answer B's
    // `completionId` regardless -- this caller's own Undo toast could then reopen and delete B's
    // completion despite never having asked about it. `completionForOccurrence` only ever answers
    // the completion for the EXACT occurrence asked about (or `undefined`, offering no undo, when
    // nothing was recorded for it), so a mismatch here answers the same as a genuine race already
    // does elsewhere in this file. Omitted, this keeps answering the task's own final completion,
    // exactly as before this finding.
    if (row.doneAt !== null) {
      const requestedOccurrence = parseOccurrence(input.occurrence);
      const completionId =
        requestedOccurrence !== undefined
          ? await completionForOccurrence(tx, row.id, requestedOccurrence)
          : await finalCompletionId(tx, row);
      return {
        task: await detailOf(tx, viewer, row),
        rolled: null,
        completionId: completionId?.toString(),
      };
    }
    const now = new Date(clock.now().epochMilliseconds);
    // NOTE: A recurring task is not closed: the occurrence is logged and the task rolls to its next
    // date, open and in the status it had. Only a series with no next date completes for good.
    const outcome = await rollIfRecurring(
      tx,
      row,
      seen,
      actor,
      now,
      input.note,
      undefined,
      parseOccurrence(input.occurrence),
    );
    if (outcome?.kind === "duplicate") {
      return {
        task: await detailOf(tx, viewer, row),
        rolled: null,
        completionId: outcome.completionId?.toString(),
      };
    }
    if (outcome?.kind === "rolled") {
      // NOTE: fazer-ai/projects#259. The review request belonged to the occurrence that just rolled.
      await settleReviews(
        tx,
        [id],
        reviewActor(actor),
        new Map([[id, outcome]]),
        now,
      );
      const task = await detailOf(tx, viewer, await readTask(tx, id));
      await recordActivity(tx, outcome.activity);
      emit({ taskId: id, projectId: row.projectId, action: "rolled" });
      return {
        task,
        rolled: outcome.rolled,
        completionId: outcome.completionId.toString(),
      };
    }
    const move = statusMove(
      row,
      await firstDoneStatus(tx, await projectWorkflow(tx, row.projectId)),
      viewer.userId,
      now,
    );
    await tx.task.update({ where: { id }, data: move.data });
    await settleReviews(
      tx,
      [id],
      reviewActor(actor),
      new Map([[id, outcome]]),
      now,
    );
    const task = await detailOf(tx, viewer, await readTask(tx, id));
    await recordStatusMove(
      tx,
      id,
      move,
      actor,
      input.note ? { note: input.note } : undefined,
    );
    emit({ taskId: id, projectId: row.projectId, action: "completed" });
    // NOTE: Round 36 review, finding 3. `outcome` is `"final"` for a series with no next date
    // (`rollIfRecurring` already produced its own `completionId` for it, see `recurrence.roll.ts`)
    // and `null`/`undefined` for a plain non-recurring task, which has no completion row to bind an
    // Undo toast to. Forwarding it here is what lets `reopenTask`'s closed-task branch (above) refuse
    // a stale toast the same way the open-task branch already does.
    return {
      task,
      rolled: null,
      completionId:
        outcome?.kind === "final"
          ? outcome.completionId?.toString()
          : undefined,
    };
  });
}

export async function reopenTask(
  id: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
  // NOTE: Round 35 review, finding 2. The completion id the CALLER's own toast came from (the
  // `completionId` `completeTask` handed back for it), passed straight from `undoCompletionId` in
  // the request body. Additive: omitted, this is today's "undo whatever roll is last"; given, the
  // server refuses (the `reopen_not_undoable` rule: a 422 with its message in `{ error }`, nothing
  // changed) unless that completion is STILL the last one -- so a stale toast from an earlier
  // completion, superseded by a later one (this caller's own retry, or a different caller), is
  // refused instead of undoing the WRONG roll. No client-side state decides this: the toast just
  // carries the id its own response gave it.
  undoCompletionId?: bigint,
): Promise<TaskDetail> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    const row = await lockVisibleTask(tx, viewer, id);
    if (isOpenTask(row)) {
      if (!row.recurrence) return detailOf(tx, viewer, row);
      // NOTE: An open recurring task was rolled, not closed: reopening it undoes the last roll, and
      // is a 422 when there is no roll it can still undo (or, with `undoCompletionId`, when the last
      // roll is no longer the one THIS caller means to undo).
      const undone = await undoLastRoll(
        tx,
        { ...row, recurrence: row.recurrence },
        { userId: viewer.userId, via: actor.via, orgId: viewer.orgId },
        undoCompletionId,
      );
      if (!undone) throw new TaskRuleError("reopen_not_undoable");
      // NOTE: fazer-ai/projects#260. The task is back on the occurrence before; a request made on
      // the one this undid belonged to that one, and ends here.
      await settleReviews(tx, [id], reviewActor(actor));
      const task = await detailOf(tx, viewer, await readTask(tx, id));
      await recordActivity(tx, undone.activity);
      emit({ taskId: id, projectId: row.projectId, action: "reopened" });
      return task;
    }
    // NOTE: Round 36 review, finding 2. Checked BEFORE any mutation, the same as the open-task
    // branch's `undoLastRoll` above: a stale toast bound to an earlier final completion (superseded
    // by a later completer, or this caller's own retry) is refused, nothing changed, instead of
    // reopening whatever occurrence happens to be closed now.
    const forgettable = await forgetFinalCompletion(tx, row, undoCompletionId);
    if (!forgettable) throw new TaskRuleError("reopen_not_undoable");
    const move = statusMove(
      row,
      await defaultStatus(tx, await projectWorkflow(tx, row.projectId)),
      viewer.userId,
      new Date(),
    );
    await tx.task.update({ where: { id }, data: move.data });
    const task = await detailOf(tx, viewer, await readTask(tx, id));
    // NOTE: A cancelled task has no `doneAt` to clear, so bringing it back is a status change like
    // any other: `task.completed` and `task.reopened` track `doneAt` and nothing else.
    if (move.kind === "changed") {
      await recordActivity(tx, {
        orgId: viewer.orgId,
        entityType: "TASK",
        entityId: id,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "task.updated",
        before: move.before,
        after: move.after,
      });
    } else {
      await recordStatusMove(tx, id, move, actor);
    }
    emit({
      taskId: id,
      projectId: row.projectId,
      action: move.kind === "changed" ? "updated" : "reopened",
    });
    return task;
  });
}

export async function moveTask(
  id: bigint,
  projectId: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<TaskDetail> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    // NOTE: The target is share-locked BEFORE the task, the same order a merge takes (projects,
    // then their tasks), so a move and a merge wait for each other instead of deadlocking.
    await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${projectId} FOR SHARE`;
    const row = await lockVisibleTask(tx, viewer, id);
    const target = await requireTaskProject(tx, viewer, projectId);
    if (target === row.projectId) return detailOf(tx, viewer, row);
    const status = await statusForProject(tx, row.statusId, target);
    if (status === null) await lockTaskStatuses(tx, [id]);
    const sortOrder = await reserveSortOrders(tx, target, 1);
    await tx.task.update({
      where: { id },
      data: { projectId: target, sortOrder, ...statusData(status) },
    });
    // NOTE: fazer-ai/projects#259. An approver who cannot see the task where it went loses the request.
    await settleReviews(tx, [id], reviewActor(actor));
    const task = await detailOf(tx, viewer, await readTask(tx, id));
    const audienceMeta = await taskMoveAudience(tx, row.projectId);
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "TASK",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "task.moved",
      before: {
        projectId: row.projectId.toString(),
        sortOrder: row.sortOrder,
        ...(status && { statusId: row.statusId.toString() }),
      },
      after: {
        projectId: target.toString(),
        sortOrder,
        ...(status && { statusId: status.id.toString() }),
      },
      meta: audienceMeta,
    });
    emit({
      taskId: id,
      projectId: target,
      action: "moved",
      fromProjectId: row.projectId,
    });
    return task;
  });
}

// NOTE: `ids` (tasks of ONE project) take the order given, as a block where the first of them sits
// today, and with `statusId` they all move to that status, which completes or reopens them the way
// a PATCH would. The whole project's tasks are locked, in id order, because running out of room
// between two neighbours reindexes all of them.
export async function reorderTasks(
  ids: bigint[],
  statusId: bigint | undefined,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
  // NOTE: Round 40 review, team decision (see decisions[]): the occurrence identity each listed task
  // was displaying, keyed by its own id -- additive, and only ever consulted for a task this reorder
  // is ALSO dropping into DONE (the same `rolling` branch below `completeTask`/`updateTask`'s own
  // guard protects). One id at a time, unlike `statusId` itself (shared by the whole block), because
  // each task's own displayed occurrence is its own fact, not something a single reorder call could
  // share across every listed task.
  occurrences?: Map<bigint, string | null>,
): Promise<(TaskDetail & { completionId?: string })[]> {
  const { viewer } = actor;
  if (new Set(ids).size !== ids.length) {
    throw new TaskRuleError("reorder_duplicate");
  }
  return inTransaction(client, changes, async (tx, emit) => {
    // NOTE: The dates and roll sequence come from `datesAndRollSeqFor` (one raw statement), not this
    // query's own `select`, for the same reason as `datesBeforeLock`'s own NOTE: Prisma's default
    // relation strategy would read them as a SEPARATE statement, and this listing runs both before
    // AND after the locks below, so a completion racing the PRE-lock read could otherwise straddle
    // the two and hand `seenById` a date/seq pair that never actually coexisted. Visibility and
    // `projectId` carry no such requirement (neither feeds the roll's duplicate check), so they stay
    // on the ordinary, visibility-filtered query.
    const listed = async () => {
      const rows = await tx.task.findMany({
        where: { AND: [{ id: { in: ids } }, taskVisibleWhere(viewer)] },
        select: { id: true, projectId: true, mergedIntoId: true },
      });
      const dates = await datesAndRollSeqFor(
        tx,
        rows.map((row) => row.id),
      );
      return rows.map((row) => {
        const found = dates.get(row.id);
        return {
          id: row.id,
          projectId: row.projectId,
          mergedIntoId: row.mergedIntoId,
          dueAt: found?.dueAt ?? null,
          startAt: found?.startAt ?? null,
          recurrence:
            found?.recurrenceId !== null && found?.recurrenceId !== undefined
              ? { id: found.recurrenceId, rollSeq: found.rollSeq as number }
              : null,
        };
      });
    };
    // NOTE: Also the dates (and roll sequence) each task had before the locks, for a recurring
    // task's roll (see `datesBeforeLock`).
    const seen = await listed();
    if (seen.length !== ids.length) throw new TaskNotFoundError("task");
    // NOTE: The project is the first task's. That every listed task shares it is checked once,
    // under the locks, where it can no longer change.
    const { projectId } = seen[0] as { projectId: bigint };

    // NOTE: fazer-ai/projects#1360. The statuses before the order lock, as every write takes them (the
    // NOTE on `lockTaskOrder`), all of the workflow in id order: the target's, the one a recurring
    // task's roll picks, and those the tasks' reminders are planned by. The project share-locked
    // first, so its workflow cannot change. The target is checked below, once the tasks are.
    await lockDestination(tx, projectId);
    const workflowId = await projectWorkflow(tx, projectId);
    await lockStatusesForRemap(tx, workflowId, []);
    // NOTE: Same lock `reserveSortOrders` takes: without it, a concurrent create/move/merge append
    // can read the order this reorder is about to change and land its new task's row between two
    // this reorder just moved (see the NOTE on `lockTaskOrder`).
    await lockTaskOrder(tx, projectId);
    await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "project_id" = ${projectId} AND "deleted_at" IS NULL ORDER BY "id" FOR UPDATE`;
    // NOTE: Read again under the locks: a task may have moved or been deleted while this waited.
    const locked = await listed();
    if (locked.length !== ids.length) throw new TaskNotFoundError("task");
    // NOTE: fazer-ai/projects#1241. A merged task is a redirect, closed to writes here as everywhere.
    if (locked.some((task) => task.mergedIntoId)) {
      throw new TaskMergeError("merged");
    }
    if (locked.some((task) => task.projectId !== projectId)) {
      throw new TaskRuleError("reorder_projects");
    }
    const all = await tx.task.findMany({
      where: { projectId, deletedAt: null },
      select: { id: true, sortOrder: true },
    });
    const plan = planReorder(all, ids);
    const writes = new Map<bigint, Prisma.TaskUncheckedUpdateInput>(
      plan.writes.map((write) => [write.id, { sortOrder: write.sortOrder }]),
    );

    const moves = new Map<bigint, StatusMove>();
    const outcomes = new Map<bigint, OccurrenceOutcome>();
    if (statusId !== undefined) {
      const status = await requireStatus(tx, statusId, workflowId);
      const rows = await tx.task.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          statusId: true,
          doneAt: true,
          doneById: true,
          dueAt: true,
          startAt: true,
          allDay: true,
          timezone: true,
          status: { select: { category: true } },
          recurrence: { select: RECURRENCE_SELECT },
        },
      });
      const now = new Date(clock.now().epochMilliseconds);
      const seenById = new Map(
        seen.map((task) => [
          task.id,
          {
            dueAt: task.dueAt,
            startAt: task.startAt,
            rollSeq: task.recurrence?.rollSeq ?? null,
            recurrenceId: task.recurrence?.id ?? null,
          },
        ]),
      );
      const rolling: typeof rows = [];
      for (const row of rows) {
        if (row.statusId === status.id) continue;
        const move = statusMove(row, status, viewer.userId, now);
        moves.set(row.id, move);
        // NOTE: A recurring task dropped into DONE rolls instead of closing, like any other way in.
        if (move.kind === "completed" && row.recurrence) rolling.push(row);
        else writes.set(row.id, { ...writes.get(row.id), ...move.data });
        if (move.kind === "reopened") await forgetFinalCompletion(tx, row);
      }
      for (const row of rolling) {
        const outcome = await rollIfRecurring(
          tx,
          row,
          seenById.get(row.id) ?? null,
          actor,
          now,
          undefined,
          undefined,
          parseOccurrence(occurrences?.get(row.id)),
        );
        if (!outcome) continue;
        outcomes.set(row.id, outcome);
        if (outcome.kind === "final") {
          const move = moves.get(row.id) as StatusMove;
          writes.set(row.id, { ...writes.get(row.id), ...move.data });
        }
      }
    }
    for (const [taskId, data] of writes) {
      await tx.task.update({ where: { id: taskId }, data });
    }
    // NOTE: fazer-ai/projects#259. Only a move of status can end a review request.
    if (moves.size > 0) {
      await settleReviews(tx, [...moves.keys()], reviewActor(actor), outcomes);
    }
    const rows = await tx.task.findMany({
      where: { id: { in: ids } },
      select: TASK_SELECT,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const detailed = await detailsOf(
      tx,
      viewer,
      ids.map((taskId) => byId.get(taskId) as TaskRow),
    );
    // NOTE: Round 36 review, finding 3 (and its sweep): a `statusId` reorder rolls recurring tasks
    // through the SAME `rollIfRecurring` path as `completeTask`/`updateTask`, so it answers with the
    // SAME `completionId` per task -- otherwise a completion toast built from a reorder response
    // would have no id for `reopenTask`'s `undoCompletionId` to check.
    const tasks = detailed.map((task, index) => ({
      ...task,
      completionId: outcomeCompletionId(
        outcomes.get(ids[index] as bigint) ?? null,
      ),
    }));
    const rolled = [...outcomes.values()].some(
      (outcome) => outcome.kind === "rolled",
    );
    if (writes.size === 0 && !rolled) return tasks;

    // NOTE: One batch insert, not `recordActivity` per moved/status-changed task: a reorder or a
    // drop onto a status touching many tasks at once would otherwise hold the first activity's row
    // uncommitted for the whole loop, the same class of bug documented on `recordActivities`.
    const reorderActivities: RecordActivityInput[] = [];
    for (const [taskId, move] of moves) {
      const outcome = outcomes.get(taskId);
      // NOTE: An occurrence already completed never moved its status: nothing to record.
      if (outcome?.kind === "duplicate") continue;
      if (outcome?.kind === "rolled") {
        reorderActivities.push(outcome.activity);
      } else if (move.kind === "changed") {
        reorderActivities.push({
          orgId: viewer.orgId,
          entityType: "TASK",
          entityId: taskId,
          actorId: viewer.userId,
          actorVia: actor.via,
          action: "task.updated",
          before: move.before,
          after: move.after,
        });
      } else {
        const input = statusMoveActivity(taskId, move, actor);
        if (input) reorderActivities.push(input);
      }
    }
    // NOTE: One `task.reordered` per CALL, gated on `writes.size || rolled` (this reorder actually
    // wrote something to at least one task, order, status or roll), not `plan.writes.length` (only
    // tasks whose sortOrder itself changed). A call that repeats the current order but carries a
    // `statusId` has an EMPTY `plan.writes` while still writing three rows through the status-move
    // branch above, and `plan.writes.length > 0` alone missed that: the three
    // `task.updated`/`task.completed` rows landed, but the call-level `task.reordered` the issue and
    // `docs/data-model.md` both promise ("one per call") never did. `rolled` is needed too, not just
    // `writes.size`: a "rolled" outcome never goes through `writes` at all (`rollIfRecurring` writes
    // the row directly, and only a "final" outcome falls back to the ordinary `writes.set` path), so
    // a reorder whose ONLY effect is rolling one or more recurring tasks (repeating the current
    // order, no status write left for anything else) reached here with `writes.size === 0`, silently
    // dropping `task.reordered` even though `reorderActivities` above already holds the individual
    // `task.rolled` entries for it (measured).
    if (writes.size > 0 || rolled) {
      reorderActivities.push({
        orgId: viewer.orgId,
        entityType: "TASK",
        entityId: ids[0] as bigint,
        actorId: viewer.userId,
        actorVia: actor.via,
        action: "task.reordered",
        meta: {
          ids: idStrings(ids),
          projectId: projectId.toString(),
          ...(statusId === undefined ? {} : { statusId: statusId.toString() }),
          reindexed: plan.reindexed,
        },
      });
    }
    await recordActivities(tx, reorderActivities);
    for (const taskId of ids) {
      const outcome = outcomes.get(taskId);
      const move =
        outcome?.kind === "duplicate" ? undefined : moves.get(taskId);
      const action: TaskChangeAction | null =
        outcome?.kind === "rolled"
          ? "rolled"
          : move && move.kind !== "changed"
            ? move.kind
            : plan.writes.length > 0
              ? "reordered"
              : move
                ? "updated"
                : null;
      if (action) emit({ taskId, projectId, action });
    }
    return tasks;
  });
}

// NOTE: Soft delete: the row stays with `deletedAt` and the task answers 404 from then on.
export async function deleteTask(
  id: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<void> {
  const { viewer } = actor;
  await inTransaction(client, changes, async (tx, emit) => {
    const row = await lockVisibleTask(tx, viewer, id);
    const audienceBefore = (
      await projectAudienceSnapshots(tx, [row.projectId])
    ).get(row.projectId);
    const deletedAt = new Date();
    await tx.task.update({
      where: { id },
      data: { deletedAt, deletedById: viewer.userId, purgeNotBefore: null },
    });
    await settleReviews(tx, [id], reviewActor(actor), undefined, deletedAt);
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "TASK",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "task.deleted",
      before: { deletedAt: null },
      after: { deletedAt: deletedAt.toISOString() },
      meta: audienceBefore ? { audienceBefore } : undefined,
    });
    emit({ taskId: id, projectId: row.projectId, action: "deleted" });
  });
}

// NOTE: fazer-ai/projects#387. The trash: a deleted task stays restorable for `TRASH_RETENTION_DAYS`
// and is then purged, with everything that hangs off it. Who sees a task in the trash is who would
// see it outside: its project's privacy (`privacyWhere`, deleted projects included, an admin-scope
// credential included), and restoring or purging it takes what deleting it took, the write scope.
export const TRASH_RETENTION_DAYS = 30;
const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60_000;
// NOTE: Rows per purge pass; whatever is left waits for the next pass of the planner.
export const PURGE_BATCH = 100;

export function trashedTaskWhere(viewer: ProjectViewer): Prisma.TaskWhereInput {
  return { deletedAt: { not: null }, project: privacyWhere(viewer) };
}

// NOTE: When a task in the trash is purged: 30 days after it was deleted, and never before
// `purgeNotBefore`, which only the tasks already in the trash when the purge shipped carry.
export function purgeAtOf(row: {
  deletedAt: Date;
  purgeNotBefore: Date | null;
}): Date {
  const after = new Date(row.deletedAt.getTime() + TRASH_RETENTION_MS);
  return row.purgeNotBefore && row.purgeNotBefore > after
    ? row.purgeNotBefore
    : after;
}

export interface TrashedTask {
  id: string;
  title: string;
  project: {
    id: string;
    title: string;
    kind: ProjectKind;
    deleted: boolean;
    archived: boolean;
  };
  deletedAt: string;
  deletedBy: {
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
  } | null;
  purgeAt: string;
}

const TRASHED_SELECT = {
  id: true,
  number: true,
  title: true,
  deletedAt: true,
  purgeNotBefore: true,
  project: {
    select: {
      id: true,
      number: true,
      title: true,
      kind: true,
      deletedAt: true,
      archivedAt: true,
    },
  },
  deletedBy: { select: { id: true, handle: true, name: true, kind: true } },
} satisfies Prisma.TaskSelect;

export async function listTrash(
  viewer: ProjectViewer,
  page: { limit: number; offset: number },
): Promise<{ data: TrashedTask[]; total: number }> {
  const where = trashedTaskWhere(viewer);
  // NOTE: one snapshot, as `getTask` reads: the rows are authorized and their project hydrated from
  // the same view of the data, so a project made private and renamed meanwhile never lends its new
  // title to a row authorized before (Codex r5 on #431).
  const [rows, total] = await prisma.$transaction(
    async (tx) =>
      [
        await tx.task.findMany({
          where,
          select: TRASHED_SELECT,
          orderBy: [{ deletedAt: "desc" }, { id: "desc" }],
          take: page.limit,
          skip: page.offset,
        }),
        await tx.task.count({ where }),
      ] as const,
    { isolationLevel: "RepeatableRead" },
  );
  return {
    total,
    data: rows.map((row) => {
      const deletedAt = row.deletedAt as Date;
      return {
        id: row.number.toString(),
        title: row.title,
        project: {
          id: row.project.number.toString(),
          title: row.project.title,
          kind: row.project.kind,
          deleted: row.project.deletedAt !== null,
          archived: row.project.archivedAt !== null,
        },
        deletedAt: deletedAt.toISOString(),
        deletedBy: row.deletedBy
          ? {
              id: row.deletedBy.id.toString(),
              handle: row.deletedBy.handle,
              name: row.deletedBy.name,
              kind: row.deletedBy.kind,
            }
          : null,
        purgeAt: purgeAtOf({
          deletedAt,
          purgeNotBefore: row.purgeNotBefore,
        }).toISOString(),
      };
    }),
  };
}

// NOTE: Locks a task in the trash this viewer may act on. A task outside the trash is `null` (the
// caller decides), one this viewer may not see is the 404 every route gives.
async function lockTrashedTask(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<{
  number: bigint;
  projectId: bigint;
  statusId: bigint;
  deletedAt: Date;
  project: {
    deletedAt: Date | null;
    archivedAt: Date | null;
    mergedIntoId: bigint | null;
  };
} | null> {
  await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
  const row = await tx.task.findFirst({
    where: { AND: [{ id }, { project: privacyWhere(viewer) }] },
    select: {
      number: true,
      projectId: true,
      statusId: true,
      deletedAt: true,
      project: {
        select: { deletedAt: true, archivedAt: true, mergedIntoId: true },
      },
    },
  });
  if (!row) throw new TaskNotFoundError("task");
  if (row.deletedAt === null) return null;
  return { ...row, deletedAt: row.deletedAt };
}

// NOTE: A task this viewer may restore or purge, in the trash or not: its project's privacy. The
// MCP tools check it before anything runs, a replay included (Codex r1 on #431), as `authorizeTasks`
// does for a task outside the trash.
export async function authorizeTrashedTask(
  viewer: ProjectViewer,
  id: bigint,
): Promise<void> {
  const row = await prisma.task.findFirst({
    where: { AND: [{ id }, { project: privacyWhere(viewer) }] },
    select: { id: true },
  });
  if (row) return;
  // NOTE: a task already purged is authorized by the project its `task.purged` recorded, so a retry
  // of that purge with the same idempotency key reaches the ledger and replays the success (Codex r2
  // on #431); a fresh purge of it is still the 404 the purge itself answers.
  const purged = await prisma.activity.findFirst({
    where: { entityType: "TASK", entityId: id, action: "task.purged" },
    select: { meta: true },
  });
  const projectId = (purged?.meta as { projectId?: unknown } | null)?.projectId;
  if (
    typeof projectId !== "string" ||
    !(await prisma.project.findFirst({
      where: { AND: [{ id: BigInt(projectId) }, privacyWhere(viewer)] },
      select: { id: true },
    }))
  )
    throw new TaskNotFoundError("task");
}

// NOTE: Where a restored task goes. Its own project while that is neither deleted nor archived; the
// project it was merged into, when this viewer may see that one; otherwise the personal project of
// the person restoring it (of the agent's owner), which always exists to receive it. Refusing
// instead would leave a task of a deleted project with no way back, since a project has no undo.
async function restoreTarget(
  tx: TransactionClient,
  viewer: ProjectViewer,
  row: NonNullable<Awaited<ReturnType<typeof lockTrashedTask>>>,
): Promise<bigint> {
  const { project } = row;
  if (project.deletedAt === null && project.archivedAt === null) {
    return row.projectId;
  }
  if (project.mergedIntoId !== null) {
    const target = await tx.project.findFirst({
      where: {
        AND: [
          { id: project.mergedIntoId, archivedAt: null },
          visibleWhere(viewer),
        ],
      },
      select: { id: true },
    });
    if (target) {
      await lockDestination(tx, target.id);
      return target.id;
    }
  }
  // NOTE: a Pessoal that does not exist yet takes the organization's number counter when it is
  // inserted, held to the commit, so the statuses the restore remaps through are locked first, in
  // the default workflow the Pessoal is born in (Codex r11 on #730), or the task's own when it keeps
  // it (#1360); `restoreTask` asks for them later under the locks this already holds.
  if (!(await findInbox(viewer.visibleAs, viewer.orgId, tx))) {
    const workflowId = await lockDefaultWorkflow(tx, viewer.orgId);
    if ((await statusWorkflow(tx, row.statusId)) !== workflowId)
      await lockStatusesForRemap(tx, workflowId, [row.statusId]);
    else
      await tx.$queryRaw`SELECT "id" FROM "task_statuses" WHERE "id" = ${row.statusId} FOR SHARE`;
  }
  const inbox = await ensureInbox(viewer.visibleAs, viewer.orgId, tx);
  if (!inbox) throw new TaskNotFoundError("project");
  await lockDestination(tx, inbox.id);
  if (inbox.created)
    await recordInboxCreated(tx, inbox.id, viewer.visibleAs, viewer.orgId);
  return inbox.id;
}

// NOTE: Brings a task back from the trash as it was: comments, links, files, labels, assignees,
// dates and the notifications that were unread (they were only hidden, never removed). A review
// request the deletion ended stays ended. A subtask whose parent is still in the trash comes back as
// a task of its own: its link stays, and it is a subtask again if the parent is restored. Restoring
// a task that is not in the trash answers it as it is.
export async function restoreTask(
  id: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<TaskDetail> {
  const { viewer } = actor;
  return inTransaction(client, changes, async (tx, emit) => {
    // NOTE: the tree lock first, as every structural project write takes it: a merge retargets the
    // redirects of other projects, so locking this pair in id order alone could still cross a merge's
    // own order and deadlock (Codex r2 on #431).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${PROJECT_TREE_LOCK_KEY}::bigint)`;
    // NOTE: the projects first, share-locked, the order a move and a project delete take (projects,
    // then their tasks), so the destination read below cannot go stale under a concurrent delete of
    // the project, which would leave the task restored inside a deleted project (Codex r1 on #431).
    const peek = await tx.task.findUnique({
      where: { id },
      select: { projectId: true, project: { select: { mergedIntoId: true } } },
    });
    if (peek) {
      const projects = [peek.projectId, peek.project.mergedIntoId]
        .filter((project): project is bigint => project !== null)
        .sort(compareIds);
      await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ANY(${projects}::bigint[]) ORDER BY "id" FOR SHARE`;
    }
    const row = await lockTrashedTask(tx, viewer, id);
    if (!row) {
      const visible = await tx.task.findFirst({
        where: { AND: [{ id }, taskVisibleWhere(viewer)] },
        select: TASK_SELECT,
      });
      if (!visible) throw new TaskNotFoundError("task");
      return detailOf(tx, viewer, visible);
    }
    const target = await restoreTarget(tx, viewer, row);
    const moved = target !== row.projectId;
    const status = moved
      ? await statusForProject(tx, row.statusId, target)
      : null;
    if (status === null) await lockTaskStatuses(tx, [id]);
    const sortOrder = moved
      ? await reserveSortOrders(tx, target, 1)
      : undefined;
    await tx.task.update({
      where: { id },
      data: {
        deletedAt: null,
        deletedById: null,
        purgeNotBefore: null,
        ...(moved ? { projectId: target, sortOrder } : {}),
        ...statusData(status),
      },
    });
    const task = await detailOf(tx, viewer, await readTask(tx, id));
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "TASK",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "task.restored",
      before: {
        deletedAt: row.deletedAt.toISOString(),
        ...(moved ? { projectId: row.projectId.toString() } : {}),
        ...(status && { statusId: row.statusId.toString() }),
      },
      after: {
        deletedAt: null,
        ...(moved ? { projectId: target.toString() } : {}),
        ...(status && { statusId: status.id.toString() }),
      },
      meta: moved ? await taskMoveAudience(tx, row.projectId) : undefined,
    });
    emit({
      taskId: id,
      projectId: target,
      action: "restored",
      ...(moved ? { fromProjectId: row.projectId } : {}),
    });
    return task;
  });
}

// NOTE: Removes a task in the trash for good, with what hangs off it: its comments, the links to and
// from it, its subscriptions, its activity and that of its comments and links, its notifications,
// and (by foreign key) assignees, labels, recurrence, completions, reminders and review requests. Its
// files go with the next attachments sweep, which takes every file whose task row is gone. One
// `task.purged` is recorded after, with who could see it, so a client caching the task hears of it.
async function purgeRows(
  tx: TransactionClient,
  id: bigint,
  projectId: bigint,
  deletedAt: Date,
  actorId: bigint | null,
  actorVia: ActorVia,
  orgId: bigint,
): Promise<void> {
  const current = (await projectAudienceSnapshots(tx, [projectId])).get(
    projectId,
  );
  // NOTE: fazer-ai/projects#647: the number goes on `task.purged`, recorded once the row is gone.
  const { number } = await tx.task.findUniqueOrThrow({
    where: { id },
    select: { number: true },
  });
  const comments = (
    await tx.comment.findMany({
      where: { entityType: "TASK", entityId: id },
      select: { id: true },
    })
  ).map((row) => row.id);
  const links = (
    await tx.entityLink.findMany({
      where: {
        OR: [
          { fromType: "TASK", fromId: id },
          { toType: "TASK", toId: id },
        ],
      },
      select: { id: true },
    })
  ).map((row) => row.id);
  // NOTE: a comment's activity is recorded on its task, so the task's covers it. A link's activities
  // are found by the ends their meta recorded, so those of a link removed before the purge, whose row
  // is gone, go too (Codex r2 on #431).
  const key = id.toString();
  const activities = (
    await tx.$queryRaw<{ id: bigint }[]>`
      SELECT id FROM activities
      WHERE (entity_type = 'TASK' AND entity_id = ${id})
         OR (entity_type = 'LINK' AND (
              entity_id = ANY(${links}::bigint[])
              OR (meta->>'fromType' = 'TASK' AND meta->>'fromId' = ${key})
              OR (meta->>'toType' = 'TASK' AND meta->>'toId' = ${key})))
    `
  ).map((row) => row.id);
  // NOTE: the rows about to go carry who saw the task before a move or the deletion; the purge's own
  // line inherits them, so a former reader who has not polled since still hears of it (Codex r3 on
  // #431).
  const earlier =
    activities.length === 0
      ? []
      : await tx.$queryRaw<{ audience: AudienceSnapshot }[]>`
          SELECT meta->'audienceBefore' AS audience FROM activities
          WHERE id = ANY(${activities}::bigint[]) AND meta ? 'audienceBefore'
        `;
  const audienceBefore = mergeAudiences([
    ...(current ? [current] : []),
    ...earlier.map((row) => row.audience),
  ]);
  // NOTE: the dispatcher fans an activity out holding its row (`FOR UPDATE SKIP LOCKED`) until the
  // notifications it inserts commit. Taking the same rows here first waits for a fan-out already in
  // flight, so the delete below sees what it wrote, and keeps a later pass off them until they are
  // gone (Codex r7 on #431).
  if (activities.length > 0) {
    await tx.$queryRaw`
      SELECT id FROM activities WHERE id = ANY(${activities}::bigint[]) ORDER BY id FOR UPDATE
    `;
  }
  await tx.notification.deleteMany({
    where: {
      OR: [
        { entityType: "TASK", entityId: id },
        ...(activities.length > 0 ? [{ activityId: { in: activities } }] : []),
      ],
    },
  });
  if (activities.length > 0)
    await tx.activity.deleteMany({ where: { id: { in: activities } } });
  if (comments.length > 0)
    await tx.comment.deleteMany({ where: { id: { in: comments } } });
  if (links.length > 0)
    await tx.entityLink.deleteMany({ where: { id: { in: links } } });
  await tx.entitySubscription.deleteMany({
    where: { entityType: "TASK", entityId: id },
  });
  await tx.task.delete({ where: { id } });
  await recordActivity(tx, {
    orgId: orgId,
    entityType: "TASK",
    entityId: id,
    entityNumber: number,
    actorId,
    actorVia,
    action: "task.purged",
    before: { deletedAt: deletedAt.toISOString() },
    after: null,
    meta: {
      projectId: projectId.toString(),
      ...(audienceBefore && { audienceBefore }),
    },
  });
}

function mergeAudiences(
  audiences: readonly AudienceSnapshot[],
): AudienceSnapshot | undefined {
  if (audiences.length === 0) return undefined;
  return {
    everyone: audiences.some((audience) => audience.everyone === true),
    userIds: [
      ...new Set(audiences.flatMap((audience) => audience.userIds ?? [])),
    ].sort(),
  };
}

// NOTE: "Apagar de vez": the purge of one task, now, by whoever may restore it. Only a task in the
// trash: anything else is the 404 a task outside the trash gets here.
export async function purgeTask(
  id: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<void> {
  const { viewer } = actor;
  await inTransaction(client, changes, async (tx, emit) => {
    const row = await lockTrashedTask(tx, viewer, id);
    if (!row) throw new TaskNotFoundError("task");
    await purgeRows(
      tx,
      id,
      row.projectId,
      row.deletedAt,
      viewer.userId,
      actor.via,
      viewer.orgId,
    );
    emit({
      taskId: id,
      taskNumber: row.number,
      projectId: row.projectId,
      action: "purged",
    });
  });
}

// NOTE: The planner's pass: every task whose time in the trash ran out, each in its own transaction
// so one failure does not hold the rest back. Recorded as the system's (no actor).
export async function purgeExpiredTasks(now: Date): Promise<number> {
  const before = new Date(now.getTime() - TRASH_RETENTION_MS);
  // NOTE: fazer-ai/projects#648. The scan crosses organizations when no organization is set (the
  // job), so it reads through `scanClient`; each purge then runs in its task's organization, under
  // row-level security.
  const due = await scanClient().task.findMany({
    where: {
      deletedAt: { lt: before },
      OR: [{ purgeNotBefore: null }, { purgeNotBefore: { lt: now } }],
    },
    select: { id: true, orgId: true },
    orderBy: { id: "asc" },
    take: PURGE_BATCH,
  });
  let purged = 0;
  for (const { id, orgId } of due) {
    if (await inOrganizationOf(orgId, () => purgeOneExpired(id, now))) purged++;
  }
  return purged;
}

async function purgeOneExpired(id: bigint, now: Date): Promise<boolean> {
  // NOTE: a task whose purge fails (a lock past the transaction's timeout) is logged and skipped,
  // never thrown out of the loop: the rest of the batch still goes, and so do later passes, which
  // would meet the same task first in id order (Codex r8 on #431, as `sweepReviews`).
  try {
    // NOTE: through `inTransaction`, so the purge is published after its commit like one by hand
    // (Codex r1 on #431): an open trash rereads.
    const done = await inTransaction(undefined, undefined, async (tx, emit) => {
      await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "id" = ${id} FOR UPDATE`;
      const row = await tx.task.findUnique({
        where: { id },
        select: {
          number: true,
          projectId: true,
          deletedAt: true,
          purgeNotBefore: true,
          orgId: true,
        },
      });
      if (
        !row?.deletedAt ||
        purgeAtOf({
          deletedAt: row.deletedAt,
          purgeNotBefore: row.purgeNotBefore,
        }) > now
      )
        return false;
      await purgeRows(
        tx,
        id,
        row.projectId,
        row.deletedAt,
        null,
        "SYSTEM",
        row.orgId,
      );
      emit({
        taskId: id,
        taskNumber: row.number,
        projectId: row.projectId,
        action: "purged",
      });
      return true;
    });
    return done;
  } catch (error) {
    logger.error({ err: error, taskId: id }, "trash: purge of a task failed");
    reportError(error, { route: "trash purge" });
    return false;
  }
}

// NOTE: The three hooks of the project tree (issue #5). They run INSIDE the project mutation's
// transaction (`ctx.tx`), so the tasks follow the project or neither happens. They publish nothing
// on the realtime topic: the project write owns the commit, and a client that sees the project
// change re-reads its tasks.

export interface ProjectTasksContext {
  tx: TransactionClient;
  actorId: bigint | null;
  actorVia: ActorVia;
  orgId: bigint;
}

export interface StatusRemap {
  from: { id: string; name: string; category: StatusCategory };
  to: { id: string; name: string; category: StatusCategory };
  // NOTE: how many tasks of the project are on `from`, the trash included (a restored task keeps
  // its status, so it moves with the rest).
  tasks: number;
}

// NOTE: The status every task of a project takes when the project moves to `workflowId`, by
// `statusInWorkflow`, one entry per status in use: what a screen shows before the change and what
// the change writes. The project's tasks are locked first, every one of them, so none takes a
// status of the old workflow between this read and the write.
export async function planProjectRemap(
  projectId: bigint,
  workflowId: bigint,
  ctx: ProjectTasksContext,
): Promise<StatusRemap[]> {
  const { tx } = ctx;
  await tx.$queryRaw`SELECT "id" FROM "tasks" WHERE "project_id" = ${projectId} ORDER BY "id" FOR UPDATE`;
  const used = await tx.task.groupBy({
    by: ["statusId"],
    where: { projectId },
    _count: { _all: true },
  });
  // NOTE: every status involved locked up front, in order (`lockStatusesForRemap`), never one
  // ranking at a time across the loop.
  await lockStatusesForRemap(
    tx,
    workflowId,
    used.map((row) => row.statusId),
  );
  const plan: StatusRemap[] = [];
  for (const row of used) {
    const from = await tx.taskStatus.findUniqueOrThrow({
      where: { id: row.statusId },
      select: { id: true, name: true, category: true, workflowId: true },
    });
    const to =
      from.workflowId === workflowId
        ? from
        : await statusInWorkflow(tx, row.statusId, workflowId);
    plan.push({
      from: {
        id: from.id.toString(),
        name: from.name,
        category: from.category,
      },
      to: { id: to.id.toString(), name: to.name, category: to.category },
      tasks: row._count._all,
    });
  }
  return plan.sort((a, b) => compareIds(BigInt(a.from.id), BigInt(b.from.id)));
}

// NOTE: Moves every task of a project to the status `plan` gives it, in the transaction that changes
// the project's workflow (the commit-time check needs both). The category never changes but for a
// cancelled task in a workflow without CANCELED, which opens; its reminders are planned again here,
// as every write that opens or closes a task does. One `task.updated` per task that changed, in one
// batch, held for the caller's final activity phase like `movedTaskActivities`.
export async function applyProjectRemap(
  projectId: bigint,
  plan: readonly StatusRemap[],
  ctx: ProjectTasksContext,
): Promise<RecordActivityInput[]> {
  const { tx } = ctx;
  const activities: RecordActivityInput[] = [];
  const reopened: bigint[] = [];
  for (const entry of plan) {
    if (entry.from.id === entry.to.id) continue;
    const rows = await tx.task.findMany({
      where: { projectId, statusId: BigInt(entry.from.id) },
      select: { id: true },
    });
    if (rows.length === 0) continue;
    await tx.task.updateMany({
      where: { id: { in: rows.map((row) => row.id) } },
      data: { statusId: BigInt(entry.to.id) },
    });
    if (
      CLOSING.includes(entry.from.category) &&
      !CLOSING.includes(entry.to.category)
    ) {
      reopened.push(...rows.map((row) => row.id));
    }
    for (const row of rows) {
      activities.push({
        orgId: ctx.orgId,
        entityType: "TASK",
        entityId: row.id,
        actorId: ctx.actorId,
        actorVia: ctx.actorVia,
        action: "task.updated",
        before: { statusId: entry.from.id },
        after: { statusId: entry.to.id },
        meta: { workflowChange: true },
      });
    }
  }
  if (reopened.length > 0) {
    await syncTaskReminders(tx, reopened, new Date());
  }
  return activities;
}

// NOTE: The reader the open counts are computed for: a count must never include a task the reader
// could not open. Structural on purpose, so the projects service can pass its own viewer.
export interface OpenTasksViewer {
  userId: bigint;
  visibleAs: bigint;
  isAdmin: boolean;
  orgId: bigint;
}

export interface MovedTask {
  id: bigint;
  before: number;
  after: number;
  // NOTE: Only when the target uses another workflow and the task changed status with the move.
  statusBefore?: bigint;
  statusAfter?: bigint;
}

// NOTE: The merge. Every task of the source that is not in the trash (open and done alike) goes to
// the end of the target, keeping its relative order and its id. The trashed ones stay behind with
// the source. Returns the moved tasks; the caller turns them into `task.moved` activity data itself
// (see `movedTaskActivities`) and batches it into its own final activity phase, once every OTHER
// blocking operation of its transaction is done.
export async function moveAllFromProject(
  sourceId: bigint,
  targetId: bigint,
  ctx: ProjectTasksContext,
): Promise<MovedTask[]> {
  const { tx } = ctx;
  const rows = await tx.$queryRaw<
    Array<{ id: bigint; sort_order: number; status_id: bigint }>
  >`
    SELECT "id", "sort_order", "status_id" FROM "tasks"
    WHERE "project_id" = ${sourceId} AND "deleted_at" IS NULL
    ORDER BY "id" FOR UPDATE
  `;
  const ordered = [...rows].sort(
    (a, b) => a.sort_order - b.sort_order || compareIds(a.id, b.id),
  );
  if (ordered.length === 0) return [];
  // NOTE: One reservation for every moved task up front: renumbering the target partway through
  // would invalidate the slots already handed out.
  let sortOrder = await reserveSortOrders(tx, targetId, ordered.length);
  // NOTE: One answer per status, not per task: every task on a status lands on the same one. Every
  // status involved is locked up front, in order (`lockStatusesForRemap`).
  const sources = [...new Set(ordered.map((row) => row.status_id))];
  await lockStatusesForRemap(tx, await projectWorkflow(tx, targetId), sources);
  const remapped = new Map<bigint, StatusRow | null>();
  for (const statusId of sources) {
    remapped.set(statusId, await statusForProject(tx, statusId, targetId));
  }
  const moved: MovedTask[] = [];
  for (const row of ordered) {
    const status = remapped.get(row.status_id) ?? null;
    await tx.task.update({
      where: { id: row.id },
      data: { projectId: targetId, sortOrder, ...statusData(status) },
    });
    moved.push({
      id: row.id,
      before: row.sort_order,
      after: sortOrder,
      ...(status && { statusBefore: row.status_id, statusAfter: status.id }),
    });
    sortOrder += TASK_SORT_STEP;
  }
  // NOTE: A cancelled task landing in a workflow without CANCELED reopens, and the merge does not
  // go through `inTransaction`, so its reminders are re-planned here, in the merge's transaction.
  await syncTaskReminders(
    tx,
    moved
      .filter((task) => task.statusAfter !== undefined)
      .map((task) => task.id),
    new Date(clock.now().epochMilliseconds),
  );
  return moved;
}

// NOTE: The `task.moved` activity data `moveAllFromProject` defers, pure (no write of its own): the
// caller folds it into ONE `recordActivities` batch with its own children/redirect activities,
// called LAST in the merge's transaction, after every one of its own blocking operations (the
// children lock and reparent), never right after `moveAllFromProject` itself. Recording these
// individually right after moving the tasks, before locking the children, used to let these rows
// sit uncommitted, with ids already handed out, for as long as a concurrent child PATCH held its
// lock. An unrelated activity with a higher id could then commit first and advance a polling
// client's cursor past these while they were still in flight, which permanently skips them once
// they finally commit (the two-second window in `GET /changes` only covers ordinary commit latency,
// not a wait on another transaction's lock). Every mutation records its activity as the last
// instruction before commit for the same reason; this is that rule applied to a helper called
// partway through a bigger transaction.
export function movedTaskActivities(
  moved: readonly MovedTask[],
  sourceId: bigint,
  targetId: bigint,
  ctx: ProjectTasksContext,
  // NOTE: who saw the source (see `taskMoveAudience`).
  audienceBefore?: AudienceSnapshot,
): RecordActivityInput[] {
  return moved.map((task) => ({
    orgId: ctx.orgId,
    entityType: "TASK",
    entityId: task.id,
    actorId: ctx.actorId,
    actorVia: ctx.actorVia,
    action: "task.moved",
    before: {
      projectId: sourceId.toString(),
      sortOrder: task.before,
      ...(task.statusBefore !== undefined && {
        statusId: task.statusBefore.toString(),
      }),
    },
    after: {
      projectId: targetId.toString(),
      sortOrder: task.after,
      ...(task.statusAfter !== undefined && {
        statusId: task.statusAfter.toString(),
      }),
    },
    meta: {
      mergedFromId: sourceId.toString(),
      ...(audienceBefore && { audienceBefore }),
    },
  }));
}

// NOTE: The delete of a project sends every task still in it to the trash, each with its own
// `task.deleted`, so a client caching tasks hears about each one. Returns how many it trashed.
export async function deleteAllFromProject(
  projectId: bigint,
  ctx: ProjectTasksContext,
): Promise<number> {
  const { tx } = ctx;
  const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
    SELECT "id" FROM "tasks"
    WHERE "project_id" = ${projectId} AND "deleted_at" IS NULL
    ORDER BY "id" FOR UPDATE
  `;
  if (rows.length === 0) return 0;
  const audienceBefore = (await projectAudienceSnapshots(tx, [projectId])).get(
    projectId,
  );
  const deletedAt = new Date();
  await tx.task.updateMany({
    where: { id: { in: rows.map((row) => row.id) } },
    data: { deletedAt, deletedById: ctx.actorId, purgeNotBefore: null },
  });
  // NOTE: One batch insert, not `recordActivity` per row: a project with many tasks would
  // otherwise hold the first task's activity row uncommitted for the whole loop, the same class
  // of bug documented on `recordActivities` in the activity service.
  await recordActivities(
    tx,
    rows.map(
      (row): RecordActivityInput => ({
        orgId: ctx.orgId,
        entityType: "TASK",
        entityId: row.id,
        actorId: ctx.actorId,
        actorVia: ctx.actorVia,
        action: "task.deleted",
        before: { deletedAt: null },
        after: { deletedAt: deletedAt.toISOString() },
        meta: {
          projectId: projectId.toString(),
          ...(audienceBefore && { audienceBefore }),
        },
      }),
    ),
  );
  return rows.length;
}

// NOTE: The tree's `openCount`: open tasks (`openTaskWhere`), in projects the viewer can see. A
// project absent from the map has none.
export async function countOpenTasksByProject(
  projectIds: readonly bigint[],
  viewer: OpenTasksViewer,
  client?: TransactionClient,
): Promise<Map<bigint, number>> {
  if (projectIds.length === 0) return new Map();
  const db = client ?? prisma;
  const rows = await db.task.groupBy({
    by: ["projectId"],
    where: {
      ...openTaskWhere(),
      projectId: { in: [...projectIds] },
      project: visibleWhere(viewer),
    },
    _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.projectId, row._count._all]));
}

// NOTE: The complement `hasClosedTasks` needs: whether a project the viewer can see still holds
// a completed or cancelled task. `deleteAllFromProject` trashes open AND done tasks alike, so a
// project with only `openCount === 0` can still lose real work; this is what lets the tree tell
// the two apart before offering "empty project" deletion.
export async function projectsWithClosedTasks(
  projectIds: readonly bigint[],
  viewer: OpenTasksViewer,
  client?: TransactionClient,
): Promise<Set<bigint>> {
  if (projectIds.length === 0) return new Set();
  const db = client ?? prisma;
  const rows = await db.task.groupBy({
    by: ["projectId"],
    where: {
      ...closedTaskWhere(),
      projectId: { in: [...projectIds] },
      project: visibleWhere(viewer),
    },
    _count: { _all: true },
  });
  return new Set(rows.map((row) => row.projectId));
}

// NOTE: fazer-ai/projects#943. The purge of one task of a deleted account's Personal project, by the
// system, inside the erasure's own instance transaction (`account-erasure.ts`).
export function purgeTaskRowsForErasure(
  tx: TransactionClient,
  id: bigint,
  projectId: bigint,
  deletedAt: Date,
  orgId: bigint,
): Promise<void> {
  return purgeRows(tx, id, projectId, deletedAt, null, "SYSTEM", orgId);
}
