import { type Context, Elysia, t } from "elysia";
import {
  personRefusal,
  serializePerson,
} from "@/api/features/core/principals/principals.http";
import { HANDLE_MAX_LENGTH } from "@/api/features/core/principals/principals.service";
import {
  PEOPLE_TODAY_LISTED,
  PEOPLE_TODAY_MAX_HANDLES,
  type PersonScope,
  peopleTodayView,
  personAllView,
  personCompletedView,
  personCountsView,
  personScope,
  personTodayView,
  personUpcomingView,
} from "@/api/features/tasks/views/person-views.service";
import {
  LimitQuery,
  OffsetQuery,
  page,
  searchErrors,
  searchRefusal,
  TimezoneQuery,
} from "@/api/features/tasks/views/views.http";
import {
  CompletedTasksPageSchema,
  MineViewSchema,
  PeopleTodaySchema,
  PersonTaskCountsSchema,
  TodayViewSchema,
  UpcomingViewSchema,
} from "@/api/features/tasks/views/views.schemas";
import {
  readFilterParam,
  readSortParam,
  searchContext,
} from "@/api/features/tasks/views/views.service";
import { authPlugin } from "@/api/lib/auth";
import {
  doc,
  docText,
  fieldDescriptions,
  jsonResponse,
  successResponses,
} from "@/api/lib/openapi";
import { COMPLETED_DAYS, UPCOMING_DEFAULT_DAYS } from "@/shared/view-filters";

// NOTE: one more than a handle's length, for the `@` a mention writes in front of it.
const HandleParam = t.Object({
  handle: t.String({ minLength: 1, maxLength: HANDLE_MAX_LENGTH + 1 }),
});
const AgentsQuery = t.Union([t.Literal("true"), t.Literal("false")]);
const OPEN_TASKS_AGENTS = docText(
  "openapi.views.personOpenTasksAgents",
  "Set `agents=true` to also include open tasks assigned to the person's agents, subject to the same visibility rules.",
);
const FlatQuery = t.Union([t.Literal("true"), t.Literal("false")]);

function pageOf(query: { limit?: number; offset?: number }) {
  return query.limit === undefined
    ? {}
    : { page: { limit: query.limit, offset: query.offset ?? 0 } };
}

async function answer<T>(set: Context["set"], run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    const missing = personRefusal(error);
    if (missing) {
      set.status = missing.status;
      return { error: missing.error };
    }
    const refusal = searchRefusal(error);
    if (!refusal) throw error;
    set.status = refusal.status;
    return refusal.body;
  }
}

const scopeOf = (
  params: { handle: string },
  query: { agents?: "true" | "false" },
  orgId: bigint,
): Promise<PersonScope> =>
  personScope(params.handle, orgId, query.agents === "true");

// NOTE: A person's page over the API (fazer-ai/projects#248): the My tasks views, of somebody else.
// Every route is a read, scoped `read`, compiled with the CALLER's project visibility inside it.
export const personViewsController = new Elysia({
  prefix: "/v1",
  tags: ["Search"],
})
  .use(authPlugin)
  // NOTE: a POST because the list of handles goes in the body; it reads, like `POST /tasks/search`.
  .post(
    "/people/tasks/today",
    async ({ requirePrincipal, body, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, () =>
        peopleTodayView(searchContext(principal, query.tz), body.handles),
      );
    },
    {
      requireScope: "read",
      body: t.Object({
        handles: t.Array(HandleParam.properties.handle, {
          minItems: 1,
          maxItems: PEOPLE_TODAY_MAX_HANDLES,
        }),
      }),
      query: t.Object({ tz: t.Optional(TimezoneQuery) }),
      detail: {
        ...doc(
          docText(
            "openapi.views.peopleTasksToday.summary",
            "Today of several people",
          ),
          docText(
            "openapi.views.peopleTasksToday.description",
            "Reads the `overdue` and `today` groups of `GET /people/{handle}/tasks/today` for up to {{max}} people or agents in one request. Counts and tasks include only what the caller can see.",
            { max: PEOPLE_TODAY_MAX_HANDLES },
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.peopleTodayEntries",
              "Returns `{ data, meta: { tz } }`, with one entry in `data` per requested handle, in the same order: `{ handle, person, counts, overdue, today }`. `counts` covers every task, while `overdue` and `today` together list the first {{listed}}, overdue tasks first. For a handle that `GET /people/{handle}` does not find, `person` and `counts` are `null`.",
              { listed: PEOPLE_TODAY_LISTED },
            ),
            PeopleTodaySchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 503),
    },
  )
  .get(
    "/people/:handle/tasks",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () => {
        const ctx = searchContext(principal, query.tz);
        const scope = await scopeOf(params, query, principal.orgId);
        return personAllView(ctx, scope.whose, {
          filter: readFilterParam(query.filter),
          sort: readSortParam(query.sort),
          ...page(query),
        });
      });
    },
    {
      requireScope: "read",
      params: HandleParam,
      query: t.Object({
        agents: t.Optional(AgentsQuery),
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        sort: t.Optional(t.String({ maxLength: 500 })),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...fieldDescriptions({ query: { agents: OPEN_TASKS_AGENTS } }),
        ...doc(
          docText("openapi.views.aPersonSTasks.summary", "A person's tasks"),
          docText(
            "openapi.views.aPersonSTasks.description",
            "Lists open tasks assigned to a person or agent, grouped as in `GET /views/mine`. Lists and counts include only tasks visible to the caller in projects that are not archived.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.personTasksPage",
              "Returns `{ data, total, limit, offset, groups, meta }`. Each task has `due`, `overdue` and `reason`. The `due` groups are `today` (including overdue tasks), `next7`, `later` and `noDate`. `groups` gives the count per group and `meta.resolved` gives the resolved dates.",
            ),
            MineViewSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 404, 503),
    },
  )
  .get(
    "/people/:handle/tasks/today",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () => {
        const ctx = searchContext(principal, query.tz);
        const scope = await scopeOf(params, query, principal.orgId);
        return personTodayView(ctx, scope.whose, {
          filter: readFilterParam(query.filter),
          sort: readSortParam(query.sort),
          flat: query.flat === "true",
          ...pageOf(query),
        });
      });
    },
    {
      requireScope: "read",
      params: HandleParam,
      query: t.Object({
        agents: t.Optional(AgentsQuery),
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        sort: t.Optional(t.String({ maxLength: 500 })),
        flat: t.Optional(FlatQuery),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...fieldDescriptions({ query: { agents: OPEN_TASKS_AGENTS } }),
        ...doc(
          docText(
            "openapi.views.aPersonSTasksToday.summary",
            "A person's tasks: Today",
          ),
          docText(
            "openapi.views.aPersonSTasksToday.description",
            "Shows Today for tasks assigned to a person or agent, following `GET /views/mine/today`. Lists and counts include only tasks the caller can see and exclude open tasks in archived projects.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.personTodayBuckets",
              "Tasks are grouped into `overdue`, `today` and `inProgress`, with a `reason` on each task. In `counts`, `todayTotal` is the sum of `overdue` and `today`.",
            ),
            TodayViewSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 404, 503),
    },
  )
  .get(
    "/people/:handle/tasks/upcoming",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () => {
        const ctx = searchContext(principal, query.tz);
        const scope = await scopeOf(params, query, principal.orgId);
        return personUpcomingView(ctx, scope.whose, {
          filter: readFilterParam(query.filter),
          sort: readSortParam(query.sort),
          flat: query.flat === "true",
          ...pageOf(query),
        });
      });
    },
    {
      requireScope: "read",
      params: HandleParam,
      query: t.Object({
        agents: t.Optional(AgentsQuery),
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        sort: t.Optional(t.String({ maxLength: 500 })),
        flat: t.Optional(FlatQuery),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...fieldDescriptions({ query: { agents: OPEN_TASKS_AGENTS } }),
        ...doc(
          docText(
            "openapi.views.aPersonSTasksNext7.summary",
            "A person's tasks: Next 7 days",
          ),
          docText(
            "openapi.views.aPersonSTasksNext7.description",
            "Shows upcoming tasks assigned to a person or agent over the next {{upcomingDefaultDays}} days, limited to tasks the caller can see. Each task appears once, on its earliest date in the window, and overdue tasks and tasks in Today are excluded.",
            { upcomingDefaultDays: UPCOMING_DEFAULT_DAYS },
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.personUpcomingDays",
              "Returns `{ days, total }`, where each entry in `days` contains `{ date, tasks }`.",
            ),
            UpcomingViewSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 404, 503),
    },
  )
  .get(
    "/people/:handle/tasks/completed",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () => {
        const ctx = searchContext(principal, query.tz);
        const scope = await scopeOf(params, query, principal.orgId);
        return personCompletedView(
          ctx,
          scope.whose,
          page(query),
          readFilterParam(query.filter),
        );
      });
    },
    {
      requireScope: "read",
      params: HandleParam,
      query: t.Object({
        agents: t.Optional(AgentsQuery),
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        limit: t.Optional(LimitQuery),
        offset: t.Optional(OffsetQuery),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.views.aPersonSTasksCompletedLately.summary",
            "A person's tasks: completed lately",
          ),
          docText(
            "openapi.views.aPersonSTasksCompletedLately.description",
            "Lists a person's deliveries over the last {{completedDays}} days, newest first, limited to tasks the caller can see. Each recurring completion appears separately, with the task itself representing the final completion. Completed tasks remain listed if their project is later archived.",
            { completedDays: COMPLETED_DAYS },
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.personCompletedPage",
              "Returns `{ data, total, limit, offset, meta: { resolved, tz } }`. Each row has `completedAt`, the time of delivery, and `completionId`, the ID of a recurring completion that advanced the task or `null` for a final completion. Cancelled tasks are excluded.",
            ),
            CompletedTasksPageSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 404, 503),
    },
  )
  .get(
    "/people/:handle/tasks/counts",
    async ({ requirePrincipal, params, query, set }) => {
      const principal = await requirePrincipal();
      return answer(set, async () => {
        const ctx = searchContext(principal, query.tz);
        const scope = await scopeOf(params, query, principal.orgId);
        return {
          person: serializePerson(scope.person),
          includeAgents: scope.includeAgents,
          assigneeIds: scope.assigneeIds,
          counts: await personCountsView(
            ctx,
            scope.whose,
            readFilterParam(query.filter),
          ),
        };
      });
    },
    {
      requireScope: "read",
      params: HandleParam,
      query: t.Object({
        agents: t.Optional(AgentsQuery),
        filter: t.Optional(t.String({ maxLength: 20_000 })),
        tz: t.Optional(TimezoneQuery),
      }),
      detail: {
        ...doc(
          docText(
            "openapi.views.aPersonSTaskCounters.summary",
            "A person's task counters",
          ),
          docText(
            "openapi.views.aPersonSTaskCounters.description",
            "Counts tasks assigned to a person or agent using the same filters as the corresponding lists. The counts include only tasks the caller can see, and completed deliveries include individual completions of recurring tasks.",
          ),
        ),
        ...successResponses({
          200: jsonResponse(
            docText(
              "openapi.views.personTaskCounts",
              "Returns `{ person, includeAgents, assigneeIds, counts }`. `assigneeIds` starts with the person or agent's ID, followed by the IDs of any included agents. `includeAgents` is `false` for an agent. `counts` contains `overdue`, `today`, `todayTotal` (the sum of `overdue` and `today`), `upcoming`, `all` (open tasks) and `completed` (deliveries in the last seven days).",
            ),
            PersonTaskCountsSchema,
          ),
        }),
      },
      response: searchErrors(401, 403, 404, 503),
    },
  );
