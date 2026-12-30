import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import {
  ActorVia,
  LinkKind,
  ProjectKind,
  StatusCategory,
  UserKind,
} from "@/../generated/prisma/enums";
import {
  ImportedAuthorSchema,
  PrincipalOwnerSchema,
  PrincipalRefSchema,
  WithoutAccessSchema,
} from "@/api/features/core/principals/principals.schemas";
import { LabelSchema } from "@/api/features/tasks/labels/labels.schemas";
import { TaskLinkSchema } from "@/api/features/tasks/links/links.schemas";
import {
  RecurrenceSchema,
  RolledSchema,
} from "@/api/features/tasks/recurrence/recurrence.schemas";
import {
  TaskApprovalSchema,
  TaskReviewSchema,
} from "@/api/features/tasks/reviews/reviews.schemas";
import {
  component,
  count,
  dateTime,
  extend,
  nullableDateTime,
  nullableString,
  offsetPageSchema,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const TaskProjectSchema = component(
  "TaskProject",
  t.Object({
    id: t.String(),
    title: t.String(),
    kind: literalUnion(Object.values(ProjectKind)),
  }),
);

export const TaskStatusSchema = component(
  "TaskStatus",
  t.Object({
    id: t.String(),
    workflowId: t.String(),
    name: t.String(),
    category: literalUnion(Object.values(StatusCategory)),
    color: nullableString,
  }),
);

export const TaskAuthorSchema = component(
  "TaskAuthor",
  t.Object({
    id: t.String(),
    handle: t.String(),
    kind: literalUnion(Object.values(UserKind)),
    name: t.Optional(nullableString),
    avatarUrl: t.Optional(nullableString),
    owner: t.Optional(t.Nullable(PrincipalOwnerSchema)),
  }),
);

export const TaskAssigneeSchema = component(
  "TaskAssignee",
  t.Object({
    id: t.String(),
    handle: t.String(),
    name: nullableString,
    kind: literalUnion(Object.values(UserKind)),
    avatarUrl: nullableString,
    ownerId: t.Optional(nullableString),
    owner: t.Optional(t.Nullable(PrincipalOwnerSchema)),
  }),
);

export const TaskAgentSessionSchema = component(
  "TaskAgentSession",
  t.Object({
    ownerId: t.String(),
    client: t.String(),
    sessionId: t.String(),
    cwd: nullableString,
    url: nullableString,
    title: nullableString,
    lastSeenAt: dateTime,
  }),
);

export const TaskSchema = component(
  "Task",
  t.Object({
    id: t.String(),
    mergedInto: t.Nullable(t.Object({ id: t.String(), title: t.String() })),
    merged: t.Boolean(),
    projectId: t.String(),
    project: TaskProjectSchema,
    statusId: t.String(),
    status: TaskStatusSchema,
    title: t.String(),
    description: nullableString,
    descriptionFormat: t.Literal("MARKDOWN"),
    descriptionText: nullableString,
    mentionUserIds: t.Array(t.String()),
    priority: count,
    startAt: nullableDateTime,
    dueAt: nullableDateTime,
    allDay: t.Boolean(),
    timezone: t.String(),
    doneAt: nullableDateTime,
    doneById: nullableString,
    isOpen: t.Boolean(),
    sortOrder: Type.Integer(),
    createdById: t.String(),
    createdBy: TaskAuthorSchema,
    createdVia: literalUnion(Object.values(ActorVia)),
    importedAuthor: t.Nullable(ImportedAuthorSchema),
    assignees: t.Array(TaskAssigneeSchema),
    labels: t.Array(LabelSchema),
    recurrence: t.Nullable(RecurrenceSchema),
    review: t.Nullable(TaskReviewSchema),
    lastApproval: t.Nullable(TaskApprovalSchema),
    links: t.Array(TaskLinkSchema),
    linksCount: count,
    commentsCount: count,
    attachmentsCount: count,
    completionsCount: count,
    lastAgentSession: t.Nullable(TaskAgentSessionSchema),
    externalSource: nullableString,
    externalId: nullableString,
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
);

export const TaskMergeSummarySchema = component(
  "TaskMergeSummary",
  t.Object({
    comments: t.Object({ count: count, ids: t.Array(t.String()) }),
    attachments: t.Object({
      count: count,
      items: t.Array(t.Object({ id: t.String(), fileName: t.String() })),
    }),
    subtasks: t.Object({ count: count, ids: t.Array(t.String()) }),
    linksRepointed: t.Object({
      count: count,
      items: t.Array(
        t.Object({
          kind: literalUnion(Object.values(LinkKind)),
          taskId: t.String(),
        }),
      ),
    }),
    linksDropped: t.Object({
      count: count,
      items: t.Array(
        t.Object({
          kind: literalUnion(Object.values(LinkKind)),
          taskId: t.String(),
        }),
      ),
    }),
    assigneesAdded: t.Array(t.String()),
    labelsAdded: t.Array(t.String()),
    subscribersAdded: count,
    agentSessions: count,
    reminders: count,
    fieldsFilled: t.Array(t.String()),
    description: t.Boolean(),
  }),
);

export const TaskMergeEndsSchema = component(
  "TaskMergeEnds",
  t.Object({
    review: t.Nullable(t.Object({ id: t.String() })),
    recurrence: t.Nullable(
      t.Object({ rrule: t.String(), shorthand: nullableString }),
    ),
    relativeReminders: count,
  }),
);

export const TaskMergeSchema = t.Union([
  t.Object({
    dryRun: t.Literal(true),
    source: t.Object({ id: t.String(), title: t.String() }),
    target: t.Object({ id: t.String(), title: t.String() }),
    widensAudience: t.Boolean(),
    audienceKey: nullableString,
    allowed: t.Boolean(),
    refusal: t.Nullable(literalUnion(["cycle", "uploads_pending", "privacy"])),
    moves: TaskMergeSummarySchema,
    ends: TaskMergeEndsSchema,
  }),
  t.Object({
    task: TaskSchema,
    moved: TaskMergeSummarySchema,
    ends: TaskMergeEndsSchema,
  }),
]);

export const TrashPageSchema = offsetPageSchema(
  t.Object({
    id: t.String(),
    title: t.String(),
    project: t.Object({
      id: t.String(),
      title: t.String(),
      kind: literalUnion(Object.values(ProjectKind)),
      deleted: t.Boolean(),
      archived: t.Boolean(),
    }),
    deletedAt: dateTime,
    deletedBy: t.Nullable(PrincipalRefSchema),
    purgeAt: dateTime,
  }),
);

export const CreatedTaskSchema = extend(TaskSchema, {
  withoutAccess: WithoutAccessSchema,
});

export const PatchedTaskSchema = extend(TaskSchema, {
  withoutAccess: WithoutAccessSchema,
  completionId: t.Optional(t.String()),
  rolled: t.Optional(RolledSchema),
});
