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
    commentsCount: task.commentsCount,
    attachmentsCount: task.attachmentsCount,
    linksCount: task.linksCount,
    updatedAt: task.updatedAt,
  };
  return { ...compact, ...extras } as CompactTask & ViewExtras<T>;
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
