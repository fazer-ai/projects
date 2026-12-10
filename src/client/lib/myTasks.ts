import { api } from "@/client/lib/api";
import {
  listTotal,
  offlineGroups,
  offlineSections,
  offlineShift,
  serverPage,
} from "@/client/lib/offlineQueue";
import {
  type BoardDefaults,
  type BoardGroup,
  type BoardTasks,
  createFields,
  type GroupBy,
  readAllPages,
  uniqueById,
} from "@/client/lib/taskBoard";
import {
  fromCopyIf,
  type Status,
  type Task,
  type TaskCreate,
  type TaskReason,
  unwrap,
} from "@/client/lib/tasks";
import type { FilterNode, SortSpec } from "@/shared/filter-dsl";
import { type DueGroup, upcomingDayOrder } from "@/shared/view-filters";

// My tasks (fazer-ai/projects#84): one page with three scopes, each its own URL, so a scope is
// linked, bookmarked and kept on reload. "All" is `GET /views/mine` on the board; Today and Next 7
// days keep their own views and groupings.

export const MY_TASKS_SCOPES = ["all", "today", "upcoming"] as const;
export type MyTasksScope = (typeof MY_TASKS_SCOPES)[number];

export const MY_TASKS_PATHS: Record<MyTasksScope, string> = {
  all: "/minhas",
  today: "/minhas/hoje",
  upcoming: "/minhas/proximos",
};

// NOTE: the addresses that open a scope: the home page (still Today), the old Next 7 days (`/proximas`)
// page, and `/today` and `/upcoming`, which the issue promises even though
// they never were pages (a bookmark or a link typed in English still lands).
export const MY_TASKS_REDIRECTS: ReadonlyArray<{ from: string; to: string }> = [
  { from: "/", to: MY_TASKS_PATHS.today },
  { from: "/today", to: MY_TASKS_PATHS.today },
  { from: "/upcoming", to: MY_TASKS_PATHS.upcoming },
  { from: "/proximas", to: MY_TASKS_PATHS.upcoming },
];

// NOTE: the page opens grouped and sorted by due date, which is what the server's own groups are
// in; the Display dot compares with this, not with a project's defaults.
export const MY_TASKS_BOARD_DEFAULTS: BoardDefaults = {
  layout: "list",
  show: "open",
  mine: false,
  sort: "due",
  dir: "asc",
  group: "due",
  // NOTE: fazer-ai/projects#737. Grouped by date, a Kanban moves nothing (a drop does not change a
  // date), so My tasks, Today and Next 7 days open theirs by status, where a drop moves the task.
  kanbanGroup: "status",
};

// NOTE: every task on the page is open and mine by definition, so there is no "show completed" nor
// "only mine" here, and a grouping by assignee or label says little about one person's list.
export const MY_TASKS_GROUP_BYS: readonly GroupBy[] = [
  "due",
  "project",
  "priority",
  "status",
];

// NOTE: Today and Next 7 days are the same board (#84: one toolbar, one Display, one ghost row
// behavior), opening as the views always read: Today in its two sections, Next 7 days by day, each
// with the reason on every row. Their own grouping replaces All's due groups; the others are All's.
export const TODAY_BOARD_DEFAULTS: BoardDefaults = {
  ...MY_TASKS_BOARD_DEFAULTS,
  group: "bucket",
};

export const TODAY_GROUP_BYS: readonly GroupBy[] = [
  "bucket",
  "project",
  "priority",
  "status",
];

export const UPCOMING_BOARD_DEFAULTS: BoardDefaults = {
  ...MY_TASKS_BOARD_DEFAULTS,
  group: "day",
};

export const UPCOMING_GROUP_BYS: readonly GroupBy[] = [
  "day",
  "project",
  "priority",
  "status",
];

export const MY_TASKS_SCOPE_BOARDS: Record<
  MyTasksScope,
  { defaults: BoardDefaults; groupBys: readonly GroupBy[] }
> = {
  all: { defaults: MY_TASKS_BOARD_DEFAULTS, groupBys: MY_TASKS_GROUP_BYS },
  today: { defaults: TODAY_BOARD_DEFAULTS, groupBys: TODAY_GROUP_BYS },
  upcoming: { defaults: UPCOMING_BOARD_DEFAULTS, groupBys: UPCOMING_GROUP_BYS },
};

export type MineTask = Task & {
  due: DueGroup;
  overdue: boolean;
  reason: TaskReason | null;
};

// NOTE: the due group a list keeps on screen when empty: Today, the place to add today's first task
// from its ghost row. An empty Next 7 days or No due date says nothing and hides, as Later does
// (fazer-ai/projects#290); with a task, each still offers its ghost row.
export function keepMyTasksGroup(group: BoardGroup): boolean {
  return group.groupBy === "due" && group.value === "today";
}

// NOTE: Today's Today section and every day of Next 7 days stay on screen empty (a week planner: an
// empty day is information and a place to plan); an empty In progress hides (fazer-ai/projects#290).
// The others follow All's rule.
export function keepScopeGroup(group: BoardGroup): boolean {
  return (
    (group.groupBy === "bucket" && group.value === "today") ||
    group.groupBy === "day"
  );
}

// NOTE: the status a task created in Today's In progress bucket takes: the first in-progress one.
export function inProgressStatusId(
  statuses: readonly Status[] | undefined,
): string | undefined {
  return [...(statuses ?? [])]
    .filter((status) => status.category === "IN_PROGRESS")
    .sort((a, b) => a.sortOrder - b.sortOrder)[0]?.id;
}

// NOTE: what a task created from a ghost row of My tasks starts with: assigned to me, in the
// personal project (no `projectId`, which is where the API puts a task without one) unless the row
// is a project's, and with what the group implies. By due, Today is due today and Next 7 days due
// tomorrow, whole days in my zone (the API reads `today`/`tomorrow` on my calendar), and No due
// date has none; Later offers no ghost row, since "later" names no date.
//
// Today's sections and the days of Next 7 days follow the same rule: Today is due today, In
// progress takes the in-progress status and no date, and a day is due that day (a bare date is the
// whole day in my zone).
export function myTaskFields(
  group: BoardGroup | null,
  meId: string | undefined,
  inProgressId?: string,
): Omit<TaskCreate, "title"> | null {
  const mine = meId ? { assigneeIds: [meId] } : {};
  if (group === null) return mine;
  switch (group.groupBy) {
    case "due":
      if (group.value === "today") return { ...mine, dueAt: "today" };
      if (group.value === "next7") return { ...mine, dueAt: "tomorrow" };
      if (group.value === "noDate") return mine;
      return null;
    case "bucket":
      if (group.value === "today") return { ...mine, dueAt: "today" };
      if (group.value === "inProgress")
        return inProgressId ? { ...mine, statusId: inProgressId } : null;
      return null;
    case "day":
      return { ...mine, dueAt: String(group.value) };
    case "project":
      return { ...mine, projectId: String(group.value) };
    default:
      return { ...mine, ...createFields(group) };
  }
}

const MINE_PAGE_SIZE = 200;

// NOTE: the three views a board of this kind reads, as the routes that answer them: My tasks' own
// (`/views/mine...`), or a person's page's (`/people/:handle/tasks...`, fazer-ai/projects#248),
// which answer the same shapes for somebody else's tasks. A loader below is the view's reading, and
// the routes are its only parameter.
export interface AllViewQuery {
  filter?: string;
  sort: string;
  limit: number;
  offset: number;
}
export type ScopeViewQuery = ReturnType<typeof viewQuery> & {
  limit: number;
  offset: number;
};
type MineRoute = typeof api.api.v1.views.mine;
type Answer<F extends (...args: never[]) => Promise<{ data: unknown }>> =
  Promise<{
    data: Awaited<ReturnType<F>>["data"];
    error: { status: unknown; value: unknown } | null;
    status?: unknown;
  }>;
export interface TaskViewRoutes {
  all: (query: AllViewQuery, signal?: AbortSignal) => Answer<MineRoute["get"]>;
  today: (
    query: ScopeViewQuery,
    signal?: AbortSignal,
  ) => Answer<MineRoute["today"]["get"]>;
  upcoming: (
    query: ScopeViewQuery,
    signal?: AbortSignal,
  ) => Answer<MineRoute["upcoming"]["get"]>;
}

export type BoardLoad = (
  filter: FilterNode | undefined,
  sort: SortSpec[] | undefined,
  signal?: AbortSignal,
) => Promise<BoardTasks>;

const MINE_ROUTES: TaskViewRoutes = {
  all: (query, signal) =>
    api.api.v1.views.mine.get({ fetch: { signal }, query }),
  today: (query, signal) =>
    api.api.v1.views.mine.today.get({ fetch: { signal }, query }),
  upcoming: (query, signal) =>
    api.api.v1.views.mine.upcoming.get({ fetch: { signal }, query }),
};

// NOTE: the board's loader for "all": the same paging `searchBoardTasks` does, over `GET
// /views/mine`, whose answer carries each task's due group and the size of every group. Which day
// is today, and how many tasks each group holds, stay the API's.
export function allTasksLoader(routes: TaskViewRoutes): BoardLoad {
  return async (filter, sort, signal) => {
    // NOTE: "Manual" is each project's order, which `/views/mine` does not default to (it sorts by
    // due date), so it is asked for by name.
    const spec = sort ?? [{ field: "sortOrder", dir: "asc" }];
    const { pages, latest } = await readAllPages(
      async (offset) =>
        unwrap(
          await routes.all(
            {
              ...(filter ? { filter: JSON.stringify(filter) } : {}),
              sort: spec
                .map(({ field, dir }) => (dir === "desc" ? `-${field}` : field))
                .join(","),
              limit: MINE_PAGE_SIZE,
              offset,
            },
            signal,
          ),
        ),
      (page) => serverPage(page),
      signal,
    );
    return fromCopyIf(
      {
        tasks: uniqueById(pages.flatMap((page) => page.data as MineTask[])),
        total: listTotal(pages.length > 0 ? pages : [latest], latest),
        ...(latest.groups
          ? {
              groupTotals: {
                groupBy: "due",
                counts: groupCounts(latest.groups, pages, latest),
              },
            }
          : {}),
      },
      pages,
    );
  };
}

export const searchMineTasks = allTasksLoader(MINE_ROUTES);

// NOTE: the server's group counts, from the latest page, and what the offline queue changed on every
// page read (Codex r40 on #438).
function groupCounts<T extends Record<string, number>>(
  groups: T,
  pages: readonly unknown[],
  latest: unknown,
): T {
  const out: Record<string, number> = { ...groups };
  for (const [group, delta] of Object.entries(offlineGroups(latest)))
    if (typeof out[group] === "number") out[group] -= delta;
  for (const page of pages)
    for (const [group, delta] of Object.entries(offlineGroups(page)))
      if (typeof out[group] === "number") out[group] += delta;
  return out as T;
}

// NOTE: the order the board's sort asks of a view. "Manual" is each project's order, which the
// views do not default to, so it is asked for by name; "Due date, soonest first", the scopes' own
// default, is the view's own order (due date, then start date, then priority), so it asks for
// nothing and the scope reads exactly as the view does.
function viewSortParam(sort: SortSpec[] | undefined): string | undefined {
  if (sort === undefined) return "sortOrder";
  const [only] = sort;
  if (sort.length === 1 && only?.field === "dueAt" && only.dir === "asc")
    return undefined;
  return sort
    .map(({ field, dir }) => (dir === "desc" ? `-${field}` : field))
    .join(",");
}

function viewQuery(
  filter: FilterNode | undefined,
  sort: SortSpec[] | undefined,
) {
  const order = viewSortParam(sort);
  return {
    ...(filter ? { filter: JSON.stringify(filter) } : {}),
    ...(order ? { sort: order } : {}),
    flat: "true" as const,
  };
}

export type ScopeTask = Task & { reason: TaskReason };

// NOTE: the board's loader for Today: `GET /views/mine/today`, the Today view narrowed by the
// board's search and ordered by its sort, flattened with each task's section: the API's overdue and
// today buckets are the Today section, the overdue tasks first and marked (fazer-ai/projects#220),
// and its size is the two buckets' counts together. Which bucket a task is in, why, and how many each holds,
// stay the API's.
// NOTE: read page after page, each a slice of the three buckets together in the sort's order
// (fazer-ai/projects#106: a bucket used to stop at 200), and put back together bucket by bucket.
export function todayTasksLoader(routes: TaskViewRoutes): BoardLoad {
  return (filter, sort, signal) => readToday(routes, filter, sort, signal);
}

export const searchTodayTasks = todayTasksLoader(MINE_ROUTES);

async function readToday(
  routes: TaskViewRoutes,
  filter: FilterNode | undefined,
  sort: SortSpec[] | undefined,
  signal?: AbortSignal,
): Promise<BoardTasks> {
  const { pages, latest } = await readAllPages(
    async (offset) =>
      unwrap(
        await routes.today(
          { ...viewQuery(filter, sort), limit: MINE_PAGE_SIZE, offset },
          signal,
        ),
      ),
    (page) => ({
      count: page.order?.length ?? 0,
      total: (page.total ?? 0) - offlineShift(page),
    }),
    signal,
  );
  const sections = [
    { from: "overdue", bucket: "today", overdue: true },
    { from: "today", bucket: "today", overdue: false },
    { from: "inProgress", bucket: "inProgress", overdue: false },
  ] as const;
  const tasks = uniqueById(
    sections.flatMap(({ from, bucket, overdue }) =>
      pages.flatMap((page) =>
        page[from].map((task) => ({ ...task, bucket, overdue }) as ScopeTask),
      ),
    ),
  );
  // NOTE: the last page's counts, with what the offline queue changed of them on every page in place
  // of its own (Codex r93 on #438).
  const counted = (section: "overdue" | "today" | "inProgress") =>
    latest.counts[section] -
    (offlineSections(latest)[section] ?? 0) +
    pages.reduce((sum, page) => sum + (offlineSections(page)[section] ?? 0), 0);
  const counts = {
    overdue: counted("overdue"),
    today: counted("today"),
    inProgress: counted("inProgress"),
  };
  return fromCopyIf(
    {
      tasks,
      // NOTE: the server's total, and the rows the offline queue added or took out (Codex r36 on #438).
      total:
        latest.total === undefined
          ? tasks.length
          : latest.total -
            offlineShift(latest) +
            pages.reduce((sum, page) => sum + offlineShift(page), 0),
      groupTotals: {
        groupBy: "bucket",
        // NOTE: the two buckets this section lists. `todayTotal` also holds what waits on my review
        // (fazer-ai/projects#259), which Today shows in a section of its own.
        counts: {
          today: counts.overdue + counts.today,
          inProgress: counts.inProgress,
        },
      },
      flatOrder: [...new Set(pages.flatMap((page) => page.order ?? []))],
    },
    pages,
  );
}

// NOTE: the board's loader for Next 7 days: `GET /views/mine/upcoming` the same way, each task with
// the day the API put it under; every day of the window is a group, in order, empty or not.
// NOTE: page after page of the days' tasks together (fazer-ai/projects#106: they used to stop at
// 500), each page's days put back together date by date.
export function upcomingTasksLoader(routes: TaskViewRoutes): BoardLoad {
  return (filter, sort, signal) => readUpcoming(routes, filter, sort, signal);
}

export const searchUpcomingTasks = upcomingTasksLoader(MINE_ROUTES);

async function readUpcoming(
  routes: TaskViewRoutes,
  filter: FilterNode | undefined,
  sort: SortSpec[] | undefined,
  signal?: AbortSignal,
): Promise<BoardTasks> {
  const { pages, latest } = await readAllPages(
    async (offset) =>
      unwrap(
        await routes.upcoming(
          { ...viewQuery(filter, sort), limit: MINE_PAGE_SIZE, offset },
          signal,
        ),
      ),
    (page) => ({
      count: page.order?.length ?? 0,
      total: page.total - offlineShift(page),
    }),
    signal,
  );
  const days = (pages[0]?.days ?? []).map((day) => day.date);
  // NOTE: with a sort the pages are in it, day by day, and put together they still are. Without one
  // a day's own order is not the paging order (see `upcomingDayOrder`), so each day is sorted again.
  const byView = viewSortParam(sort) === undefined;
  const tasks = uniqueById(
    days.flatMap((date) => {
      const day = pages.flatMap((page) =>
        (page.days.find((each) => each.date === date)?.tasks ?? []).map(
          (task) => ({ ...task, day: date }) as ScopeTask,
        ),
      );
      return byView ? day.sort(upcomingDayOrder) : day;
    }),
  );
  return fromCopyIf(
    {
      tasks,
      total:
        latest.total -
        offlineShift(latest) +
        pages.reduce((sum, page) => sum + offlineShift(page), 0),
      groupTotals: {
        groupBy: "day",
        counts: Object.fromEntries(
          days.map((date) => [
            date,
            tasks.filter((task) => (task as { day?: string }).day === date)
              .length,
          ]),
        ),
      },
      flatOrder: [...new Set(pages.flatMap((page) => page.order ?? []))],
    },
    pages,
  );
}
