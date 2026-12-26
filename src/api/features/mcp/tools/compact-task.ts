import type { TaskDetail } from "@/api/features/tasks/tasks/tasks.service";

// NOTE: fazer-ai/projects#395. A tool that lists tasks answers one compact row per task, and
// `task_get` reads one in full. The full shape was about 4,700 characters a task (the description
// twice, every link, an avatar URL per assignee and per agent's owner, a presigned photo URL being
// about 1,900 characters), so views_mine's default page of 50 came to 236k characters, past what
// Claude Code takes from one tool call (about 25k tokens): the client saved it to a file for the
// model to dig through. REST is untouched: the web app reads the full shape.
export interface CompactTask {
  id: string;
  title: string;
  project: { id: string; title: string; kind: TaskDetail["project"]["kind"] };
  status: Pick<TaskDetail["status"], "id" | "name" | "category">;
  priority: number;
  startAt: string | null;
  dueAt: string | null;
  allDay: boolean;
  timezone: string;
  isOpen: boolean;
  doneAt: string | null;
  assignees: Array<{
    id: string;
    handle: string;
    kind: TaskDetail["assignees"][number]["kind"];
  }>;
  labels: string[];
  // NOTE: the rule in one string, its shorthand when it has one (`weekly:sex`), else the RRULE.
  recurrence: string | null;
  review: {
    id: string;
    approver: string;
    requestedBy: string;
    requestedAt: string;
    note: string | null;
    onApprove: NonNullable<TaskDetail["review"]>["onApprove"];
  } | null;
  hasDescription: boolean;
  // NOTE: fazer-ai/projects#1239. The description itself when it is short, so a small task needs
  // no task_get; a longer one is left to task_get, and hasDescription says it is there.
  description?: string;
  commentsCount: number;
  attachmentsCount: number;
  linksCount: number;
  updatedAt: string;
}

// NOTE: every key of the full shape, so a key a view adds to a row (due, overdue, reason,
// completedAt, completionId) is told apart from one the compact row leaves out, and a field added to
// `TaskDetail` later fails to compile here until it is placed.
const FULL_KEYS = {
  id: true,
  mergedInto: true,
  merged: true,
  projectId: true,
  project: true,
  statusId: true,
  status: true,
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
  isOpen: true,
  sortOrder: true,
  createdById: true,
  createdBy: true,
  createdVia: true,
  importedAuthor: true,
  assignees: true,
  labels: true,
  recurrence: true,
  review: true,
  lastApproval: true,
  links: true,
  linksCount: true,
  commentsCount: true,
  attachmentsCount: true,
  completionsCount: true,
  lastAgentSession: true,
  externalSource: true,
  externalId: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Record<keyof TaskDetail, true>;

type ViewExtras<T extends TaskDetail> = Omit<T, keyof TaskDetail>;

export function compactTask<T extends TaskDetail>(
  task: T,
): CompactTask & ViewExtras<T> {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(task)) {
    if (!(key in FULL_KEYS)) extras[key] = value;
  }
  const compact: CompactTask = {
    id: task.id,
    title: task.title,
    project: {
      id: task.project.id,
      title: task.project.title,
      kind: task.project.kind,
    },
    status: {
      id: task.status.id,
      name: task.status.name,
      category: task.status.category,
    },
    priority: task.priority,
    startAt: task.startAt,
    dueAt: task.dueAt,
    allDay: task.allDay,
    timezone: task.timezone,
    isOpen: task.isOpen,
    doneAt: task.doneAt,
    assignees: task.assignees.map(({ id, handle, kind }) => ({
      id,
      handle,
      kind,
    })),
    labels: task.labels.map((label) => label.title),
    recurrence: task.recurrence
      ? (task.recurrence.shorthand ?? task.recurrence.rrule)
      : null,
    review: task.review && {
      id: task.review.id,
      approver: task.review.approver.handle,
      requestedBy: task.review.requestedBy.handle,
      requestedAt: task.review.requestedAt,
      note: task.review.note,
      onApprove: task.review.onApprove,
    },
    hasDescription: !!task.description?.trim(),
    ...shortDescriptionOf(task.description),
    commentsCount: task.commentsCount,
    attachmentsCount: task.attachmentsCount,
    linksCount: task.linksCount,
    updatedAt: task.updatedAt,
  };
  return { ...compact, ...extras } as CompactTask & ViewExtras<T>;
}

export const SHORT_DESCRIPTION_MAX_LENGTH = 280;

// NOTE: fazer-ai/projects#1239. How every task write's answer reads, said once for the tools.
export const TASK_WRITE_ANSWER =
  "{ task, changed }: task is the task now as a list row shows it (task_get reads it whole), and changed holds only the task's own fields this call moved, each { before, after } (a description that changed gives its lengths, not its text). A write whose effect is elsewhere, such as a review nudge's notification, answers changed: {}";

// NOTE: fazer-ai/projects#1126. Said once for the tools that assign or mention people.
export const WITHOUT_ACCESS_NOTE =
  "withoutAccess lists the people the call assigned or mentioned who cannot see the task or project, [] when there is none: { id, handle, name, kind, as }, as holding assigned, mentioned or both. The write is kept, but they are not notified: tell the person you work for.";

function shortDescriptionOf(
  description: string | null,
): { description: string } | Record<string, never> {
  // NOTE: trimmed only to tell a blank one apart: the text goes as written, since leading spaces
  // are markdown (four of them make a code block, not a list).
  return description?.trim() &&
    description.length <= SHORT_DESCRIPTION_MAX_LENGTH
    ? { description }
    : {};
}

function isTaskDetail(value: object): value is TaskDetail {
  return "descriptionFormat" in value && "statusId" in value;
}

// NOTE: the answers that hold tasks have several shapes (a page's `data`, Today's five lists,
// Upcoming's `days[].tasks`, person_tasks' `tasks` holding any of them), so the walk compacts every
// task it meets wherever it sits and leaves everything else, counts and paging included, as it is.
export function compactTasksIn<T>(
  answer: T extends PromiseLike<unknown> ? never : T,
): T {
  if (Array.isArray(answer))
    return answer.map((item) => compactTasksIn(item)) as T;
  if (answer === null || typeof answer !== "object") return answer;
  if (isTaskDetail(answer)) return compactTask(answer) as T;
  return Object.fromEntries(
    Object.entries(answer).map(([key, value]) => [key, compactTasksIn(value)]),
  ) as T;
}

// NOTE: fazer-ai/projects#1239. A person's avatarUrl is a URL a model never opens, and a Google one
// is about 1,100 characters: two of them were 55% of a task_get. REST keeps them, the web app
// draws them. Every key named avatarUrl goes, wherever it sits in the answer.
export function withoutAvatars<T>(value: T): T {
  if (Array.isArray(value))
    return value.map((item) => withoutAvatars(item)) as T;
  if (value === null || typeof value !== "object" || value instanceof Date)
    return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "avatarUrl")
      .map(([key, item]) => [key, withoutAvatars(item)]),
  ) as T;
}

// NOTE: fazer-ai/projects#1239. task_get for a model: the description once (descriptionText is the
// same text without markdown, for the web app's previews) and no avatars.
export function taskForModel<T extends TaskDetail>(
  task: T,
): Omit<T, "descriptionText"> {
  const { descriptionText: _descriptionText, ...rest } = task;
  return withoutAvatars(rest);
}

type Changed = Record<string, { before: unknown; after: unknown }>;

const NOT_DIFFED = new Set(["updatedAt", "hasDescription", "description"]);

// NOTE: fazer-ai/projects#1239. What a write moved, field by field, read on the compact rows of
// the two snapshots, so it costs what moved and not the whole task twice. The description says
// only that it changed and its lengths: the text is what task_get is for.
export function changedFields(before: TaskDetail, after: TaskDetail): Changed {
  const was = compactTask(before) as unknown as Record<string, unknown>;
  const now = compactTask(after) as unknown as Record<string, unknown>;
  const changed: Changed = {};
  for (const key of Object.keys(now)) {
    if (NOT_DIFFED.has(key) || !(key in was)) continue;
    if (JSON.stringify(was[key]) !== JSON.stringify(now[key]))
      changed[key] = { before: was[key], after: now[key] };
  }
  // NOTE: null and "" are two stored values, and a write between them is a write.
  if (before.description !== after.description)
    changed.description = {
      before: { length: before.description?.length ?? 0 },
      after: { length: after.description?.length ?? 0 },
    };
  return changed;
}

// NOTE: fazer-ai/projects#1239. A task write's answer, from what the ledger recorded ({ before,
// after } of the full shape, plus whatever else the tool returns, e.g. task_complete's rolled):
// { task, changed } where task is the compact row as it is now. A delete answers the row as it was
// with deleted: true, a restore the row with restored: true; neither has a changed.
export function taskWriteAnswer(recorded: Record<string, unknown>) {
  const { before, after, ...rest } = recorded as {
    before: TaskDetail | null;
    after: TaskDetail | null;
  } & Record<string, unknown>;
  const extras = withoutAvatars(rest);
  if (before && after)
    return {
      task: compactTask(after),
      changed: changedFields(before, after),
      ...extras,
    };
  if (after) return { task: compactTask(after), restored: true, ...extras };
  if (before) return { task: compactTask(before), deleted: true, ...extras };
  return { task: null, ...extras };
}
