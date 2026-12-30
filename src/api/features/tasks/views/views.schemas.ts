import { t } from "elysia";
import { StatusCategory } from "@/../generated/prisma/enums";
import { PrincipalSchema } from "@/api/features/core/principals/principals.schemas";
import { TaskSchema } from "@/api/features/tasks/tasks/tasks.schemas";
import {
  component,
  count,
  dateTime,
  extend,
  mapOf,
  nullableDateTime,
  nullableString,
  offsetPageSchema,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

const ViewMetaSchema = t.Object({
  resolved: mapOf(t.String()),
  tz: t.String(),
});

export const MineViewSchema = component(
  "MineView",
  offsetPageSchema(
    extend(TaskSchema, {
      due: literalUnion(["today", "next7", "later", "noDate"]),
      overdue: t.Boolean(),
      reason: t.Nullable(literalUnion(["start", "due"])),
    }),
    {
      groups: t.Object({
        today: count,
        next7: count,
        later: count,
        noDate: count,
      }),
      meta: ViewMetaSchema,
    },
  ),
);

export const ViewTaskSchema = component(
  "ViewTask",
  extend(TaskSchema, { reason: literalUnion(["status", "start", "due"]) }),
);

export const TodayViewSchema = component(
  "TodayView",
  t.Object({
    overdue: t.Array(ViewTaskSchema),
    today: t.Array(ViewTaskSchema),
    inProgress: t.Array(ViewTaskSchema),
    awaitingReview: t.Array(TaskSchema),
    waiting: t.Array(TaskSchema),
    counts: t.Object({
      overdue: count,
      today: count,
      todayTotal: count,
      inProgress: count,
      awaitingReview: count,
      waiting: count,
    }),
    order: t.Optional(t.Array(t.String())),
    total: t.Optional(count),
    limit: t.Optional(count),
    offset: t.Optional(count),
  }),
);

export const UpcomingViewSchema = component(
  "UpcomingView",
  t.Object({
    days: t.Array(
      t.Object({ date: t.String(), tasks: t.Array(ViewTaskSchema) }),
    ),
    total: count,
    order: t.Optional(t.Array(t.String())),
    limit: t.Optional(count),
    offset: t.Optional(count),
  }),
);

export const TaskSearchPageSchema = component(
  "TaskSearchPage",
  offsetPageSchema(TaskSchema, { meta: ViewMetaSchema }),
);

export const ViewCountsSchema = t.Object({
  overdue: count,
  today: count,
  todayTotal: count,
  inProgress: count,
  upcoming: count,
  mine: count,
  noDate: count,
  awaitingReview: count,
  waitingOnOthers: count,
});

export const PersonTaskCountsSchema = t.Object({
  person: PrincipalSchema,
  includeAgents: t.Boolean(),
  assigneeIds: t.Array(t.String()),
  counts: t.Object({
    overdue: count,
    today: count,
    todayTotal: count,
    upcoming: count,
    all: count,
    completed: count,
  }),
});

const PeopleTodayTaskSchema = component(
  "PeopleTodayTask",
  t.Object({
    id: t.String(),
    title: t.String(),
    project: t.Object({ id: t.String(), title: t.String() }),
    dueAt: nullableDateTime,
    startAt: nullableDateTime,
    allDay: t.Boolean(),
    timezone: t.String(),
    status: t.Object({
      name: t.String(),
      category: literalUnion(Object.values(StatusCategory)),
    }),
  }),
);

export const PeopleTodaySchema = t.Object({
  data: t.Array(
    t.Object({
      handle: t.String(),
      person: t.Nullable(
        t.Object({
          id: t.String(),
          handle: t.String(),
          name: nullableString,
        }),
      ),
      counts: t.Nullable(
        t.Object({ overdue: count, today: count, todayTotal: count }),
      ),
      overdue: t.Array(PeopleTodayTaskSchema),
      today: t.Array(PeopleTodayTaskSchema),
    }),
  ),
  meta: t.Object({ tz: t.String() }),
});

export const CompletedTasksPageSchema = offsetPageSchema(
  extend(TaskSchema, { completedAt: dateTime, completionId: nullableString }),
  { meta: ViewMetaSchema },
);
