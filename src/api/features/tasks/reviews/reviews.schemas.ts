import { t } from "elysia";
import { ReviewOnApprove, UserKind } from "@/../generated/prisma/enums";
import {
  PrincipalBadgeSchema,
  PrincipalOwnerSchema,
} from "@/api/features/core/principals/principals.schemas";
import {
  component,
  dateTime,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const TaskReviewSchema = component(
  "TaskReview",
  t.Object({
    id: t.String(),
    approver: t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      kind: literalUnion(Object.values(UserKind)),
      ownerId: nullableString,
      avatarUrl: nullableString,
      owner: t.Optional(t.Nullable(PrincipalOwnerSchema)),
    }),
    requestedBy: t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      kind: literalUnion(Object.values(UserKind)),
      ownerId: nullableString,
      owner: t.Optional(t.Nullable(PrincipalOwnerSchema)),
    }),
    requestedAt: dateTime,
    note: nullableString,
    onApprove: literalUnion(Object.values(ReviewOnApprove)),
    approverToldToday: t.Boolean(),
    nudgeAvailableAt: nullableDateTime,
  }),
);

export const TaskApprovalSchema = component(
  "TaskApproval",
  t.Object({ by: PrincipalBadgeSchema, approvedAt: dateTime }),
);
