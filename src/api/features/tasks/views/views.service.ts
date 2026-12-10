import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import { openReviewWhere } from "@/api/features/tasks/reviews/reviews.rules";
import {
  type CompiledFilter,
  compileFilter,
  compileSort,
  type FilterContext,
  FilterTooBroadError,
  filterTexts,
  relevanceOrder,
} from "@/api/features/tasks/tasks/tasks.filter";
import {
  findTaskPage,
  TASKS_MAX_LIMIT,
  type TaskDetail,
} from "@/api/features/tasks/tasks/tasks.service";
import type { Principal } from "@/api/lib/auth";
import { clock } from "@/api/lib/clock";
import { numbersOfIds } from "@/api/lib/entity-numbers";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { formatInstant } from "@/shared/dates";
import {
  type FilterError,
  type FilterNode,
  parseSortParam,
  resolveFilterDates,
  type SortSpec,
  validateFilter,
  validateSort,
} from "@/shared/filter-dsl";
import { isValidTimezone } from "@/shared/handles";
import { dayIn, taskDay } from "@/shared/task-day";
import {
  awaitingMyReviewFilter,
  DUE_GROUPS,
  type DueGroup,
  dueGroupFilter,
  inProgressFilter,
  isTodayTask,
  myTasksFilter,
  NEXT7_END,
  overdueFilter,
  todayBucketFilter,
  todayFilter,
  todayTotalFilter,
  UPCOMING_DEFAULT_DAYS,
  upcomingDayOrder,
  upcomingFilter,
  waitingOnOthersFilter,
} from "@/shared/view-filters";

// NOTE: Search and the personal views (My tasks, Today, Upcoming, and the deprecated Inbox), all
// through `compileFilter`: a view's list and
// its counter compile the same DSL filter (see `src/shared/view-filters.ts`), and read in one
// snapshot, so the numbers on the tabs are the lengths of the lists under them.

export type SearchInputCode =
  | FilterError["code"]
  | "invalidTimezone"
  | "invalidJson"
  | "filterTooBroad";

// NOTE: A request whose filter, sort or time zone cannot be read: a 422 that names where, as a JSON
// Pointer into the request (`/filter/and/1`, `/sort/0/field`, `/tz`).
export class SearchInputError extends Error {
  constructor(
    readonly code: SearchInputCode,
    readonly path: string,
    readonly detail: string,
  ) {
    super(detail);
    this.name = "SearchInputError";
  }
}

// NOTE: `compileFilter` throws `FilterTooBroadError` from inside the transaction (a text or
// includeChildren lookup matched more than its bound) once the DB round trip already happened; this
// is the one seam where every caller turns it into the same 422 the rest of a bad filter gets.
export async function compileOrRefuse(
  filter: FilterNode | undefined,
  ctx: FilterContext,
  db: Parameters<typeof compileFilter>[2],
): Promise<CompiledFilter> {
  try {
    return await compileFilter(filter, ctx, db);
  } catch (error) {
    if (error instanceof FilterTooBroadError) {
      throw new SearchInputError("filterTooBroad", "/filter", error.message);
    }
    throw error;
  }
}

async function relevanceOrRefuse(
  compiled: CompiledFilter,
  texts: readonly string[],
  db: TransactionClient,
): Promise<bigint[]> {
  try {
    return await relevanceOrder(compiled.where, texts, compiled.pinned, db);
  } catch (error) {
    if (error instanceof FilterTooBroadError) {
      throw new SearchInputError("filterTooBroad", "/filter", error.message);
    }
    throw error;
  }
}

export function searchContext(
  principal: Principal,
  tz: string | undefined,
): FilterContext {
  const timeZone = tz ?? principal.user.timezone;
  if (!isValidTimezone(timeZone)) {
    throw new SearchInputError(
      "invalidTimezone",
      "/tz",
      `"${timeZone}" is not an IANA time zone`,
    );
  }
  return { viewer: viewerOf(principal), timeZone, now: clock.now() };
}

export function readFilter(
  raw: unknown,
  at = "/filter",
): FilterNode | undefined {
  if (raw === undefined) return undefined;
  const result = validateFilter(raw);
  if (result.ok) return result.filter;
  throw new SearchInputError(
    result.error.code,
    `${at}${result.error.path}`,
    result.error.message,
  );
}

export function readFilterParam(
  raw: string | undefined,
): FilterNode | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SearchInputError(
      "invalidJson",
      "/filter",
      "filter must be the filter as JSON",
    );
  }
  return readFilter(parsed);
}

export function readSort(raw: unknown, at = "/sort"): SortSpec[] | undefined {
  if (raw === undefined) return undefined;
  const result = validateSort(raw);
  if (result.ok) return result.sort;
  throw new SearchInputError(
    "invalidSort",
    `${at}${result.error.path}`,
    result.error.message,
  );
}

export function readSortParam(raw: string | undefined): SortSpec[] | undefined {
  if (raw === undefined) return undefined;
  const result = parseSortParam(raw);
  if (result.ok) return result.sort;
  throw new SearchInputError(
    "invalidSort",
    `/sort${result.error.path}`,
    result.error.message,
  );
}

// NOTE: fazer-ai/projects#582. Whether a filter and sort read as a relevance search: a `text`
// condition and no sort, or `relevance` asked for, which needs a text to rank by. The one check, so a
// saved view cannot store a pair its own tasks would refuse.
export function relevanceOf(
  filter: FilterNode | undefined,
  sort: readonly SortSpec[] | undefined,
): { texts: string[]; relevance: boolean } {
  const texts = filterTexts(filter);
  const relevance =
    sort === undefined || sort.length === 0
      ? texts.length > 0
      : sort[0]?.field === "relevance";
  if (relevance && texts.length === 0) {
    throw new SearchInputError(
      "invalidSort",
      "/sort/0/field",
      "relevance ranks by the filter's text: it needs a text condition",
    );
  }
  return { texts, relevance };
}

export interface SearchPage {
  data: TaskDetail[];
  total: number;
  limit: number;
  offset: number;
  meta: { resolved: Record<string, string>; tz: string };
}

export async function searchTasks(
  ctx: FilterContext,
  params: {
    filter?: FilterNode;
    sort?: SortSpec[];
    limit: number;
    offset: number;
  },
): Promise<SearchPage> {
  const { texts, relevance } = relevanceOf(params.filter, params.sort);
  // NOTE: The filter is compiled INSIDE the same `RepeatableRead` transaction as the page it feeds,
  // not before it: a text or `includeChildren` lookup reads the database too, and run ahead of the
  // transaction it would see a different, earlier snapshot than the rows and the count it filters.
  const { compiled, data, total } = await prisma.$transaction(
    async (tx) => {
      const compiled = await compileOrRefuse(params.filter, ctx, tx);
      if (relevance) {
        const order = await relevanceOrRefuse(compiled, texts, tx);
        const ids = order.slice(params.offset, params.offset + params.limit);
        const page = await findTaskPage(
          ctx.viewer,
          { id: { in: ids } },
          { orderBy: [{ id: "asc" }], skip: 0, take: ids.length },
          tx,
        );
        // NOTE: the page names its tasks by number, the wire's id (S4b), and the order by id.
        const numbers = await numbersOfIds("task", ids, tx);
        const byNumber = new Map(page.data.map((task) => [task.id, task]));
        return {
          compiled,
          data: ids.flatMap(
            (id) => byNumber.get(numbers.get(id)?.toString() ?? "") ?? [],
          ),
          total: order.length,
        };
      }
      const orderBy = compileSort(params.sort);
      if (compiled.pinned.length === 0) {
        const page = await findTaskPage(
          ctx.viewer,
          compiled.where,
          { orderBy, skip: params.offset, take: params.limit },
          tx,
        );
        return { compiled, ...page };
      }
      // NOTE: fazer-ai/projects#450. A task the search named by its id comes before the rest, in
      // whatever sort was asked, as long as it matches the whole filter; the page and the total count
      // it once.
      const pinned = await findTaskPage(
        ctx.viewer,
        { AND: [compiled.where, { id: { in: compiled.pinned } }] },
        { orderBy, skip: 0, take: compiled.pinned.length },
        tx,
      );
      const head = pinned.data.slice(
        params.offset,
        params.offset + params.limit,
      );
      const rest = await findTaskPage(
        ctx.viewer,
        { AND: [compiled.where, { id: { notIn: compiled.pinned } }] },
        {
          orderBy,
          skip: Math.max(0, params.offset - pinned.total),
          take: params.limit - head.length,
        },
        tx,
      );
      return {
        compiled,
        data: [...head, ...rest.data],
        total: pinned.total + rest.total,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
  return {
    data,
    total,
    limit: params.limit,
    offset: params.offset,
    meta: { resolved: compiled.resolved, tz: ctx.timeZone },
  };
}

export type ViewReason = "due" | "start" | "status";
export type ViewTask = TaskDetail & { reason: ViewReason };

export interface TodayView {
  overdue: ViewTask[];
  today: ViewTask[];
  inProgress: ViewTask[];
  // NOTE: fazer-ai/projects#259. `awaitingReview` is what waits on my review, whatever its dates,
  // and `waiting` is what of mine waits on someone else's: both oldest request first, each task
  // with its `review`. The three buckets above hold no task under review.
  awaitingReview: TaskDetail[];
  waiting: TaskDetail[];
  // NOTE: `todayTotal` is Today as a whole, overdue + today (fazer-ai/projects#220) plus what waits
  // on my review (fazer-ai/projects#259): the number every "Today" shows. `inProgress` and
  // `waiting` are their own sections and are not in it.
  counts: {
    overdue: number;
    today: number;
    todayTotal: number;
    inProgress: number;
    awaitingReview: number;
    waiting: number;
  };
  // NOTE: only when asked for (`ViewNarrowing.flat`), see there.
  order?: string[];
  // NOTE: only for a page (`ViewNarrowing.page`): the three buckets together, and the page taken.
  total?: number;
  limit?: number;
  offset?: number;
}

// NOTE: A bucket lists at most a page's worth; `counts` is always the whole of it, so a client can
// tell a bucket was cut.
export const VIEW_BUCKET_LIMIT = TASKS_MAX_LIMIT;
export const UPCOMING_LIMIT = 500;

const VIEW_ORDER = compileSort([
  { field: "dueAt", dir: "asc" },
  { field: "startAt", dir: "asc" },
  { field: "priority", dir: "desc" },
]);

// NOTE: fazer-ai/projects#582. A view keeps its own order; `relevance` is a search's, which ranks by
// the text it was asked.
function viewSort(
  sort: readonly SortSpec[] | undefined,
): ReturnType<typeof compileSort> {
  if (!sort || sort.length === 0) return VIEW_ORDER;
  if (sort.some((spec) => spec.field === "relevance")) {
    throw new SearchInputError(
      "invalidSort",
      "/sort/0/field",
      "relevance is the order of a text search (POST /tasks/search, GET /tasks), not of a view",
    );
  }
  return compileSort(sort);
}

function resolvedDate(compiled: CompiledFilter, expression: string): Date {
  const iso = compiled.resolved[expression];
  if (!iso) throw new Error(`the view filter did not resolve ${expression}`);
  return new Date(iso);
}

// NOTE: What My tasks' Today and Next 7 days scopes narrow a view by (fazer-ai/projects#84): the
// board's search as a filter ANDed to every part of the view, and its sort in place of the view's.
// Without either the view is exactly what `GET /views/today` and `GET /views/upcoming` answer.
// `flat` adds `order`: the ids of every task listed, across the buckets or days, in the order of
// `sort` (or the view's), for a board that shows them grouped some other way (by project, status,
// priority, or not at all) and must not read a bucket's or a day's order as the sort's.
// `page` (fazer-ai/projects#106) takes one page of the view instead of its first tasks: the tasks of
// every bucket (or day) together, in the order of `sort` (or the view's), `limit` of them from
// `offset`, each still listed under its own bucket or day. A client reads page after page up to
// `total` and has the whole view, however large; without it a bucket stops at
// `VIEW_BUCKET_LIMIT` and the days at `UPCOMING_LIMIT`, as they always did.
export interface ViewNarrowing {
  filter?: FilterNode;
  sort?: SortSpec[];
  flat?: boolean;
  page?: { limit: number; offset: number };
  // NOTE: whose tasks the view is of (fazer-ai/projects#248): "mine" unless a person's page asks
  // for that person's (`assignedToFilter`). What the caller may see is never part of it: that is
  // `ctx.viewer`, inside every `compileFilter`.
  whose?: FilterNode;
}

export async function todayView(
  ctx: FilterContext,
  narrowing: ViewNarrowing = {},
): Promise<TodayView> {
  // NOTE: The three filters are compiled INSIDE the transaction that also lists and counts them:
  // `overdueWhere`/`todayBucketWhere`/`inProgressWhere` have no lookup of their own today, but
  // `compileFilter` always reads `taskVisibleWhere`'s inputs, and reading it outside the
  // `RepeatableRead` snapshot the pages below take is a different, earlier instant than "now".
  const { filter, sort, flat, page, whose } = narrowing;
  const orderBy = viewSort(sort);
  const narrow = (view: FilterNode): FilterNode =>
    filter ? { and: [view, filter] } : view;
  const { late, due, started, tomorrow, order, total, mine, others } =
    await prisma.$transaction(
      async (tx) => {
        const buckets = await Promise.all(
          [
            overdueFilter(whose),
            todayBucketFilter(whose),
            inProgressFilter(whose),
          ].map((bucket) => compileOrRefuse(narrow(bucket), ctx, tx)),
        );
        const today = buckets[1] as CompiledFilter;
        const bucketPage = (bucket: CompiledFilter) =>
          findTaskPage(
            ctx.viewer,
            bucket.where,
            { orderBy, skip: 0, take: VIEW_BUCKET_LIMIT },
            tx,
          );
        const paged = page
          ? await unionPage(
              ctx,
              await compileOrRefuse(narrow(todayFilter(whose)), ctx, tx),
              buckets,
              orderBy,
              page,
              tx,
            )
          : null;
        const [late, due, started] = (
          paged ? paged.buckets : await Promise.all(buckets.map(bucketPage))
        ) as [TaskPage, TaskPage, TaskPage];
        // NOTE: the three pages merged by the database itself, in the same snapshot and with the
        // same order, so a title sort follows the database's collation as each bucket does.
        const order = paged
          ? paged.order
          : flat
            ? (
                await tx.task.findMany({
                  where: {
                    orgId: ctx.viewer.orgId,
                    number: {
                      in: [...late.data, ...due.data, ...started.data].map(
                        (task) => BigInt(task.id),
                      ),
                    },
                  },
                  orderBy,
                  select: { number: true },
                })
              ).map(({ number }) => number.toString())
            : undefined;
        // NOTE: fazer-ai/projects#259. Never paged: a page of the view is a page of its three
        // buckets, and each answer carries the two review lists whole, up to a bucket's limit.
        // NOTE: and only in my own Today. A person's page (`whose`, fazer-ai/projects#248) is that
        // person's tasks: what waits on the reader's review is not one of them, and neither list
        // is read, so `todayTotal` there is overdue + today.
        const reviewPage = { limit: VIEW_BUCKET_LIMIT, offset: 0 };
        const none = { data: [], total: 0 };
        const mine = whose
          ? none
          : await reviewList(ctx, "me", reviewPage, filter, tx);
        const others = whose
          ? none
          : await reviewList(ctx, "others", reviewPage, filter, tx);
        return {
          late,
          due,
          started,
          tomorrow: resolvedDate(today, "tomorrow"),
          order,
          total: late.total + due.total + started.total,
          mine,
          others,
        };
      },
      { isolationLevel: "RepeatableRead" },
    );
  return {
    overdue: late.data.map((task) => ({ ...task, reason: "due" })),
    today: due.data.map((task) => ({
      ...task,
      reason: todayReason(task, dayIn(tomorrow, ctx.timeZone), ctx.timeZone),
    })),
    inProgress: started.data.map((task) => ({ ...task, reason: "status" })),
    awaitingReview: mine.data,
    waiting: others.data,
    counts: {
      overdue: late.total,
      today: due.total,
      todayTotal: late.total + due.total + mine.total,
      inProgress: started.total,
      awaitingReview: mine.total,
      waiting: others.total,
    },
    ...(order && (flat || page) ? { order } : {}),
    ...(page ? { total, limit: page.limit, offset: page.offset } : {}),
  };
}

// NOTE: In Today a task is there by its due date when it is due before tomorrow (today, or overdue),
// and by its start date otherwise. My tasks' today group reads it the same way (#222). Days are
// `YYYY-MM-DD` in `timeZone`, and a task's date is the day it means (`taskDay`, #231).
function todayReason(
  task: TaskDetail,
  tomorrow: string,
  timeZone: string,
): "due" | "start" {
  return task.dueAt !== null && taskDay(task.dueAt, task, timeZone) < tomorrow
    ? "due"
    : "start";
}

// NOTE: The earliest of a task's dates on a day in `[from, to)`, with its reason and that day: the
// date that puts it in Upcoming, and in My tasks' next7 group (#222).
function firstDateWithin(
  task: TaskDetail,
  from: string,
  to: string,
  timeZone: string,
): { reason: "due" | "start"; day: string } | undefined {
  return (
    [
      ["due", task.dueAt],
      ["start", task.startAt],
    ] as const
  )
    .filter((entry): entry is ["due" | "start", string] => entry[1] !== null)
    .map(([reason, iso]) => ({
      reason,
      day: taskDay(iso, task, timeZone),
      at: Date.parse(iso),
    }))
    .filter(({ day }) => day >= from && day < to)
    .sort((a, b) => a.at - b.at)[0];
}

type TaskPage = { data: TaskDetail[]; total: number };

// NOTE: fazer-ai/projects#259. The two review lists as views: `me` is what waits on my review,
// `others` what of mine (assigned to me, or that I asked about) waits on someone else's. Both are
// filters of the DSL (`src/shared/view-filters.ts`), so the caller's visibility is inside them like
// in every view, and both go oldest request first: the one that has waited longest leads.
export const REVIEW_SIDES = ["me", "others"] as const;
export type ReviewSide = (typeof REVIEW_SIDES)[number];

export function reviewFilter(side: ReviewSide): FilterNode {
  return side === "me" ? awaitingMyReviewFilter() : waitingOnOthersFilter();
}

// NOTE: Paged over the requests, not the tasks, since the order is the request's age: a task has at
// most one open request, so a page of requests is a page of tasks and their count is the tasks'.
async function reviewList(
  ctx: FilterContext,
  side: ReviewSide,
  page: { limit: number; offset: number },
  narrowing: FilterNode | undefined,
  tx: TransactionClient,
): Promise<TaskPage> {
  const view = reviewFilter(side);
  const compiled = await compileOrRefuse(
    narrowing ? { and: [view, narrowing] } : view,
    ctx,
    tx,
  );
  const where = { ...openReviewWhere(), task: compiled.where };
  const [total, waits] = await Promise.all([
    tx.taskWait.count({ where }),
    tx.taskWait.findMany({
      where,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip: page.offset,
      take: page.limit,
      select: { taskId: true },
    }),
  ]);
  const ids = waits.map((wait) => wait.taskId);
  if (ids.length === 0) return { data: [], total };
  const { data } = await findTaskPage(
    ctx.viewer,
    { AND: [{ id: { in: ids } }, compiled.where] },
    { orderBy: [{ id: "asc" }], skip: 0, take: ids.length },
    tx,
  );
  const numbers = await numbersOfIds("task", ids, tx);
  const byNumber = new Map(data.map((task) => [task.id, task]));
  return {
    data: ids.flatMap(
      (id) => byNumber.get(numbers.get(id)?.toString() ?? "") ?? [],
    ),
    total,
  };
}

export interface ReviewsView {
  data: TaskDetail[];
  total: number;
  limit: number;
  offset: number;
}

export async function reviewsView(
  ctx: FilterContext,
  side: ReviewSide,
  page: { limit: number; offset: number },
  filter?: FilterNode,
): Promise<ReviewsView> {
  const list = await prisma.$transaction(
    (tx) => reviewList(ctx, side, page, filter, tx),
    { isolationLevel: "RepeatableRead" },
  );
  return { ...list, limit: page.limit, offset: page.offset };
}

// NOTE: one page of the buckets together, split back into the buckets; `order` is the page's own
// order across them. Each bucket's `total` is its whole size. The page is read by `whole`, Today's
// own filter, which the buckets partition (`src/shared/view-filters.ts`), and not by an OR of the
// three buckets: that one repeats the visibility and the "mine" parts once per bucket, and the
// database took about 80 ms to count or page it where one bucket takes 3 (#106).
async function unionPage(
  ctx: FilterContext,
  whole: CompiledFilter,
  buckets: CompiledFilter[],
  orderBy: ReturnType<typeof compileSort>,
  page: { limit: number; offset: number },
  tx: TransactionClient,
): Promise<{
  buckets: TaskPage[];
  order: string[];
}> {
  const union = await findTaskPage(
    ctx.viewer,
    whole.where,
    { orderBy, skip: page.offset, take: page.limit },
    tx,
  );
  // NOTE: the page's tasks by number, the wire's id (S4b), in the viewer's organization.
  const numbers = union.data.map((task) => BigInt(task.id));
  const [members, totals] = await Promise.all([
    Promise.all(
      buckets.map(async (bucket) =>
        numbers.length === 0
          ? new Set<string>()
          : new Set(
              (
                await tx.task.findMany({
                  where: {
                    AND: [
                      bucket.where,
                      { orgId: ctx.viewer.orgId, number: { in: numbers } },
                    ],
                  },
                  select: { number: true },
                })
              ).map(({ number }) => number.toString()),
            ),
      ),
    ),
    Promise.all(
      buckets.map((bucket) => tx.task.count({ where: bucket.where })),
    ),
  ]);
  return {
    buckets: buckets.map((_, index) => ({
      data: union.data.filter((task) => members[index]?.has(task.id)),
      total: totals[index] ?? 0,
    })),
    order: union.data.map((task) => task.id),
  };
}

export interface UpcomingView {
  days: Array<{ date: string; tasks: ViewTask[] }>;
  total: number;
  order?: string[];
  // NOTE: only for a page (`ViewNarrowing.page`).
  limit?: number;
  offset?: number;
}

// NOTE: A task is listed once, under the local date (in the caller's zone) of the earliest of its
// dates that falls in the window, with that date's reason: one that starts tomorrow and is due on
// Friday is tomorrow's, by its start. Within a day the tasks go by that date, or in the order of a
// `sort` the caller asked for.
export async function upcomingView(
  ctx: FilterContext,
  days = UPCOMING_DEFAULT_DAYS,
  narrowing: ViewNarrowing = {},
): Promise<UpcomingView> {
  const { filter, sort, flat, page: taken, whose } = narrowing;
  // NOTE: Compiled inside the same transaction as the page it feeds, see `todayView`.
  const { data, total, from, to } = await prisma.$transaction(
    async (tx) => {
      const view = upcomingFilter(days, whose);
      const compiled = await compileOrRefuse(
        filter ? { and: [view, filter] } : view,
        ctx,
        tx,
      );
      const page = await findTaskPage(
        ctx.viewer,
        compiled.where,
        {
          orderBy: viewSort(sort),
          skip: taken?.offset ?? 0,
          take: taken?.limit ?? UPCOMING_LIMIT,
        },
        tx,
      );
      return {
        ...page,
        from: resolvedDate(compiled, "tomorrow"),
        to: resolvedDate(compiled, `tomorrow+${days}d`),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
  const fromDay = dayIn(from, ctx.timeZone);
  const toDay = dayIn(to, ctx.timeZone);
  const firstDay = Temporal.PlainDate.from(fromDay);
  const byDate = new Map<string, Array<{ index: number; task: ViewTask }>>();
  for (let i = 0; i < days; i++) {
    byDate.set(firstDay.add({ days: i }).toString(), []);
  }
  for (const [index, task] of data.entries()) {
    const first = firstDateWithin(task, fromDay, toDay, ctx.timeZone);
    if (!first) continue;
    byDate.get(first.day)?.push({
      index,
      task: { ...task, reason: first.reason },
    });
  }
  return {
    days: [...byDate].map(([date, entries]) => ({
      date,
      tasks: entries
        .sort((a, b) =>
          sort ? a.index - b.index : upcomingDayOrder(a.task, b.task),
        )
        .map((entry) => entry.task),
    })),
    total,
    // NOTE: the page is one query in the order asked for, so it is already the flat order.
    ...(flat || taken ? { order: data.map((task) => task.id) } : {}),
    ...(taken ? { limit: taken.limit, offset: taken.offset } : {}),
  };
}

// NOTE: `overdue` marks the tasks of the today group that are due before today, which the group
// lists first (fazer-ai/projects#220); it is false in every other group. `reason` is the date that
// put the task in its group (fazer-ai/projects#222), read as Today and Upcoming read it: in today
// and next7 the due or the start date, in later the due date, and in noDate none (`null`).
export type MineTask = TaskDetail & {
  due: DueGroup;
  overdue: boolean;
  reason: "due" | "start" | null;
};

export interface MineView {
  data: MineTask[];
  total: number;
  limit: number;
  offset: number;
  groups: Record<DueGroup, number>;
  meta: { resolved: Record<string, string>; tz: string };
}

// NOTE: My tasks (fazer-ai/projects#84): a page of `myTasksFilter` (narrowed by the caller's own
// filter), each task with the due group it falls in, and the size of every group over the same
// narrowing, all in one snapshot. `due` is read against the very instants the group filters
// resolved to, so a task's `due` and the group counts cannot disagree about which day is today.
export async function mineView(
  ctx: FilterContext,
  params: {
    filter?: FilterNode;
    sort?: SortSpec[];
    limit: number;
    offset: number;
    // NOTE: see `ViewNarrowing.whose`.
    whose?: FilterNode;
  },
): Promise<MineView> {
  const { page, compiled, counts, bounds } = await prisma.$transaction(
    async (tx) => {
      const narrow = (view: FilterNode): FilterNode =>
        params.filter ? { and: [view, params.filter] } : view;
      const compiled = await compileOrRefuse(
        narrow(myTasksFilter(params.whose)),
        ctx,
        tx,
      );
      const grouped = await Promise.all(
        DUE_GROUPS.map((group) =>
          compileOrRefuse(narrow(dueGroupFilter(group, params.whose)), ctx, tx),
        ),
      );
      const page = await findTaskPage(
        ctx.viewer,
        compiled.where,
        {
          orderBy: viewSort(params.sort),
          skip: params.offset,
          take: params.limit,
        },
        tx,
      );
      const counts = await Promise.all(
        grouped.map(({ where }) => tx.task.count({ where })),
      );
      const next7 = grouped[DUE_GROUPS.indexOf("next7")] as CompiledFilter;
      return {
        page,
        compiled,
        counts,
        bounds: {
          // NOTE: no group resolves `today` any more (overdue is inside the today group), so it is
          // resolved here against the same `ctx.now` and zone the groups compiled with.
          today: new Date(
            resolveFilterDates(overdueFilter(), {
              timeZone: ctx.timeZone,
              now: ctx.now,
            }).resolved.today as string,
          ),
          tomorrow: resolvedDate(next7, "tomorrow"),
          end: resolvedDate(next7, NEXT7_END),
        },
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
  const tz = ctx.timeZone;
  const today = dayIn(bounds.today, tz);
  const tomorrow = dayIn(bounds.tomorrow, tz);
  const isOverdue = (task: TaskDetail) =>
    task.dueAt !== null && taskDay(task.dueAt, task, tz) < today;
  const groupOf = (task: TaskDetail): Pick<MineTask, "due" | "reason"> => {
    if (isOverdue(task) || isTodayTask(task, today, tz))
      return { due: "today", reason: todayReason(task, tomorrow, tz) };
    // NOTE: neither date is before tomorrow here, so a date before the window's end puts the task
    // in it, as `upcomingCondition` does (fazer-ai/projects#216).
    const first = firstDateWithin(task, tomorrow, dayIn(bounds.end, tz), tz);
    if (first) return { due: "next7", reason: first.reason };
    if (task.dueAt === null) return { due: "noDate", reason: null };
    return { due: "later", reason: "due" };
  };
  return {
    data: page.data.map((task) => ({
      ...task,
      ...groupOf(task),
      overdue: isOverdue(task),
    })),
    total: page.total,
    limit: params.limit,
    offset: params.offset,
    groups: Object.fromEntries(
      DUE_GROUPS.map((group, index) => [group, counts[index] ?? 0]),
    ) as Record<DueGroup, number>,
    meta: {
      // NOTE: with the offset of `tz`, as `resolveFilterDates` writes the rest of the map, so the
      // same expression reads the same on every route (fazer-ai/projects#366).
      resolved: {
        today: formatInstant(bounds.today, ctx.timeZone),
        tomorrow: formatInstant(bounds.tomorrow, ctx.timeZone),
        [NEXT7_END]: formatInstant(bounds.end, ctx.timeZone),
        ...compiled.resolved,
      },
      tz: ctx.timeZone,
    },
  };
}

// NOTE: `todayTotal` is the number every "Today" shows (fazer-ai/projects#220): overdue + today,
// counted over the very `where` of My tasks' today group. `overdue` and `today` stay as its
// breakdown, `today` still the part that is not overdue (as the skill has always read it), and
// `inProgress` is the Today page's own section, never added to it.
export interface ViewCounts {
  overdue: number;
  today: number;
  todayTotal: number;
  inProgress: number;
  upcoming: number;
  mine: number;
  noDate: number;
  // NOTE: fazer-ai/projects#259: the sizes of the two review lists. `awaitingReview` is in
  // `todayTotal`; `waitingOnOthers` is in no other number.
  awaitingReview: number;
  waitingOnOthers: number;
}

// NOTE: One transaction, one snapshot, one COUNT per counter over the very `where`s the lists use.
// Not a single `count(*) FILTER (...)` statement: that needs the filters as SQL, and Prisma cannot
// render a `where` as SQL, so it would take a second compiler, which is the drift between lists and
// counters this module exists to prevent.
// NOTE: `filter` (fazer-ai/projects#255) narrows every counter as it narrows the lists, so the
// number beside a searched list is that list's: My tasks' tab title counts with the board's search,
// as a person's page does (`personCountsView`). Without it the counters are the views' totals.
// `days` (fazer-ai/projects#230) is the window of `upcoming` alone, as `upcomingView` takes it, so
// the counter is the size of the list asked for with the same days. Everything else keeps the
// 7-day window: My tasks' groups and `noDate` are defined by it, and the web always asks for 7.
export async function countsView(
  ctx: FilterContext,
  {
    filter,
    days = UPCOMING_DEFAULT_DAYS,
  }: { filter?: FilterNode; days?: number } = {},
): Promise<ViewCounts> {
  const narrow = (view: FilterNode): FilterNode =>
    filter ? { and: [view, filter] } : view;
  // NOTE: An interactive transaction, not the batch `$transaction([...])` form: the filters have to
  // compile inside the same `RepeatableRead` snapshot the COUNTs run in, or the two could read the
  // database at different instants (see `todayView`).
  const [
    overdue,
    today,
    todayTotal,
    inProgress,
    upcoming,
    mine,
    noDate,
    awaitingReview,
    waitingOnOthers,
  ] = await prisma.$transaction(
    async (tx) => {
      const compiled = await Promise.all(
        [
          overdueFilter(),
          todayBucketFilter(),
          todayTotalFilter(),
          inProgressFilter(),
          upcomingFilter(days),
          myTasksFilter(),
          dueGroupFilter("noDate"),
          reviewFilter("me"),
          reviewFilter("others"),
        ].map((view) => compileOrRefuse(narrow(view), ctx, tx)),
      );
      return Promise.all(compiled.map(({ where }) => tx.task.count({ where })));
    },
    { isolationLevel: "RepeatableRead" },
  );
  return {
    overdue: overdue ?? 0,
    today: today ?? 0,
    todayTotal: (todayTotal ?? 0) + (awaitingReview ?? 0),
    inProgress: inProgress ?? 0,
    upcoming: upcoming ?? 0,
    mine: mine ?? 0,
    noDate: noDate ?? 0,
    awaitingReview: awaitingReview ?? 0,
    waitingOnOthers: waitingOnOthers ?? 0,
  };
}
