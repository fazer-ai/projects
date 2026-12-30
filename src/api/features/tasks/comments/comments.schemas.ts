import { t } from "elysia";
import {
  ActorVia,
  NotificationChannel,
  UserKind,
} from "@/../generated/prisma/enums";
import {
  ImportedAuthorSchema,
  PrincipalOwnerSchema,
  PrincipalRefSchema,
  WithoutAccessSchema,
} from "@/api/features/core/principals/principals.schemas";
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

export const CommentSchema = component(
  "Comment",
  t.Object({
    id: t.String(),
    entityType: literalUnion(["TASK", "PROJECT"]),
    entityId: t.String(),
    authorId: t.String(),
    author: t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      kind: literalUnion(Object.values(UserKind)),
      avatarUrl: nullableString,
      ownerId: nullableString,
      owner: t.Optional(t.Nullable(PrincipalOwnerSchema)),
    }),
    authorVia: literalUnion(Object.values(ActorVia)),
    importedAuthor: t.Nullable(ImportedAuthorSchema),
    body: t.String(),
    mentionUserIds: t.Array(t.String()),
    mentionedHandles: t.Array(t.String()),
    editedAt: nullableDateTime,
    editedBy: t.Nullable(PrincipalRefSchema),
    createdAt: dateTime,
    updatedAt: dateTime,
    reactions: t.Array(
      t.Object({
        emoji: t.String(),
        count: count,
        users: t.Array(PrincipalRefSchema),
      }),
    ),
    parentId: nullableString,
    mergedFrom: t.Nullable(t.Object({ id: t.String() })),
  }),
);

export const WrittenCommentSchema = extend(CommentSchema, {
  withoutAccess: WithoutAccessSchema,
});

export const CommentThreadPageSchema = component(
  "CommentThreadPage",
  offsetPageSchema(
    extend(CommentSchema, {
      replies: t.Array(CommentSchema),
      repliesCount: count,
      deleted: t.Boolean(),
    }),
  ),
);

export const CommentOutcomesSchema = t.Array(
  t.Object({
    handle: t.String(),
    channel: t.Nullable(literalUnion(Object.values(NotificationChannel))),
    outcome: literalUnion([
      "removed",
      "kept_read",
      "kept_as_comment",
      "not_sent",
      "pushed",
      "emailed",
    ]),
  }),
);
