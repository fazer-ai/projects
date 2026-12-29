import { Type } from "@sinclair/typebox";
import { serializePerson } from "@/api/features/core/principals/principals.http";
import {
  HANDLE_MAX_LENGTH,
  MAX_PAGINATION_OFFSET,
} from "@/api/features/core/principals/principals.service";
import { compactTasksIn } from "@/api/features/mcp/tools/compact-task";
import { defineTool } from "@/api/features/mcp/tools/define";
import {
  TASKS_DEFAULT_LIMIT,
  TASKS_MAX_LIMIT,
} from "@/api/features/tasks/tasks/tasks.service";
import {
  PEOPLE_TODAY_LISTED,
  PEOPLE_TODAY_MAX_HANDLES,
  peopleTodayView,
  personAllView,
  personCompletedView,
  personCountsView,
  personScope,
  personTodayView,
  personUpcomingView,
} from "@/api/features/tasks/views/person-views.service";
import {
  countsView,
  mineView,
  REVIEW_SIDES,
  readFilter,
  readSort,
  readSortParam,
  reviewsView,
  searchContext,
  searchTasks,
  todayView,
  upcomingView,
} from "@/api/features/tasks/views/views.service";
import {
  FILTER_FIELDS,
  FILTER_MAX_DEPTH,
  FILTER_MAX_NODES,
  TaskSortSchema,
} from "@/shared/filter-dsl";
import { literalUnion } from "@/shared/literal-union";
import {
  COMPLETED_DAYS,
  UPCOMING_DEFAULT_DAYS,
  UPCOMING_MAX_DAYS,
} from "@/shared/view-filters";

// NOTE: Search and the personal views, over `views.controller.ts`'s service calls: the same DSL, the
// same filters behind each view, and `tz` defaulting to the caller's timezone.

// NOTE: The filter is published as an object and checked by `validateFilter`, like the REST body:
// the DSL's own schema is recursive (a `$ref` into the OpenAPI components), and the validator names
// the node that is wrong where a JSON Schema check would only say "no branch matched". What a model
// needs to write one is in this description, derived from the same field table the validator reads.
export const FILTER_DESCRIPTION = `A node is { and: [nodes] }, { or: [nodes] }, { not: node } or a condition { field, op, value }; at most ${FILTER_MAX_DEPTH} levels and ${FILTER_MAX_NODES} nodes. Fields, with their operators: ${Object.entries(
  FILTER_FIELDS,
)
  .map(
    ([field, spec]) => `${field} (${spec.ops.join(", ")}): ${spec.description}`,
  )
  .join(
    " ",
  )} Dates take today/hoje, tomorrow/amanhã, yesterday/ontem, now, startOfWeek, endOfWeek, startOfMonth, endOfMonth with an optional +N or -N and d, w or m (amanhã+2d), a YYYY-MM-DD date or an ISO instant, all read in tz. between takes [from, to], inclusive; in and nin take a list; empty and notEmpty take no value. Example: { and: [{ field: "assignee", op: "eq", value: "me" }, { field: "done", op: "eq", value: false }, { field: "dueAt", op: "lte", value: "endOfWeek" }] }.`;

export const TzArg = Type.String({
  minLength: 1,
  maxLength: 64,
  description:
    "IANA timezone that today and the relative dates are read in; defaults to yours.",
});

export const LimitArg = Type.Integer({
  minimum: 1,
  maximum: TASKS_MAX_LIMIT,
  description: `Page size, default ${TASKS_DEFAULT_LIMIT}.`,
});
export const OffsetArg = Type.Integer({
  minimum: 0,
  maximum: MAX_PAGINATION_OFFSET,
});

// NOTE: fazer-ai/projects#395. What every list tool says about its rows (compact-task.ts).
export const ROW_NOTE =
  "Each task is a compact row: { id, title, project: { id, title, kind }, status: { id, name, category }, priority, startAt, dueAt, allDay, timezone, isOpen, doneAt, assignees: [{ id, handle, kind }], labels: [title], recurrence (the rule as one string, or null), review ({ id, approver, requestedBy, requestedAt, note, onApprove }, the people by handle, or null), hasDescription, description (only when it has at most 280 characters), commentsCount, attachmentsCount, linksCount, updatedAt }. task_get reads one task in full: its description, links and people.";

const MINE_NOTE =
  "Mine is assigned to me, or created by me or one of my agents and assigned to nobody; open is neither completed nor cancelled. A task whose own project is archived is left out until the project is unarchived.";

// NOTE: views_today and views_upcoming add reason to each row.
const REASON_ROW_NOTE = `Every task is the compact row plus reason. ${ROW_NOTE}`;

export const SortArg = Type.Union([
  TaskSortSchema,
  Type.String({
    minLength: 1,
    maxLength: 500,
    description:
      'The short form: "dueAt,-priority" (a leading - is descending).',
  }),
]);

export const readSortArg = (sort: unknown) =>
  typeof sort === "string" ? readSortParam(sort) : readSort(sort);

const TASKS_SEARCH = defineTool({
  name: "tasks_search",
  description:
    "Every task you can see that matches filter (all of them without one), in sort order (default: the manual order, or relevance when the filter has a text condition: the task whose id is the text, then titles that start with it, then the full text rank, open before closed, most recently updated first; sort relevance asks for it, alone, and only with a text condition). Returns { data, total, limit, offset, meta: { resolved, tz } }, where meta.resolved shows what each relative date in the filter became. A filter or sort that cannot be read is unprocessable, and the message points at the part that is wrong (/filter/and/1). " +
    ROW_NOTE,
  mode: "read",
  scope: "read",
  input: Type.Object({
    filter: Type.Optional(
      Type.Object(
        {},
        { additionalProperties: true, description: FILTER_DESCRIPTION },
      ),
    ),
    sort: Type.Optional(SortArg),
    limit: Type.Optional(LimitArg),
    offset: Type.Optional(OffsetArg),
    tz: Type.Optional(TzArg),
  }),
  handler: async (args, { principal }) =>
    compactTasksIn(
      await searchTasks(searchContext(principal, args.tz), {
        filter: readFilter(args.filter),
        sort: readSortArg(args.sort),
        limit: args.limit ?? TASKS_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      }),
    ),
});

const VIEWS_MINE = defineTool({
  name: "views_mine",
  description: `My tasks: every open task of mine, in any project, dated or not: { data, total, limit, offset, groups, meta }. Each task carries due, its group in tz: today (due or started by the end of today, overdue included: views_today's overdue and today buckets together, the number views_counts calls todayTotal), next7 (exactly views_upcoming: a due or start date from tomorrow through the next ${UPCOMING_DEFAULT_DAYS} days, and not overdue or today), then the rest: later (due after that window) or noDate (no due date), neither with a start before the end of that window, so a task with no due date that starts after the window is in noDate and still has its start; groups has the size of each. Each task also carries overdue: true for a task of today that was due before today, and reason, the date that put it in its group, read as views_today and views_upcoming read it: due or start in today and next7, due in later, null in noDate. A task in progress by its status alone is still in next7, later or noDate here, by its dates. filter (same DSL as tasks_search) narrows the view and its groups; sort defaults to the due date, then the start date, then priority (a task in today because it started keeps its due date's place, so read due for the group and reason for why). Mine is assigned to me, or created by me or one of my agents and assigned to nobody; open is neither completed nor cancelled. A task whose own project is archived is left out until the project is unarchived (tasks_search inside the project still finds it). Every task is the compact row plus due, overdue and reason. ${ROW_NOTE}`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    filter: Type.Optional(
      Type.Object(
        {},
        { additionalProperties: true, description: FILTER_DESCRIPTION },
      ),
    ),
    sort: Type.Optional(SortArg),
    limit: Type.Optional(LimitArg),
    offset: Type.Optional(OffsetArg),
    tz: Type.Optional(TzArg),
  }),
  handler: async (args, { principal }) =>
    compactTasksIn(
      await mineView(searchContext(principal, args.tz), {
        filter: readFilter(args.filter),
        sort: readSortArg(args.sort),
        limit: args.limit ?? TASKS_DEFAULT_LIMIT,
        offset: args.offset ?? 0,
      }),
    ),
});

const VIEWS_TODAY = defineTool({
  name: "views_today",
  description: `My open tasks due or started by the end of today, or in progress, in three buckets: overdue (due before today), today (the rest with a date by today; reason says due or start) and inProgress (by the status alone). A task is in one bucket only, and a task with an open review request is in none of the three: awaitingReview lists what waits on my review (whatever its dates, whoever it is assigned to) and waiting what of mine, or that I asked about, waits on someone else's, both oldest request first, without reason, and both views_reviews' lists. Today is overdue + today + awaitingReview: counts.todayTotal is its size, the number every "Today" shows (the web sidebar, views_counts.todayTotal); inProgress and waiting are separate sections and are not in it. Each list holds up to 200 tasks and counts has their full sizes. ${MINE_NOTE} ${REASON_ROW_NOTE}`,
  mode: "read",
  scope: "read",
  input: Type.Object({ tz: Type.Optional(TzArg) }),
  handler: async (args, { principal }) =>
    compactTasksIn(await todayView(searchContext(principal, args.tz))),
});

const VIEWS_UPCOMING = defineTool({
  name: "views_upcoming",
  description: `My open tasks due or starting from tomorrow on, for days days (default ${UPCOMING_DEFAULT_DAYS}): { days: [{ date, tasks }], total }, one entry per local date. A task is listed once, under the earliest of its dates in the window. A task overdue or in Today is not listed, even when one of its dates falls in the window: each task is in one of overdue, today and upcoming. ${MINE_NOTE} ${REASON_ROW_NOTE}`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    days: Type.Optional(
      Type.Integer({ minimum: 1, maximum: UPCOMING_MAX_DAYS }),
    ),
    tz: Type.Optional(TzArg),
  }),
  handler: async (args, { principal }) =>
    compactTasksIn(
      await upcomingView(
        searchContext(principal, args.tz),
        args.days ?? UPCOMING_DEFAULT_DAYS,
      ),
    ),
});

const VIEWS_COUNTS = defineTool({
  name: "views_counts",
  description: `{ overdue, today, todayTotal, inProgress, upcoming, mine, noDate, awaitingReview, waitingOnOthers }: todayTotal is Today, overdue + today + awaitingReview, the number to show for Today (the web sidebar shows it; never add the buckets yourself); overdue and today are my tasks due or started by today that are not under review (today is the part that is not overdue), awaitingReview is what waits on my review whatever its dates (the size of views_reviews with waitingOn me), and inProgress, by the status alone, and waitingOnOthers (the size of views_reviews with waitingOn others) are not in it. Then the sizes of upcoming (for days days, 1 to ${UPCOMING_MAX_DAYS}, default ${UPCOMING_DEFAULT_DAYS}: the same window as views_upcoming with the same days, and the only counter days changes; views_mine's groups and noDate stay on the ${UPCOMING_DEFAULT_DAYS}-day window), of views_mine (mine) and of its noDate group (no due date and no start before the end of the upcoming window), counted over the same filters the lists use. No counter counts a task whose own project is archived.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    days: Type.Optional(
      Type.Integer({ minimum: 1, maximum: UPCOMING_MAX_DAYS }),
    ),
    tz: Type.Optional(TzArg),
  }),
  handler: (args, { principal }) =>
    countsView(searchContext(principal, args.tz), { days: args.days }),
});

const VIEWS_REVIEWS = defineTool({
  name: "views_reviews",
  description: `The open tasks with a review request, oldest request first: { data, total, limit, offset }, whose review says who it is with (approver), who asked (requestedBy) and since when (requestedAt), and what approving it does (onApprove: complete completes the task, return leaves it open and back with whoever asked). waitingOn me: the request is with you (your person, or any of their agents), whatever the task's dates and assignees: answer each with task_review_approve or task_review_request_changes; it is views_today's awaitingReview and counts in todayTotal. waitingOn others: the request is with someone else and the task is yours, or you asked; it is views_today's waiting and counts in nothing. Only tasks you can see, outside archived projects. filter (tasks_search's) narrows the list, and total is the narrowed list's size. ${ROW_NOTE}`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    waitingOn: literalUnion(REVIEW_SIDES),
    filter: Type.Optional(
      Type.Object(
        {},
        { additionalProperties: true, description: FILTER_DESCRIPTION },
      ),
    ),
    limit: Type.Optional(LimitArg),
    offset: Type.Optional(OffsetArg),
    tz: Type.Optional(TzArg),
  }),
  handler: async (args, { principal }) =>
    compactTasksIn(
      await reviewsView(
        searchContext(principal, args.tz),
        args.waitingOn,
        {
          limit: args.limit ?? TASKS_DEFAULT_LIMIT,
          offset: args.offset ?? 0,
        },
        readFilter(args.filter),
      ),
    ),
});

const PERSON_VIEWS = ["all", "today", "upcoming", "completed"] as const;

// NOTE: A person's page as one tool (fazer-ai/projects#248): `GET /people/:handle/tasks/counts` and
// the route of the view asked for, in one answer, through the same service calls. What the caller
// may see is `searchContext`'s, exactly as in every other tool here.
const PERSON_TASKS = defineTool({
  name: "person_tasks",
  description: `What a person is working on, by handle: { person, includeAgents, assigneeIds, counts, view, tasks }. The tasks are the ones assigned to that person (a human or an agent); unlike "mine", a task they created with nobody assigned is not included, and includeAgents: true adds the ones assigned to their agents (assigneeIds names whose tasks were read: the person, then those agents). view picks the list in tasks: all (default; the views_mine shape, every open task with due, overdue and reason, and groups), today (the views_today shape: overdue, today and inProgress, and counts), upcoming (the views_upcoming shape for the next ${UPCOMING_DEFAULT_DAYS} days) or completed (what they delivered in the last ${COMPLETED_DAYS} days, newest first: { data, total, limit, offset, meta }; each task completed for good and each completion of a recurring task that rolled, the same task once per completion, every row with completedAt and completionId (null for a task closed for good); a cancelled task is not in it; a task completed in a project archived since still is, while the open lists leave an archived project's tasks out, as views_mine does). counts always has the size of every list: overdue, today, todayTotal (Today: overdue + today), upcoming, all and completed. Anyone can ask about anyone, and you get only what YOU can see: a task in a project you cannot access (their Personal project, a private project you are not in, a sub-project that inherits from one or is restricted to people you are not among) is in no list and in no number, so these can be smaller than what the person reads in their own views. Dates are read in tz (yours by default). filter (tasks_search's) narrows every list and every number in counts alike, so counts is always the size of the lists as filtered; sort orders all, today and upcoming; limit and offset page all and completed. A handle nobody has, or a deactivated account, is not_found; people_search turns a name into a handle. ${ROW_NOTE}`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    handle: Type.String({
      minLength: 1,
      maxLength: HANDLE_MAX_LENGTH + 1,
      description: "The person's handle, with or without the leading @.",
    }),
    view: Type.Optional(literalUnion(PERSON_VIEWS)),
    includeAgents: Type.Optional(Type.Boolean()),
    filter: Type.Optional(
      Type.Object(
        {},
        { additionalProperties: true, description: FILTER_DESCRIPTION },
      ),
    ),
    sort: Type.Optional(SortArg),
    limit: Type.Optional(LimitArg),
    offset: Type.Optional(OffsetArg),
    tz: Type.Optional(TzArg),
  }),
  handler: async (args, { principal }) => {
    const ctx = searchContext(principal, args.tz);
    const view = args.view ?? "all";
    const narrowing = {
      filter: readFilter(args.filter),
      sort: readSortArg(args.sort),
    };
    const page = {
      limit: args.limit ?? TASKS_DEFAULT_LIMIT,
      offset: args.offset ?? 0,
    };
    const scope = await personScope(
      args.handle,
      principal.orgId,
      args.includeAgents === true,
    );
    const tasks =
      view === "today"
        ? await personTodayView(ctx, scope.whose, narrowing)
        : view === "upcoming"
          ? await personUpcomingView(ctx, scope.whose, narrowing)
          : view === "completed"
            ? await personCompletedView(
                ctx,
                scope.whose,
                page,
                narrowing.filter,
              )
            : await personAllView(ctx, scope.whose, { ...narrowing, ...page });
    return {
      person: serializePerson(scope.person),
      includeAgents: scope.includeAgents,
      assigneeIds: scope.assigneeIds,
      counts: await personCountsView(ctx, scope.whose, narrowing.filter),
      view,
      tasks: compactTasksIn(tasks),
    };
  },
});

const PEOPLE_TODAY = defineTool({
  name: "people_today",
  description: `Today of several people at once, by handle: { data, meta: { tz } }, one entry of data per handle, in the order asked: { handle, person, counts, overdue, today }. counts (overdue, today, todayTotal) is of all their tasks, and overdue and today list the first ${PEOPLE_TODAY_LISTED} of them together, overdue first. They are the overdue and today of person_tasks with view: today, without the person's agents, and only what YOU can see. A handle nobody has comes with person and counts null. For one person's whole list, use person_tasks.`,
  mode: "read",
  scope: "read",
  input: Type.Object({
    handles: Type.Array(
      Type.String({ minLength: 1, maxLength: HANDLE_MAX_LENGTH + 1 }),
      {
        minItems: 1,
        maxItems: PEOPLE_TODAY_MAX_HANDLES,
        description: "Handles, with or without the leading @.",
      },
    ),
    tz: Type.Optional(TzArg),
  }),
  handler: (args, { principal }) =>
    peopleTodayView(searchContext(principal, args.tz), args.handles),
});

export const PERSON_TOOLS = [PERSON_TASKS, PEOPLE_TODAY];
export const SEARCH_TOOLS = [TASKS_SEARCH];
export const VIEW_TOOLS = [
  VIEWS_MINE,
  VIEWS_TODAY,
  VIEWS_UPCOMING,
  VIEWS_COUNTS,
  VIEWS_REVIEWS,
];
