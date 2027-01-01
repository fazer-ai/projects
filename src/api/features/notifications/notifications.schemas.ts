import { t } from "elysia";
import {
  EntityType,
  PersonalExportRequestReason,
} from "@/../generated/prisma/enums";
import { BUG_REPORT_STATUSES } from "@/api/features/bug-reports/bug-reports.limits";
import {
  PersonRefSchema,
  PrincipalBadgeSchema,
} from "@/api/features/core/principals/principals.schemas";
import {
  component,
  count,
  dateTime,
  nullableDateTime,
  nullableString,
  offsetPageSchema,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

const ChannelSchema = t.Object({
  web: t.Boolean(),
  push: t.Boolean(),
  email: t.Optional(t.Boolean()),
});

export const NotificationPreferencesSchema = component(
  "NotificationPreferences",
  t.Object({
    available: t.Object({ email: t.Boolean() }),
    locale: literalUnion(["pt-BR", "en"]),
    channels: t.Object({
      comment: t.Optional(ChannelSchema),
      reminder: t.Optional(ChannelSchema),
      merged: t.Optional(ChannelSchema),
      mention: t.Optional(ChannelSchema),
      assignment: t.Optional(ChannelSchema),
      agent_created: t.Optional(ChannelSchema),
      review: t.Optional(ChannelSchema),
      bug_report: t.Optional(ChannelSchema),
      bug_report_update: t.Optional(ChannelSchema),
      storage_threshold: t.Optional(ChannelSchema),
      auth_burst: t.Optional(ChannelSchema),
    }),
  }),
);

export const PushTestSchema = t.Object({
  results: t.Array(
    t.Object({
      outcome: literalUnion(["sent", "failed", "disabled", "gone"]),
      status: t.Nullable(count),
      userAgent: nullableString,
      thisBrowser: t.Boolean(),
    }),
  ),
});

const NotificationSchema = component(
  "Notification",
  t.Object({
    id: t.String(),
    kind: literalUnion([
      "comment",
      "reminder",
      "merged",
      "mention",
      "assignment",
      "agent_created",
      "review",
      "export_request",
      "bug_report",
      "bug_report_update",
      "storage_threshold",
      "auth_burst",
    ]),
    actor: t.Nullable(PrincipalBadgeSchema),
    entityType: t.Nullable(literalUnion(Object.values(EntityType))),
    entityId: nullableString,
    path: nullableString,
    task: t.Nullable(
      t.Object({
        id: t.String(),
        title: t.String(),
        projectId: t.Optional(t.String()),
      }),
    ),
    project: t.Nullable(t.Object({ id: t.String(), title: t.String() })),
    excerpt: nullableString,
    commentDeleted: t.Boolean(),
    dueAt: nullableDateTime,
    review: t.Nullable(
      t.Object({
        event: literalUnion([
          "reminder",
          "canceled",
          "requested",
          "approved",
          "returned",
          "changes_requested",
          "no_longer_needed",
          "access_lost",
          "stalled",
          "nudged",
        ]),
        id: nullableString,
        approver: t.Nullable(PersonRefSchema),
        requestedBy: t.Nullable(PersonRefSchema),
        nudge: t.Nullable(literalUnion(["available", "told_today"])),
        nudgeAvailableAt: nullableDateTime,
      }),
    ),
    exportRequest: t.Nullable(
      t.Object({
        reason: literalUnion(Object.values(PersonalExportRequestReason)),
        deletionDueAt: nullableDateTime,
        organization: nullableString,
      }),
    ),
    mergedFrom: t.Nullable(t.Object({ id: t.String() })),
    bugReport: t.Nullable(
      t.Object({ id: t.String(), excerpt: nullableString }),
    ),
    bugReportUpdate: t.Nullable(
      t.Object({
        id: t.String(),
        status: t.Nullable(literalUnion(BUG_REPORT_STATUSES)),
        version: nullableString,
        reply: t.Boolean(),
        excerpt: nullableString,
      }),
    ),
    storage: t.Nullable(
      t.Object({ threshold: count, usedBytes: count, allowedBytes: count }),
    ),
    authBurst: t.Nullable(
      t.Object({
        ip: t.String(),
        attempts: count,
        kinds: t.Partial(
          t.Object({
            signup_code: count,
            signup: count,
            sign_in_code: count,
            sign_in_code_use: count,
            login: count,
            password_reset_code: count,
            password_reset: count,
          }),
        ),
        since: dateTime,
        until: dateTime,
      }),
    ),
    readAt: nullableDateTime,
    archivedAt: nullableDateTime,
    createdAt: dateTime,
  }),
);

// NOTE: fazer-ai/projects#1350. What a row of several notifications of one task says besides its newest.
const NotificationGroupSchema = t.Object({
  count,
  ids: t.Array(t.String()),
  actors: t.Array(PrincipalBadgeSchema),
  path: nullableString,
  items: t.Array(NotificationSchema),
  moreComments: count,
});

export const NotificationsPageSchema = offsetPageSchema(
  t.Intersect([
    NotificationSchema,
    t.Object({ group: t.Nullable(NotificationGroupSchema) }),
  ]),
  { unread: count, kindUnread: count, nextCursor: nullableString },
);
