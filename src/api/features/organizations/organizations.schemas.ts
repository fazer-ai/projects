import { t } from "elysia";
import { OrgRole } from "@/../generated/prisma/enums";
import {
  PersonRefSchema,
  PrincipalOwnerSchema,
} from "@/api/features/core/principals/principals.schemas";
import {
  component,
  count,
  dateTime,
  nullableDateTime,
  nullableString,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const OrganizationSummarySchema = component(
  "OrganizationSummary",
  t.Object({
    id: t.String(),
    slug: t.String(),
    name: t.String(),
    role: literalUnion(Object.values(OrgRole)),
    suspended: t.Boolean(),
  }),
);

export const OrganizationSchema = component(
  "Organization",
  t.Object({
    id: t.String(),
    slug: t.String(),
    name: t.String(),
    role: t.Nullable(literalUnion(Object.values(OrgRole))),
  }),
);

export const OrganizationMemberSchema = component(
  "OrganizationMember",
  t.Object({
    id: t.String(),
    handle: t.String(),
    name: nullableString,
    email: nullableString,
    avatarUrl: nullableString,
    owner: t.Nullable(PrincipalOwnerSchema),
    deactivated: t.Boolean(),
    role: literalUnion(Object.values(OrgRole)),
    joinedAt: dateTime,
    agents: t.Array(PersonRefSchema),
  }),
);

export const OrganizationInviteSchema = component(
  "OrganizationInvite",
  t.Object({
    id: t.String(),
    email: t.String(),
    role: literalUnion(["admin", "member"]),
    expiresAt: dateTime,
    createdAt: dateTime,
    expired: t.Boolean(),
    invitedBy: PersonRefSchema,
  }),
);

export const InvitePreviewSchema = t.Object({
  organization: t.Object({ name: t.String(), slug: t.String() }),
  invitedBy: t.Object({ name: nullableString, handle: t.String() }),
  role: literalUnion(["admin", "member"]),
  email: t.String(),
  expiresAt: dateTime,
  state: literalUnion(["open", "expired", "revoked", "accepted"]),
});

export const AgentInstructionsSchema = t.Object({
  text: t.String(),
  maxLength: count,
  updatedAt: nullableDateTime,
  updatedBy: t.Nullable(
    t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      avatarUrl: nullableString,
      owner: t.Nullable(PrincipalOwnerSchema),
    }),
  ),
});
