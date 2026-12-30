import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import {
  ExportScope,
  ImportStatus,
  UserKind,
} from "@/../generated/prisma/enums";
import {
  component,
  count,
  dateTime,
  jsonObject,
  mapOf,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const ImportPlanSchema = component(
  "ImportPlan",
  t.Object({
    source: t.String(),
    restore: t.Boolean(),
    personal: t.Nullable(
      t.Object({ recipientId: t.String(), exporter: t.Boolean() }),
    ),
    files: t.Object({
      count: count,
      bytes: count,
      usedBytes: t.String(),
      allowedBytes: nullableString,
      fits: t.Boolean(),
    }),
    people: t.Array(
      t.Object({
        sourceId: t.String(),
        name: nullableString,
        email: nullableString,
        kind: literalUnion(Object.values(UserKind)),
        userId: nullableString,
        matchedBy: t.Nullable(literalUnion(["email", "hand"])),
      }),
    ),
    counts: mapOf(count),
    viewsSkipped: t.Array(
      t.Object({ sourceId: t.String(), name: t.String(), reason: t.String() }),
    ),
    losses: t.Array(
      t.Object({ kind: t.String(), sourceRef: t.String(), detail: t.String() }),
    ),
    refused: t.Nullable(
      t.Union([
        t.Object({ code: t.Literal("not_admin") }),
        t.Object({
          code: t.Literal("personal_project"),
          sourceRef: t.String(),
        }),
        t.Object({
          code: t.Literal("personal_archive_shape"),
          sourceRef: nullableString,
        }),
        t.Object({
          code: t.Literal("archive_too_large"),
          size: count,
          limit: Type.Integer(),
        }),
        t.Object({
          code: t.Literal("too_many_tasks"),
          count: count,
          limit: Type.Integer(),
        }),
        t.Object({
          code: t.Literal("workflow_invalid"),
          sourceRef: t.String(),
          detail: t.String(),
        }),
        t.Object({ code: t.Literal("no_projects_source") }),
      ]),
    ),
  }),
);

export const ImportRunSchema = component(
  "ImportRun",
  t.Object({
    id: t.String(),
    status: literalUnion(Object.values(ImportStatus)),
    source: t.String(),
    scope: t.Nullable(literalUnion(Object.values(ExportScope))),
    withoutFiles: t.Boolean(),
    parentId: nullableString,
    requestedById: nullableString,
    error: nullableString,
    plan: t.Nullable(ImportPlanSchema),
    report: t.Nullable(jsonObject()),
    createdAt: dateTime,
    appliedAt: nullableDateTime,
    finishedAt: nullableDateTime,
    resumable: t.Boolean(),
    undo: t.Nullable(
      t.Object({
        requestedAt: dateTime,
        paused: nullableString,
        removed: mapOf(count),
        left: mapOf(count),
      }),
    ),
    undoUntil: nullableDateTime,
  }),
);

export const ImportUndoSchema = t.Object({
  run: ImportRunSchema,
  items: mapOf(count),
  added: t.Object({
    tasks: t.Array(t.Object({ id: t.String(), title: t.String() })),
    moreTasks: t.Boolean(),
    comments: count,
    commentList: t.Array(
      t.Object({
        on: literalUnion(["project", "task"]),
        id: t.String(),
        title: t.String(),
        excerpt: t.String(),
      }),
    ),
    moreComments: t.Boolean(),
    reactions: count,
  }),
});

export const ImportUploadSchema = t.Object({
  run: ImportRunSchema,
  upload: t.Object({
    url: t.String(),
    method: t.Literal("PUT"),
    headers: mapOf(t.String()),
    expiresAt: dateTime,
  }),
});
