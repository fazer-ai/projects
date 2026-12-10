import { api } from "@/client/lib/api";
import {
  allTasksLoader,
  type BoardLoad,
  MY_TASKS_BOARD_DEFAULTS,
  MY_TASKS_GROUP_BYS,
  type TaskViewRoutes,
  TODAY_BOARD_DEFAULTS,
  TODAY_GROUP_BYS,
  todayTasksLoader,
  UPCOMING_BOARD_DEFAULTS,
  UPCOMING_GROUP_BYS,
  upcomingTasksLoader,
} from "@/client/lib/myTasks";
import {
  type BoardDefaults,
  boardFilter,
  type GroupBy,
} from "@/client/lib/taskBoard";
import { type Task, unwrap } from "@/client/lib/tasks";
import type { FilterNode } from "@/shared/filter-dsl";

// A person's page (fazer-ai/projects#248): My tasks' three scopes over somebody else's tasks, plus
// what they finished lately. Each scope is its own URL under `/pessoas/:handle`, like My tasks'.
// Which tasks are the person's, which of them the reader may see and how many each scope holds are
// all the API's (`/people/:handle/tasks...`); nothing is filtered or counted here.

export const PERSON_SCOPES = ["today", "upcoming", "all", "completed"] as const;
export type PersonScope = (typeof PERSON_SCOPES)[number];
export type PersonBoardScope = Exclude<PersonScope, "completed">;

// NOTE: the routes as the app registers them, `:handle` and all, in the scopes' order.
export const PERSON_ROUTE_PATHS: Record<PersonScope, string> = {
  today: "/pessoas/:handle",
  upcoming: "/pessoas/:handle/proximos",
  all: "/pessoas/:handle/todas",
  completed: "/pessoas/:handle/concluidas",
};

export function personPath(handle: string, scope: PersonScope = "today") {
  return PERSON_ROUTE_PATHS[scope].replace(
    ":handle",
    encodeURIComponent(handle),
  );
}

// NOTE: the toggle lives in the address (`?agentes=1`), so it goes along from scope to scope with
// the rest of the query string and survives a reload; off is the absence of it.
export const AGENTS_PARAM = "agentes";

export function includesAgents(params: URLSearchParams): boolean {
  return params.get(AGENTS_PARAM) === "1";
}

export const PERSON_SCOPE_BOARDS: Record<
  PersonBoardScope,
  { defaults: BoardDefaults; groupBys: readonly GroupBy[] }
> = {
  today: { defaults: TODAY_BOARD_DEFAULTS, groupBys: TODAY_GROUP_BYS },
  upcoming: { defaults: UPCOMING_BOARD_DEFAULTS, groupBys: UPCOMING_GROUP_BYS },
  all: { defaults: MY_TASKS_BOARD_DEFAULTS, groupBys: MY_TASKS_GROUP_BYS },
};

const agentsQuery = (agents: boolean) =>
  agents ? { agents: "true" as const } : {};

function personRoutes(handle: string, agents: boolean): TaskViewRoutes {
  const tasks = api.api.v1.people({ handle }).tasks;
  return {
    all: (query, signal) =>
      tasks.get({
        fetch: { signal },
        query: { ...query, ...agentsQuery(agents) },
      }),
    today: (query, signal) =>
      tasks.today.get({
        fetch: { signal },
        query: { ...query, ...agentsQuery(agents) },
      }),
    upcoming: (query, signal) =>
      tasks.upcoming.get({
        fetch: { signal },
        query: { ...query, ...agentsQuery(agents) },
      }),
  };
}

// NOTE: My tasks' own loaders, reading the person's routes: the same paging, the same groups.
export function personBoardLoad(
  scope: PersonBoardScope,
  handle: string,
  agents: boolean,
): BoardLoad {
  const routes = personRoutes(handle, agents);
  if (scope === "today") return todayTasksLoader(routes);
  if (scope === "upcoming") return upcomingTasksLoader(routes);
  return allTasksLoader(routes);
}

export async function fetchPerson(handle: string, signal?: AbortSignal) {
  return unwrap(await api.api.v1.people({ handle }).get({ fetch: { signal } }));
}
export type PersonProfile = Awaited<ReturnType<typeof fetchPerson>>;

// NOTE: the page's search as the one filter every list and every counter of the page is narrowed
// by: the text alone, not the board's whole filter, which carries the dates of the scope on screen
// and would empty the other scopes' numbers.
export function personSearchFilter(text: string): FilterNode | undefined {
  return boardFilter(null, { show: "all", mine: false, text });
}

const filterQuery = (filter: FilterNode | undefined) =>
  filter ? { filter: JSON.stringify(filter) } : {};

export async function fetchPersonCounts(
  handle: string,
  agents: boolean,
  signal?: AbortSignal,
  filter?: FilterNode,
) {
  return unwrap(
    await api.api.v1.people({ handle }).tasks.counts.get({
      fetch: { signal },
      query: { ...agentsQuery(agents), ...filterQuery(filter) },
    }),
  );
}
export type PersonCounts = Awaited<
  ReturnType<typeof fetchPersonCounts>
>["counts"];

const COMPLETED_PAGE_SIZE = 200;

// NOTE: a row of Completed (fazer-ai/projects#253): a task closed for good, or one completion of a
// recurring task that rolled on and is still open, so the same task can come once per completion.
// `completedAt` is when that delivery happened; `completionId` names a roll, null for a task closed
// for good.
export type CompletedTask = Task & {
  completedAt: string;
  completionId: string | null;
};

// NOTE: the last days' deliveries are one page: 200 tasks finished in a week is past what the list
// is for, and `total` says when there were more.
export async function fetchPersonCompleted(
  handle: string,
  agents: boolean,
  signal?: AbortSignal,
  filter?: FilterNode,
): Promise<{ tasks: CompletedTask[]; total: number }> {
  const page = unwrap(
    await api.api.v1.people({ handle }).tasks.completed.get({
      fetch: { signal },
      query: {
        limit: COMPLETED_PAGE_SIZE,
        ...agentsQuery(agents),
        ...filterQuery(filter),
      },
    }),
  );
  return { tasks: page.data as CompletedTask[], total: page.total };
}

// NOTE: what a surface already knows about the person it shows (an assignee, a comment's author),
// enough to draw the card at once; the timezone and an agent's owner come from the API.
export interface PersonRef {
  handle: string;
  name: string | null;
  kind?: "HUMAN" | "AGENT";
  avatarUrl?: string | null;
}
