import { Elysia, t } from "elysia";
import { TaskSchema } from "@/api/features/tasks/tasks/tasks.schemas";
import {
  answer,
  FilterBody,
  LimitBody,
  LimitQuery,
  OffsetBody,
  OffsetQuery,
  page,
  SortBody,
  searchErrors,
  TimezoneQuery,
} from "@/api/features/tasks/views/views.http";
import {
  MineViewSchema,
  TaskSearchPageSchema,
  TodayViewSchema,
  UpcomingViewSchema,
  ViewCountsSchema,
} from "@/api/features/tasks/views/views.schemas";
import {
  countsView,
  mineView,
  REVIEW_SIDES,
  readFilter,
  readFilterParam,
  readSort,
  readSortParam,
  reviewsView,
  searchContext,
  searchTasks,
  todayView,
  upcomingView,
} from "@/api/features/tasks/views/views.service";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  fieldDescriptions,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { offsetPageSchema } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";
import {
  UPCOMING_DEFAULT_DAYS,
  UPCOMING_MAX_DAYS,
} from "@/shared/view-filters";

// NOTE: a page of a view is asked for with `limit`; `offset` alone means nothing (fazer-ai/projects#106).
function pageOf(query: { limit?: number; offset?: number }) {
  return query.limit === undefined
    ? {}
    : { page: { limit: query.limit, offset: query.offset ?? 0 } };
}

// NOTE: Search and the personal views. Everything here is a read, scoped `read`, and every filter
// is compiled with the caller's project visibility inside it.
export const searchController = new Elysia({
  prefix: "/v1",
  tags: ["Search"],
})
  .use(authPlugin)
  .post(
    "/tasks/search",
    async ({ requirePrincipal, body, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () =>
        searchTasks(searchContext(principal, body.tz), {
          filter: readFilter(body.filter),
          sort: readSort(body.sort),
          ...page(body),
        }),
      );
    },
    {
      requireScope: "read",
      body: t.Object({
        filter: t.Optional(FilterBody),
        sort: t.Optional(SortBody),
        limit: t.Optional(LimitBody),
        offset: t.Optional(OffsetBody),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText("openapi.views.searchTasks.summary", "Search tasks"),
          docText(
            "openapi.views.searchTasks.description",
            "Searches tasks visible to the caller and returns the matches in the requested order.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.searchTasks.response",
              "Returns `{ data, total, limit, offset, meta: { resolved, tz } }`. The `meta.resolved` map shows the values used for date expressions in the filter.",
            ),
            TaskSearchPageSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/tasks",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () => {
        const ctx = searchContext(principal, query.tz);
        return searchTasks(ctx, {
          filter: readFilterParam(query.filter),
          sort: readSortParam(query.sort),
          ...page(query),
        });
      });
    },
    {
      requireScope: "read",
      query: t.Object({
        filter: t.Optional(
          t.String({
            maxLength: 20_000,
            description: docText(
              "openapi.views.searchTasksQueryString.filter",
              "Send the `FilterNode` filter as JSON. Relative dates such as `today`, `amanhã+2d` and `endOfWeek`, and dates in `YYYY-MM-DD` format, resolve in `tz`, which defaults to the caller's timezone.",
            ),
          }),
        ),
        sort: t.Optional(
          t.String({
            maxLength: 500,
            description: docText(
              "openapi.views.searchTasksQueryString.sort",
              "Send a comma-separated list such as `dueAt,-priority`, with a leading `-` for descending order. The `field:desc` syntax and a JSON list are also accepted.",
            ),
          }),
        ),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.views.searchTasksQueryString.summary",
            "Search tasks (query string)",
          ),
          docText(
            "openapi.views.searchTasksQueryString.description",
            "Searches tasks using the same filter rules as `POST /tasks/search`, with the criteria supplied in the query string.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.searchTasksQueryString.response",
              "Returns `{ data, total, limit, offset, meta: { resolved, tz } }`. The `meta.resolved` map shows the values used for date expressions in the filter.",
            ),
            TaskSearchPageSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/views/today",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () => todayView(searchContext(principal, query.tz)));
    },
    {
      requireScope: "read",
      query: t.Object({ tz: t.Optional(TimezoneQuery) }),
      detail: {
        ...doc(
          docText("openapi.views.today.summary", "Today"),
          docText(
            "openapi.views.today.description",
            "Shows the caller's open tasks that are overdue, due or started by the end of today, or in progress. Tasks with open review requests appear in separate lists. The Today total includes overdue tasks, tasks in `today`, and tasks awaiting the caller's review.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.today.response",
              "Tasks appear in the first applicable group: `overdue`, `today` or `inProgress`, with `reason` set to `due`, `start` or `status` as applicable. Pending reviews appear in `awaitingReview` or `waiting`, oldest request first, as in `GET /views/reviews`. Each list contains up to 200 tasks and `counts` gives the full totals, including `todayTotal`.",
            ),
            TodayViewSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/views/upcoming",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () =>
        upcomingView(
          searchContext(principal, query.tz),
          query.days ?? UPCOMING_DEFAULT_DAYS,
        ),
      );
    },
    {
      requireScope: "read",
      query: t.Object({
        days: t.Optional(
          t.Numeric({ minimum: 1, maximum: UPCOMING_MAX_DAYS, multipleOf: 1 }),
        ),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText("openapi.views.upcoming.summary", "Upcoming"),
          docText(
            "openapi.views.upcoming.description",
            "Shows the caller's open tasks due or starting in a window beginning tomorrow. Each task appears once, on its earliest date in the window. Overdue tasks and tasks in Today are excluded.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.upcoming.response",
              "Returns `{ days: [{ date, tasks }], total }` with one entry per local date in the window. Each task has a `reason` of `due` or `start`.",
            ),
            UpcomingViewSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/views/mine",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () =>
        mineView(searchContext(principal, query.tz), {
          filter: readFilterParam(query.filter),
          sort: readSortParam(query.sort),
          ...page(query),
        }),
      );
    },
    {
      requireScope: "read",
      query: t.Object({
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        sort: t.Optional(t.String({ maxLength: 500 })),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText("openapi.views.myTasks.summary", "My tasks"),
          docText(
            "openapi.views.myTasks.description",
            "Lists open tasks assigned to the caller, plus unassigned tasks created by the caller or their agents, across visible projects. Tasks are grouped by their dates, including tasks without dates, and group counts use the same filter as the list.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.myTasks.response",
              "Returns `{ data, total, limit, offset, groups, meta: { resolved, tz } }`. Each task has a `due` group: `today` for tasks due or starting by today, `next7` for tasks due or starting in the next seven days, then `later` (due after that window) or `noDate` (no due date), neither with a start before the end of that window, so a task with no due date that starts after the window is in `noDate`. The `overdue` flag marks tasks due before today, and `reason` is `due`, `start` or `null` for `noDate`.",
            ),
            MineViewSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/views/mine/today",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () =>
        todayView(searchContext(principal, query.tz), {
          filter: readFilterParam(query.filter),
          sort: readSortParam(query.sort),
          flat: query.flat === "true",
          ...pageOf(query),
        }),
      );
    },
    {
      requireScope: "read",
      query: t.Object({
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        sort: t.Optional(t.String({ maxLength: 500 })),
        flat: t.Optional(t.Union([t.Literal("true"), t.Literal("false")])),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText("openapi.views.myTasksToday.summary", "My tasks: Today"),
          docText(
            "openapi.views.myTasksToday.description",
            "Shows the same Today lists as `GET /views/today`, with filtering, sorting, and pagination. Pagination spans the three main groups while keeping tasks in their groups, and the filtered `awaitingReview` and `waiting` lists accompany every page.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.myTasksToday.response",
              "With `flat=true` or pagination, `order` lists the IDs returned across the three main groups. A paginated response also includes `total` for those groups. Without pagination, each list contains up to 200 tasks, and `counts` gives the full filtered counts.",
            ),
            TodayViewSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/views/mine/upcoming",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () =>
        upcomingView(
          searchContext(principal, query.tz),
          UPCOMING_DEFAULT_DAYS,
          {
            filter: readFilterParam(query.filter),
            sort: readSortParam(query.sort),
            flat: query.flat === "true",
            ...pageOf(query),
          },
        ),
      );
    },
    {
      requireScope: "read",
      query: t.Object({
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        sort: t.Optional(t.String({ maxLength: 500 })),
        flat: t.Optional(t.Union([t.Literal("true"), t.Literal("false")])),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.views.myTasksNext7Days.summary",
            "My tasks: Next 7 days",
          ),
          docText(
            "openapi.views.myTasksNext7Days.description",
            "Lists my upcoming tasks for the same {{upcomingDefaultDays}} days as `GET /views/upcoming`, with optional filtering, sorting and pagination. Each task appears under its earliest date in the window. When merging pages without `sort`, reorder each day by the date that placed the task there, then by ID.",
            { upcomingDefaultDays: UPCOMING_DEFAULT_DAYS },
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.myTasksNext7Days.response",
              "Returns the date groups and the filtered `total`. With `flat=true` or pagination, `order` lists the IDs returned across all days in the requested sort order or, by default, by due date, start date and priority. Without pagination, up to 500 tasks are returned.",
            ),
            UpcomingViewSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/views/counts",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () =>
        countsView(searchContext(principal, query.tz), {
          filter: readFilterParam(query.filter),
          days: query.days,
        }),
      );
    },
    {
      requireScope: "read",
      query: t.Object({
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        days: t.Optional(
          t.Numeric({
            minimum: 1,
            maximum: UPCOMING_MAX_DAYS,
            multipleOf: 1,
            description: docText(
              "openapi.views.viewCounters.days",
              "Upcoming window in days, from 1 to 60, with a default of 7. It uses the same window as `GET /views/upcoming` and changes only the `upcoming` count.",
            ),
          }),
        ),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText("openapi.views.viewCounters.summary", "View counters"),
          docText(
            "openapi.views.viewCounters.description",
            "Returns task counts for the caller's views from the same snapshot, using the same filters as the lists. Use `todayTotal` directly for the Today count.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.viewCounters.response",
              "Returns `overdue`, `today`, `todayTotal`, `inProgress`, `upcoming`, `mine`, `noDate`, `awaitingReview` and `waitingOnOthers`. The `todayTotal` count is the sum of `overdue`, `today` and `awaitingReview`. The `noDate` group counts tasks with no due date and no start before the end of the default Upcoming window. If the filter matches nothing, all counts are zero.",
            ),
            ViewCountsSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/views/reviews",
    async ({ requirePrincipal, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () =>
        reviewsView(
          searchContext(principal, query.tz),
          query.waitingOn,
          page(query),
          readFilterParam(query.filter),
        ),
      );
    },
    {
      requireScope: "read",
      query: t.Object({
        waitingOn: literalUnion(REVIEW_SIDES),
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...fieldDescriptions({
          query: {
            waitingOn: docText(
              "openapi.views.reviewRequests.waitingOn",
              "Use `waitingOn=me` for requests assigned to you or one of your agents, regardless of task dates or assignees. Use `waitingOn=others` for requests assigned to someone else when the task is yours or you or one of your agents requested the review. Your tasks include those assigned to you and unassigned tasks created by you or one of your agents.",
            ),
          },
        }),
        ...doc(
          docText("openapi.views.reviewRequests.summary", "Review requests"),
          docText(
            "openapi.views.reviewRequests.description",
            "Lists visible open tasks with pending review requests, oldest request first. Tasks in archived projects are excluded.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.reviewRequests.response",
              "Returns `{ data, total, limit, offset }`, with `total` counted after filtering. Each task includes `review: { id, approver, requestedBy, requestedAt, note }`. Results for `waitingOn=me` correspond to Today’s `awaitingReview` and count toward `todayTotal`. Results for `waitingOn=others` correspond to `waiting` and are excluded from `todayTotal`.",
            ),
            offsetPageSchema(TaskSchema),
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  );
