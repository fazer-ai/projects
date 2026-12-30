import { t } from "elysia";
import { ActorVia, EntityType } from "@/../generated/prisma/enums";
import { PrincipalBadgeSchema } from "@/api/features/core/principals/principals.schemas";
import {
  component,
  dateTime,
  jsonObject,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const ActivitySchema = component(
  "Activity",
  t.Object({
    id: t.String(),
    at: dateTime,
    actor: t.Nullable(PrincipalBadgeSchema),
    via: literalUnion(Object.values(ActorVia)),
    keyId: nullableString,
    oauthClientId: nullableString,
    action: t.String(),
    entityType: literalUnion(Object.values(EntityType)),
    entityId: t.String(),
    before: t.Nullable(jsonObject()),
    after: t.Nullable(jsonObject()),
    meta: t.Nullable(jsonObject()),
    redacted: t.Boolean(),
  }),
);
