import { t } from "elysia";
import {
  ExportScope,
  ExportStatus,
  PersonalExportRequestReason,
} from "@/../generated/prisma/enums";
import {
  PersonRefSchema,
  PrincipalRefSchema,
} from "@/api/features/core/principals/principals.schemas";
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

export const ExportSchema = component(
  "Export",
  t.Object({
    id: t.String(),
    scope: literalUnion(Object.values(ExportScope)),
    status: literalUnion(Object.values(ExportStatus)),
    includeAttachments: t.Boolean(),
    requestedBy: t.Nullable(PrincipalRefSchema),
    fileName: nullableString,
    size: t.Nullable(count),
    counts: t.Nullable(mapOf(count)),
    error: nullableString,
    createdAt: dateTime,
    startedAt: nullableDateTime,
    finishedAt: nullableDateTime,
    expiresAt: nullableDateTime,
    downloadUrl: nullableString,
  }),
);

export const PersonalExportRequestsSchema = component(
  "PersonalExportRequests",
  t.Object({
    canRequest: t.Boolean(),
    nextRequestAt: nullableDateTime,
    recipients: count,
    last: t.Nullable(
      t.Object({
        asked: count,
        exported: count,
        id: t.String(),
        createdAt: dateTime,
        reason: literalUnion(Object.values(PersonalExportRequestReason)),
        deletionDueAt: nullableDateTime,
        requestedBy: t.Nullable(PersonRefSchema),
      }),
    ),
  }),
);
