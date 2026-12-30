import { t } from "elysia";
import { SubscriptionReason } from "@/../generated/prisma/enums";
import { PrincipalBadgeSchema } from "@/api/features/core/principals/principals.schemas";
import { component, dateTime } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const SubscriberSchema = component(
  "Subscriber",
  t.Object({
    user: PrincipalBadgeSchema,
    reason: literalUnion(Object.values(SubscriptionReason)),
    reasons: t.Array(literalUnion(Object.values(SubscriptionReason))),
    createdAt: dateTime,
  }),
);
