// The personal views (My tasks, Today, Upcoming) written as filters of the DSL itself, so a view,
// its counter and a search (or a saved view) with the same filter are the same query by
// construction. The API compiles them in `tasks.filter.ts`; the client can save them as they are.
//
// "Mine" is what issue #8 defines for the views: assigned to me, or created by me or one of my
// agents and assigned to nobody (`creator eq me` covers the agents, see `tasks.filter.ts`). "Open"
// is `done eq false`: not completed and not cancelled. Every personal view also leaves out the tasks
// of an archived project (`activeProjectFilter`, fazer-ai/projects#225).

import { FILTER_MAX_LIST, type FilterNode } from "@/shared/filter-dsl";
import { type TaskDayZone, taskDay } from "@/shared/task-day";

export const UPCOMING_DEFAULT_DAYS = 7;
export const UPCOMING_MAX_DAYS = 60;

export function openFilter(): FilterNode {
  return { field: "done", op: "eq", value: false };
}

export function mineFilter(): FilterNode {
  return {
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
}

// NOTE: fazer-ai/projects#225: archiving a project takes its tasks out of every personal view (My
// tasks, Today, Upcoming) and their counters, and unarchiving puts
// them back. It reads the task's OWN project only: archiving does not cascade, so a subproject that
// is not archived keeps its tasks in the views even under an archived parent. Not part of `mine`:
// the project board's "mine" quick filter is `mineFilter` alone, and an archived project's board
// still lists its tasks.
export function activeProjectFilter(): FilterNode {
  return { field: "projectArchived", op: "eq", value: false };
}

// NOTE: Whose tasks a person's page lists (fazer-ai/projects#248): the ones assigned to that person,
// and to their agents when asked for. Unlike "mine", a task they created with nobody assigned is not
// theirs here. Every view below takes it as `whose` in place of `mineFilter()`, so a person's Today
// is My tasks' Today with one part swapped, never a second set of rules.
//
// NOTE: a list in the DSL holds at most `FILTER_MAX_LIST` values, and a person may own more agents
// than that (nothing caps how many, and deactivated ones count): past it the ids go in an `or` of
// lists of that size, the same question in a filter that validates. The page sends this filter
// back to the API as the board's, so with a single longer list its Today, Next 7 days and All
// answered 422 while the counters, compiled on the server, loaded (Codex r9 on #252).
export function assignedToFilter(userIds: readonly string[]): FilterNode {
  const list = (ids: readonly string[]): FilterNode => ({
    field: "assignee",
    op: "in",
    value: [...ids],
  });
  if (userIds.length <= FILTER_MAX_LIST) return list(userIds);
  const lists: FilterNode[] = [];
  for (let at = 0; at < userIds.length; at += FILTER_MAX_LIST) {
    lists.push(list(userIds.slice(at, at + FILTER_MAX_LIST)));
  }
  return { or: lists };
}

export const COMPLETED_DAYS = 7;

// NOTE: What a person finished lately: completed (a cancelled task has no `doneAt`) since the start
// of the day `days` days ago in the caller's zone, so today and the `days` whole days before it.
// It does not carry `activeProjectFilter`: it is the record of what was delivered, and a delivery
// stays one when its project is archived (the open lists of the same page do drop it).
export function completedFilter(
  whose: FilterNode,
  days = COMPLETED_DAYS,
): FilterNode {
  return {
    and: [whose, { field: "doneAt", op: "gte", value: completedSince(days) }],
  };
}

// NOTE: where that window starts, as a filter date. The completions of a recurring task
// (fazer-ai/projects#253) are read against the same instant, resolved from this same value.
export function completedSince(days = COMPLETED_DAYS): string {
  return `today-${days}d`;
}

// NOTE: fazer-ai/projects#259: a task with an open review request is waiting on someone, not on its
// assignee, so it leaves Today (the three buckets and `todayTotal`) and nothing else: My tasks, Next
// 7 days and every project list keep it where it is, marked.
export function notInReviewFilter(): FilterNode {
  return { field: "reviewer", op: "empty" };
}

const dueBefore = (value: string): FilterNode => ({
  field: "dueAt",
  op: "lt",
  value,
});
const startBefore = (value: string): FilterNode => ({
  field: "startAt",
  op: "lt",
  value,
});
const inProgress = (): FilterNode => ({
  field: "statusCategory",
  op: "eq",
  value: "IN_PROGRESS",
});

// NOTE: What "today" means, in one place (fazer-ai/projects#209): not overdue, and due or started
// by the end of today. A task that started on or before today counts even when it is due later, or
// has no due date at all. It is the Today view's `today` bucket, the part of Today that is not
// overdue; Today as a whole is `todayTotalCondition` (fazer-ai/projects#220).
export function todayCondition(): FilterNode {
  return {
    and: [
      { not: dueBefore("today") },
      { or: [dueBefore("tomorrow"), startBefore("tomorrow")] },
    ],
  };
}

// NOTE: The same rule read on one task, against the caller's `today` (a `YYYY-MM-DD` in `timeZone`),
// each date read as the day it means (`taskDay`, fazer-ai/projects#231); for a task already on a
// page whose group has to agree with the counts.
export function isTodayTask(
  task: TaskDayZone & { dueAt: string | null; startAt: string | null },
  today: string,
  timeZone: string,
): boolean {
  const due = task.dueAt === null ? null : taskDay(task.dueAt, task, timeZone);
  const start =
    task.startAt === null ? null : taskDay(task.startAt, task, timeZone);
  if (due !== null && due < today) return false;
  return (due !== null && due <= today) || (start !== null && start <= today);
}

// NOTE: What the word "Today" counts everywhere (fazer-ai/projects#220): overdue OR `todayCondition`,
// which reduces to due or started by the end of today. The sidebar, the Today tab's title, My tasks'
// today group, the Today page's Today section and `todayTotal` in the counters
// are all this one set. In progress by the status alone is not part of it: it is the Today page's
// own section, with its own number.
export function todayTotalCondition(): FilterNode {
  return { or: [dueBefore("tomorrow"), startBefore("tomorrow")] };
}

export function todayTotalFilter(whose = mineFilter()): FilterNode {
  return {
    and: [
      openFilter(),
      whose,
      activeProjectFilter(),
      notInReviewFilter(),
      todayTotalCondition(),
    ],
  };
}

// NOTE: Today, the three buckets together: open, mine, and due or started by the end of today, or
// in progress.
export function todayFilter(whose = mineFilter()): FilterNode {
  return {
    and: [
      openFilter(),
      whose,
      activeProjectFilter(),
      notInReviewFilter(),
      {
        or: [dueBefore("tomorrow"), startBefore("tomorrow"), inProgress()],
      },
    ],
  };
}

// NOTE: The buckets partition `todayFilter`, in this order of priority: overdue (due before today),
// then today (due or started by the end of today), then in progress (by the status alone). Each is
// the previous ones negated, so a task lands in exactly one.
export function overdueFilter(whose = mineFilter()): FilterNode {
  return {
    and: [
      openFilter(),
      whose,
      activeProjectFilter(),
      notInReviewFilter(),
      dueBefore("today"),
    ],
  };
}

export function todayBucketFilter(whose = mineFilter()): FilterNode {
  return {
    and: [
      openFilter(),
      whose,
      activeProjectFilter(),
      notInReviewFilter(),
      todayCondition(),
    ],
  };
}

export function inProgressFilter(whose = mineFilter()): FilterNode {
  return {
    and: [
      openFilter(),
      whose,
      activeProjectFilter(),
      notInReviewFilter(),
      inProgress(),
      { not: dueBefore("tomorrow") },
      { not: startBefore("tomorrow") },
    ],
  };
}

// NOTE: What is not overdue and not today yet: neither date falls before tomorrow. A task is in
// exactly one of overdue, today and this (fazer-ai/projects#216).
export function notYetCondition(): FilterNode {
  return {
    and: [{ not: dueBefore("tomorrow") }, { not: startBefore("tomorrow") }],
  };
}

// NOTE: `[tomorrow, tomorrow + days)` by the due OR the start date, and not overdue or today: a
// task that started and is due on Sunday is in Today, not on Sunday too (fazer-ai/projects#216).
export function upcomingCondition(days = UPCOMING_DEFAULT_DAYS): FilterNode {
  const end = `tomorrow+${days}d`;
  const within = (field: "dueAt" | "startAt"): FilterNode => ({
    and: [
      { field, op: "gte", value: "tomorrow" },
      { field, op: "lt", value: end },
    ],
  });
  return {
    and: [notYetCondition(), { or: [within("dueAt"), within("startAt")] }],
  };
}

export function upcomingFilter(
  days = UPCOMING_DEFAULT_DAYS,
  whose = mineFilter(),
): FilterNode {
  return {
    and: [openFilter(), whose, activeProjectFilter(), upcomingCondition(days)],
  };
}

// NOTE: Upcoming's own order inside a day, when no sort is asked for: by the date that put the task
// under that day (its `reason`: the due date or the start date, the earliest of them in the window),
// then by id. It is not the order the view pages in (due date, then start date, then priority), so a
// client that reads the view page after page sorts each day's tasks by this again
// (fazer-ai/projects#106).
export function upcomingDayOrder(
  a: UpcomingDayTask,
  b: UpcomingDayTask,
): number {
  const at = (task: UpcomingDayTask) =>
    new Date(
      (task.reason === "due" ? task.dueAt : task.startAt) ?? 0,
    ).getTime();
  return at(a) - at(b) || byId(a.id, b.id);
}

// NOTE: a task created offline has a temporary id, not a number: it goes after the server's, which
// it was made after, and two of them by their ids (fazer-ai/projects#434, Codex r86 on #438).
function byId(a: string, b: string): number {
  const numeric = (id: string) => /^\d+$/.test(id);
  if (numeric(a) && numeric(b)) {
    const id = BigInt(a) - BigInt(b);
    return id < 0n ? -1 : id > 0n ? 1 : 0;
  }
  if (numeric(a) !== numeric(b)) return numeric(a) ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface UpcomingDayTask {
  id: string;
  reason: "due" | "start" | "status";
  dueAt: string | null;
  startAt: string | null;
}

// NOTE: My tasks (fazer-ai/projects#84): every open task of mine, dated or not.
export function myTasksFilter(whose = mineFilter()): FilterNode {
  return { and: [openFilter(), whose, activeProjectFilter()] };
}

// NOTE: The groups My tasks opens with, in the caller's zone. They partition `myTasksFilter`, and
// each is the view of the same name: today is `todayTotalCondition`, overdue included (listed first,
// fazer-ai/projects#220); next7 is `upcomingCondition`, the Next 7 days view itself, a due or start
// date in the window and neither overdue nor today (fazer-ai/projects#216); later is due after the
// window and noDate has no due date, both with no start before the end of the window (so noDate holds
// a task that starts after it, shown on the web as No due date with its start). A task in progress by its
// status alone is in the Today page's In progress section AND in one of next7, later or noDate here,
// by its dates: that overlap is by design, the groups go by dates only.
export const DUE_GROUPS = ["today", "next7", "later", "noDate"] as const;
export type DueGroup = (typeof DUE_GROUPS)[number];

export const NEXT7_END = `tomorrow+${UPCOMING_DEFAULT_DAYS}d`;

export function dueGroupFilter(
  group: DueGroup,
  whose = mineFilter(),
): FilterNode {
  const due = (op: "lt" | "gte", value: string): FilterNode => ({
    field: "dueAt",
    op,
    value,
  });
  const startsLater: FilterNode = {
    not: { field: "startAt", op: "lt", value: NEXT7_END },
  };
  const within: Record<DueGroup, FilterNode[]> = {
    today: [todayTotalCondition()],
    next7: [upcomingCondition()],
    later: [due("gte", NEXT7_END), startsLater],
    noDate: [{ field: "dueAt", op: "empty" }, startsLater],
  };
  return {
    and: [openFilter(), whose, activeProjectFilter(), ...within[group]],
  };
}

// NOTE: fazer-ai/projects#259. The two review lists. "Waiting on me": every open task I can see
// whose review is with me, whatever its dates and whoever it is assigned to; it is a section of
// Today and counts in `todayTotal`. "Waiting on others": the tasks under someone else's review that
// are mine or that I asked about; Today lists them apart and counts none of them. A task whose
// review is with me is never in the second, even when it is also assigned to me.
export function awaitingMyReviewFilter(): FilterNode {
  return {
    and: [
      openFilter(),
      activeProjectFilter(),
      { field: "reviewer", op: "eq", value: "me" },
    ],
  };
}

export function waitingOnOthersFilter(): FilterNode {
  return {
    and: [
      openFilter(),
      activeProjectFilter(),
      { field: "reviewer", op: "notEmpty" },
      { field: "reviewer", op: "neq", value: "me" },
      {
        or: [mineFilter(), { field: "reviewRequester", op: "eq", value: "me" }],
      },
    ],
  };
}
