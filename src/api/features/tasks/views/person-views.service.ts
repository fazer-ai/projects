import type { Prisma } from "@/../generated/prisma/client";
import type { StatusCategory } from "@/../generated/prisma/enums";
import {
  agentIdsOf,
  getPeopleByHandles,
  getPersonByHandle,
  type PersonProfile,
} from "@/api/features/core/principals/principals.service";
import type { FilterContext } from "@/api/features/tasks/tasks/tasks.filter";
import {
  findTaskPage,
  type TaskDetail,
} from "@/api/features/tasks/tasks/tasks.service";
import {
  compileOrRefuse,
  type MineView,
  mineView,
  type SearchPage,
  type TodayView,
  todayView,
  type UpcomingView,
  upcomingView,
  VIEW_ORDER,
  type ViewNarrowing,
} from "@/api/features/tasks/views/views.service";
import { numbersOfIds } from "@/api/lib/entity-numbers";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { formatInstant, resolveDateValue } from "@/shared/dates";
import type { FilterNode, SortSpec } from "@/shared/filter-dsl";
import {
  assignedToFilter,
  completedFilter,
  completedSince,
  myTasksFilter,
  overdueFilter,
  todayBucketFilter,
  todayTotalFilter,
  UPCOMING_DEFAULT_DAYS,
  upcomingFilter,
} from "@/shared/view-filters";

// NOTE: A person's page (fazer-ai/projects#248): the My tasks views with "mine" swapped for "assigned
// to this person" (`whose`), and nothing else changed. Two people are involved and they never mix:
// `whose` says which tasks are asked for, and `ctx.viewer`, the CALLER, says which of them exist at
// all, through the same `taskVisibleWhere` every list and counter compiles with. So a task in the
// person's Personal project, or in a private project the caller is not in, is in no list and in no
// number here, exactly as it is in no search of the caller's. Access is inherited down the tree
// (fazer-ai/projects#204) and this file holds no rule of its own about it: a sub-project that
// inherits from a private branch, or is restricted to its own people, is read by `visibleWhere`
// like any other. "Today" is the caller's day too: the views read every date in the caller's zone,
// as everywhere else.

export interface PersonScope {
  person: PersonProfile;
  whose: FilterNode;
  includeAgents: boolean;
  // NOTE: who `whose` names: the person, then their agents when included. Published with the
  // counters so a client can write the same filter itself (a search, a saved view).
  assigneeIds: string[];
}

// NOTE: The person's own tasks, and their agents' only when asked for. An agent has no agents, so
// for one the switch changes nothing and is reported as off.
export async function personScope(
  handle: string,
  orgId: bigint,
  includeAgents = false,
): Promise<PersonScope> {
  const person = await getPersonByHandle(handle, undefined, orgId);
  const withAgents = includeAgents && person.kind === "HUMAN";
  const agents = withAgents ? await agentIdsOf(person.id) : [];
  const assigneeIds = [person.id, ...agents].map((id) => id.toString());
  return {
    person,
    whose: assignedToFilter(assigneeIds),
    includeAgents: withAgents,
    assigneeIds,
  };
}

export function personAllView(
  ctx: FilterContext,
  whose: FilterNode,
  params: {
    filter?: FilterNode;
    sort?: SortSpec[];
    limit: number;
    offset: number;
  },
): Promise<MineView> {
  return mineView(ctx, { ...params, whose });
}

export function personTodayView(
  ctx: FilterContext,
  whose: FilterNode,
  narrowing: Omit<ViewNarrowing, "whose"> = {},
): Promise<TodayView> {
  return todayView(ctx, { ...narrowing, whose });
}

export function personUpcomingView(
  ctx: FilterContext,
  whose: FilterNode,
  narrowing: Omit<ViewNarrowing, "whose"> = {},
): Promise<UpcomingView> {
  return upcomingView(ctx, UPCOMING_DEFAULT_DAYS, { ...narrowing, whose });
}

// NOTE: a list's own filter with the caller's ANDed to it, as the views narrow theirs.
const narrowed = (view: FilterNode, filter: FilterNode | undefined) =>
  filter ? { and: [view, filter] } : view;

// NOTE: What the person finished in the last days, newest first: the page a follow-up reads to see
// what was delivered. Two kinds of delivery (fazer-ai/projects#253): a task closed for good (`doneAt`
// in the window), and each completion of a recurring task that rolled to its next date, which stays
// open and leaves only its `task_completions` row behind. Both follow ONE rule of whose it is: the
// task is assigned to the person (`whose`), whoever pressed complete, as a plain task already was;
// and both are read through the caller's visibility, so a completion of a task the caller cannot see
// is in no row and no number. The completion that ENDED a series is not a roll (`nextDueAt` null):
// it closed the task, which is already listed by its `doneAt`, so it is not counted twice.
export interface CompletedTask extends TaskDetail {
  // NOTE: when this delivery happened: `doneAt` for a task closed for good, the completion's own
  // `completedAt` for a roll. The same task can be listed once per roll in the window.
  completedAt: string;
  // NOTE: the `task_completions` row of a roll, null for a task closed for good.
  completionId: string | null;
}

export interface CompletedPage extends Omit<SearchPage, "data"> {
  data: CompletedTask[];
}

interface CompletedWheres {
  closed: Prisma.TaskWhereInput;
  rolls: Prisma.TaskCompletionWhereInput;
  resolved: Record<string, string>;
}

async function completedWheres(
  ctx: FilterContext,
  whose: FilterNode,
  filter: FilterNode | undefined,
  tx: TransactionClient,
): Promise<CompletedWheres> {
  const [closed, owned] = await Promise.all([
    compileOrRefuse(narrowed(completedFilter(whose), filter), ctx, tx),
    compileOrRefuse(narrowed(whose, filter), ctx, tx),
  ]);
  const since = resolveDateValue(completedSince(), ctx)?.date as Date;
  return {
    closed: closed.where,
    rolls: {
      completedAt: { gte: since },
      nextDueAt: { not: null },
      task: owned.where,
    },
    resolved: closed.resolved,
  };
}

interface Delivery {
  taskId: bigint;
  at: Date;
  completionId: bigint | null;
}

// NOTE: newest first; on the same instant the newer task, then the newer completion, so a page
// boundary never moves between two reads of the same data.
function byNewest(a: Delivery, b: Delivery): number {
  const at = b.at.getTime() - a.at.getTime();
  if (at !== 0) return at;
  if (a.taskId !== b.taskId) return a.taskId > b.taskId ? -1 : 1;
  const ac = a.completionId ?? -1n;
  const bc = b.completionId ?? -1n;
  return ac === bc ? 0 : ac > bc ? -1 : 1;
}

// NOTE: The two kinds are merged here and paged as one list. Each side is a week of one person's
// deliveries, read as ids and dates only; the details are read for the page alone.
export async function personCompletedView(
  ctx: FilterContext,
  whose: FilterNode,
  page: { limit: number; offset: number },
  filter?: FilterNode,
): Promise<CompletedPage> {
  const { resolved, data, total } = await prisma.$transaction(
    async (tx) => {
      const wheres = await completedWheres(ctx, whose, filter, tx);
      const [closed, rolls] = await Promise.all([
        tx.task.findMany({
          where: wheres.closed,
          select: { id: true, doneAt: true },
        }),
        tx.taskCompletion.findMany({
          where: wheres.rolls,
          select: { id: true, taskId: true, completedAt: true },
        }),
      ]);
      const deliveries: Delivery[] = [
        ...closed.map((row) => ({
          taskId: row.id,
          at: row.doneAt as Date,
          completionId: null,
        })),
        ...rolls.map((row) => ({
          taskId: row.taskId,
          at: row.completedAt,
          completionId: row.id,
        })),
      ].sort(byNewest);
      const slice = deliveries.slice(page.offset, page.offset + page.limit);
      const ids = [...new Set(slice.map((entry) => entry.taskId))];
      const { data: details } = await findTaskPage(
        ctx.viewer,
        { id: { in: ids } },
        { orderBy: [{ id: "desc" }], skip: 0, take: ids.length },
        tx,
      );
      // NOTE: the details name their tasks by number, the wire's id (S4b).
      const numbers = await numbersOfIds("task", ids, tx);
      const byNumber = new Map(details.map((task) => [task.id, task]));
      const data = slice.flatMap((entry) => {
        const task = byNumber.get(numbers.get(entry.taskId)?.toString() ?? "");
        return task
          ? [
              {
                ...task,
                completedAt: entry.at.toISOString(),
                completionId: entry.completionId?.toString() ?? null,
              },
            ]
          : [];
      });
      return { resolved: wheres.resolved, data, total: deliveries.length };
    },
    { isolationLevel: "RepeatableRead" },
  );
  return {
    data,
    total,
    limit: page.limit,
    offset: page.offset,
    meta: { resolved, tz: ctx.timeZone },
  };
}

// NOTE: The numbers on the page's tabs, each a COUNT over the very filter its list compiles, in one
// snapshot: `todayTotal` is Today (overdue + today), `upcoming` the next 7 days, `all` every open
// task and `completed` the last days' deliveries. `filter` narrows every one of them as it narrows
// the lists (a search typed on the page), so a number never stands beside a list it does not count:
// with a search that matches nothing the reader can see, every one is 0.
export interface PersonCounts {
  overdue: number;
  today: number;
  todayTotal: number;
  upcoming: number;
  all: number;
  completed: number;
}

export async function personCountsView(
  ctx: FilterContext,
  whose: FilterNode,
  filter?: FilterNode,
): Promise<PersonCounts> {
  const [overdue, today, todayTotal, upcoming, all, completed] =
    await prisma.$transaction(
      async (tx) => {
        const compiled = await Promise.all(
          [
            overdueFilter(whose),
            todayBucketFilter(whose),
            todayTotalFilter(whose),
            upcomingFilter(UPCOMING_DEFAULT_DAYS, whose),
            myTasksFilter(whose),
          ].map((view) => compileOrRefuse(narrowed(view, filter), ctx, tx)),
        );
        const completed = await completedWheres(ctx, whose, filter, tx);
        // NOTE: Completed's list is two kinds of delivery merged (see `personCompletedView`), so
        // its number is the sum of both counts.
        const [closed, rolls, ...open] = await Promise.all([
          tx.task.count({ where: completed.closed }),
          tx.taskCompletion.count({ where: completed.rolls }),
          ...compiled.map(({ where }) => tx.task.count({ where })),
        ]);
        return [...open, (closed ?? 0) + (rolls ?? 0)];
      },
      { isolationLevel: "RepeatableRead" },
    );
  return {
    overdue: overdue ?? 0,
    today: today ?? 0,
    todayTotal: todayTotal ?? 0,
    upcoming: upcoming ?? 0,
    all: all ?? 0,
    completed: completed ?? 0,
  };
}

// NOTE: fazer-ai/projects#870. Today of many people in one read, for a client that shows a number by
// each of them (the collab's desks). Each entry is `personTodayView`'s overdue and today buckets for
// that handle, same filters and same order: the counts are of the whole buckets, and only the first
// tasks are listed. The number of queries does not depend on how many handles are asked.
export const PEOPLE_TODAY_MAX_HANDLES = 50;
export const PEOPLE_TODAY_LISTED = 10;

const PEOPLE_TODAY_TASK = {
  id: true,
  number: true,
  title: true,
  dueAt: true,
  startAt: true,
  allDay: true,
  timezone: true,
  project: { select: { number: true, title: true } },
  status: { select: { name: true, category: true } },
} as const;

export interface PeopleTodayTask {
  id: string;
  title: string;
  project: { id: string; title: string };
  dueAt: string | null;
  startAt: string | null;
  allDay: boolean;
  // NOTE: the task's own, whose offset its dates carry: a whole day is noon there, so its day is only
  // read right with it (docs/data-model.md).
  timezone: string;
  status: { name: string; category: StatusCategory };
}

export interface PeopleTodayEntry {
  // NOTE: as it was asked, so a client matches its own list.
  handle: string;
  person: { id: string; handle: string; name: string | null } | null;
  counts: { overdue: number; today: number; todayTotal: number } | null;
  overdue: PeopleTodayTask[];
  today: PeopleTodayTask[];
}

export async function peopleTodayView(
  ctx: FilterContext,
  handles: readonly string[],
): Promise<{ data: PeopleTodayEntry[]; meta: { tz: string } }> {
  const people = await getPeopleByHandles(handles, ctx.viewer.orgId);
  const ids = [
    ...new Set(people.flatMap((person) => (person ? [person.id] : []))),
  ];
  const { late, due, tasks } = await prisma.$transaction(
    async (tx) => {
      const whose = assignedToFilter(ids.map(String));
      // NOTE: every task of the bucket by id alone, in the view's order, split by assignee.
      const bucketOf = async (filter: FilterNode) => {
        const mine = new Map(ids.map((id): [bigint, bigint[]] => [id, []]));
        const { where } = await compileOrRefuse(filter, ctx, tx);
        const rows = await tx.task.findMany({
          where,
          orderBy: VIEW_ORDER,
          select: {
            id: true,
            assignees: {
              where: { userId: { in: ids } },
              select: { userId: true },
            },
          },
        });
        for (const row of rows)
          for (const { userId } of row.assignees)
            mine.get(userId)?.push(row.id);
        return mine;
      };
      const [late, due] = await Promise.all([
        bucketOf(overdueFilter(whose)),
        bucketOf(todayBucketFilter(whose)),
      ]);
      const listed = ids.flatMap((id) =>
        [...(late.get(id) ?? []), ...(due.get(id) ?? [])].slice(
          0,
          PEOPLE_TODAY_LISTED,
        ),
      );
      const rows = await tx.task.findMany({
        where: { id: { in: [...new Set(listed)] } },
        select: PEOPLE_TODAY_TASK,
      });
      return { late, due, tasks: new Map(rows.map((row) => [row.id, row])) };
    },
    { isolationLevel: "RepeatableRead" },
  );
  const listed = (taskIds: bigint[]): PeopleTodayTask[] =>
    taskIds.flatMap((id) => {
      const task = tasks.get(id);
      return task
        ? [
            {
              id: task.number.toString(),
              title: task.title,
              project: {
                id: task.project.number.toString(),
                title: task.project.title,
              },
              dueAt: task.dueAt && formatInstant(task.dueAt, task.timezone),
              startAt:
                task.startAt && formatInstant(task.startAt, task.timezone),
              allDay: task.allDay,
              timezone: task.timezone,
              status: task.status,
            },
          ]
        : [];
    });
  const data = handles.map((handle, at): PeopleTodayEntry => {
    const person = people[at];
    if (!person)
      return { handle, person: null, counts: null, overdue: [], today: [] };
    const overdue = late.get(person.id) ?? [];
    const today = due.get(person.id) ?? [];
    const first = overdue.slice(0, PEOPLE_TODAY_LISTED);
    return {
      handle,
      person: {
        id: person.id.toString(),
        handle: person.handle,
        name: person.name,
      },
      counts: {
        overdue: overdue.length,
        today: today.length,
        todayTotal: overdue.length + today.length,
      },
      overdue: listed(first),
      today: listed(today.slice(0, PEOPLE_TODAY_LISTED - first.length)),
    };
  });
  return { data, meta: { tz: ctx.timeZone } };
}
