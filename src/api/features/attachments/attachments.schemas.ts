import { t } from "elysia";
import { AttachmentStatus } from "@/../generated/prisma/enums";
import { PrincipalRefSchema } from "@/api/features/core/principals/principals.schemas";
import {
  component,
  count,
  dateTime,
  mapOf,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const AttachmentSchema = component(
  "Attachment",
  t.Object({
    id: t.String(),
    taskId: t.String(),
    commentId: nullableString,
    fileName: t.String(),
    contentType: t.String(),
    size: count,
    sha256: nullableString,
    status: literalUnion(Object.values(AttachmentStatus)),
    uploadedBy: t.Nullable(PrincipalRefSchema),
    url: t.String(),
    preview: t.Boolean(),
    previewKind: t.Nullable(
      literalUnion([
        "text",
        "json",
        "image",
        "audio",
        "video",
        "pdf",
        "markdown",
        "csv",
        "tsv",
      ]),
    ),
    createdAt: dateTime,
    completedAt: nullableDateTime,
  }),
);

export const AttachmentUploadSchema = t.Object({
  attachment: AttachmentSchema,
  upload: t.Nullable(
    t.Object({
      method: t.Literal("PUT"),
      url: t.String(),
      headers: mapOf(t.String()),
      expiresAt: dateTime,
    }),
  ),
});
