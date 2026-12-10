import { api, json } from "./principals";
import { type Headers, okJson, type Task } from "./tasks";

// NOTE: Shared fixtures for the search, views and saved-views files. The clock module is imported
// dynamically so a checkout without it (the base branch of the red proof) fails test by test, on
// the routes, instead of failing the whole file at import.

export type Reason = "due" | "start" | "status";
export type ViewTask = Task & { reason: Reason };

export interface SearchPage {
  data: Task[];
  total: number;
  limit: number;
  offset: number;
  meta: { resolved: Record<string, string>; tz: string };
}

export interface TodayView {
  overdue: ViewTask[];
  today: ViewTask[];
  inProgress: ViewTask[];
  counts: {
    overdue: number;
    today: number;
    todayTotal: number;
    inProgress: number;
    awaitingReview: number;
    waiting: number;
  };
}

export interface UpcomingView {
  days: Array<{ date: string; tasks: ViewTask[] }>;
  total: number;
}

export interface Counts {
  overdue: number;
  today: number;
  todayTotal: number;
  inProgress: number;
  upcoming: number;
  mine: number;
  noDate: number;
  awaitingReview: number;
  waitingOnOthers: number;
}

type Clock = { now: () => Temporal.Instant };
const clockModule = (await import("@/api/lib/clock").catch(() => null)) as {
  clock: Clock;
} | null;
const realNow = clockModule?.clock.now;

export function pinClock(iso: string): void {
  if (!clockModule) return;
  const instant = Temporal.Instant.from(iso);
  clockModule.clock.now = () => instant;
}

export function releaseClock(): void {
  if (clockModule && realNow) clockModule.clock.now = realNow;
}

export const search = (headers: Headers, body: unknown) =>
  json("/api/v1/tasks/search", "POST", body, headers);

export async function searchOk(
  headers: Headers,
  body: unknown,
): Promise<SearchPage> {
  return okJson<SearchPage>(await search(headers, body));
}

export const view = (headers: Headers, name: string, query = "") =>
  api(`/api/v1/views/${name}${query}`, { headers });

export async function viewOk<T>(
  headers: Headers,
  name: string,
  query = "",
): Promise<T> {
  return okJson<T>(await view(headers, name, query));
}

export const titles = (list: Array<{ title: string }>) =>
  list.map((task) => task.title).sort();

// NOTE: "Mine" as issue #8 defines it for the views: assigned to me, or created by me and assigned
// to nobody. Written out here the way docs/api.md documents it.
export const MINE = {
  or: [
    { field: "assignee", op: "eq", value: "me" },
    {
      and: [
        { field: "creator", op: "eq", value: "me" },
        { field: "assignee", op: "empty" },
      ],
    },
  ],
};
export const OPEN = { field: "done", op: "eq", value: false };
// NOTE: fazer-ai/projects#225: every personal view leaves out the tasks of an archived project.
export const ACTIVE = { field: "projectArchived", op: "eq", value: false };
export const UNDATED_FILTER = {
  and: [
    OPEN,
    MINE,
    ACTIVE,
    { field: "dueAt", op: "empty" },
    { field: "startAt", op: "empty" },
  ],
};
export const TODAY_FILTER = {
  and: [
    OPEN,
    MINE,
    ACTIVE,
    {
      or: [
        { field: "dueAt", op: "lt", value: "tomorrow" },
        { field: "startAt", op: "lt", value: "tomorrow" },
        { field: "statusCategory", op: "eq", value: "IN_PROGRESS" },
      ],
    },
  ],
};
