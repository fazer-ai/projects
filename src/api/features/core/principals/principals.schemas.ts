import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import { OrgRole, UserKind, UserRole } from "@/../generated/prisma/enums";
import { ScopeSchema } from "@/api/features/core/api-keys/api-keys.http";
import { docText } from "@/api/lib/openapi";
import { pageSchema } from "@/api/lib/page-schema";
import {
  component,
  dateTime,
  nullableDateTime,
  nullableString,
  offsetPageSchema,
} from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#337. What `owner` holds wherever a principal is answered. Doc-only, like every
// success schema (docs/openapi.md, "Success bodies").

export const PrincipalOwnerSchema = component(
  "PrincipalOwner",
  t.Object(
    {
      id: t.String(),
      handle: t.String(),
      name: t.Nullable(t.String()),
      avatarUrl: t.Nullable(
        t.String({
          description: docText(
            "openapi.principals.theOwnerSPictureDrawn",
            "The owner's picture, drawn in a badge on the agent's avatar; null without one.",
          ),
        }),
      ),
    },
    {
      description: docText(
        "openapi.principals.thePersonAnAgentWorks",
        "The person an agent works for. Every response that carries a principal has it as `owner`, null for a human.",
      ),
    },
  ),
);

// NOTE: fazer-ai/projects#985. What `GET /v1/admin/agents` answers, published as its 200 (doc-only,
// under `detail.responses`) and checked against real answers by
// integration-tests/offset-pagination.test.ts so the two cannot drift apart.
const nullableDate = t.Nullable(t.String({ format: "date-time" }));

export const OversightApiKeySchema = t.Object({
  id: t.String(),
  name: t.String(),
  prefix: t.String(),
  scopes: t.Array(ScopeSchema),
  instanceOperator: t.Boolean(),
  expiresAt: nullableDate,
  revokedAt: nullableDate,
  lastUsedAt: nullableDate,
  createdAt: t.String({ format: "date-time" }),
});

export const OversightAgentSchema = t.Object({
  id: t.String(),
  handle: t.String(),
  name: t.Nullable(t.String()),
  kind: literalUnion(Object.values(UserKind)),
  timezone: t.String(),
  ownerId: t.Nullable(t.String()),
  avatarUrl: t.Nullable(t.String()),
  isDefault: t.Boolean(),
  deactivatedAt: nullableDate,
  createdAt: t.String({ format: "date-time" }),
  owner: t.Nullable(
    t.Object({
      id: t.String(),
      handle: t.String(),
      name: t.Nullable(t.String()),
      email: t.Nullable(t.String()),
      role: literalUnion(Object.values(UserRole)),
      deactivatedAt: nullableDate,
    }),
  ),
  apiKeys: t.Array(OversightApiKeySchema),
});

export const OversightPageSchema = pageSchema("data", OversightAgentSchema, {
  liveAdminKeys: Type.Integer({ minimum: 0 }),
  liveAt: t.String({ format: "date-time" }),
  nextAdminExpiry: nullableDate,
});

export const OrganizationRefSchema = component(
  "OrganizationRef",
  t.Object({ id: t.String(), slug: t.String(), name: t.String() }),
);

export const MeSchema = component(
  "Me",
  t.Object({
    organization: t.Nullable(
      t.Object({
        slug: t.String(),
        name: t.String(),
        role: t.Nullable(literalUnion(Object.values(OrgRole))),
        agentInstructions: nullableString,
      }),
    ),
    user: t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      email: nullableString,
      kind: literalUnion(Object.values(UserKind)),
      role: literalUnion(Object.values(UserRole)),
      timezone: t.String(),
      ownerId: nullableString,
      avatarUrl: nullableString,
      owner: t.Nullable(PrincipalOwnerSchema),
    }),
    via: literalUnion(["MCP", "WEB", "API_KEY"]),
    scopes: t.Array(ScopeSchema),
    today: t.String(),
    todayWeekday: literalUnion([
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ]),
    locale: t.Nullable(literalUnion(["pt-BR", "en"])),
  }),
);

export const PrincipalSchema = component(
  "Principal",
  t.Object({
    id: t.String(),
    handle: t.String(),
    name: nullableString,
    kind: literalUnion(Object.values(UserKind)),
    timezone: t.String(),
    avatarUrl: nullableString,
    owner: t.Nullable(PrincipalOwnerSchema),
  }),
);

export const ImportedAuthorSchema = component(
  "ImportedAuthor",
  t.Object({ name: t.String(), source: t.String() }),
);

export const PrincipalBadgeSchema = component(
  "PrincipalBadge",
  t.Object({
    id: t.String(),
    handle: t.String(),
    name: nullableString,
    kind: literalUnion(Object.values(UserKind)),
    avatarUrl: nullableString,
    owner: t.Nullable(PrincipalOwnerSchema),
  }),
);

export const PersonRefSchema = component(
  "PersonRef",
  t.Object({ id: t.String(), handle: t.String(), name: nullableString }),
);

export const AgentSchema = component(
  "Agent",
  t.Object({
    id: t.String(),
    handle: t.String(),
    name: nullableString,
    kind: literalUnion(Object.values(UserKind)),
    timezone: t.String(),
    ownerId: nullableString,
    avatarUrl: nullableString,
    isDefault: t.Boolean(),
    deactivatedAt: nullableDateTime,
    createdAt: dateTime,
  }),
);

export const ApiKeySchema = component(
  "ApiKey",
  t.Object({
    id: t.String(),
    name: t.String(),
    prefix: t.String(),
    scopes: t.Array(ScopeSchema),
    instanceOperator: t.Boolean(),
    expiresAt: nullableDateTime,
    revokedAt: nullableDateTime,
    lastUsedAt: nullableDateTime,
    createdAt: dateTime,
  }),
);

export const PrincipalRefSchema = component(
  "PrincipalRef",
  t.Object({
    id: t.String(),
    handle: t.String(),
    name: nullableString,
    kind: literalUnion(Object.values(UserKind)),
  }),
);

export const AvatarUrlSchema = t.Object({ avatarUrl: nullableString });

const PersonFields = {
  id: t.String(),
  handle: t.String(),
  name: nullableString,
  email: nullableString,
  kind: literalUnion(Object.values(UserKind)),
  avatarUrl: nullableString,
  owner: t.Nullable(PrincipalOwnerSchema),
};

export const PeoplePageSchema = offsetPageSchema(t.Object(PersonFields));

export const ProjectPeoplePageSchema = offsetPageSchema(
  t.Object({ ...PersonFields, hasAccess: t.Boolean() }),
);

// NOTE: fazer-ai/projects#1126. Of the people a write assigned or mentioned, the ones who cannot see where.
export const WithoutAccessSchema = t.Array(
  component(
    "PersonWithoutAccess",
    t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      kind: literalUnion(Object.values(UserKind)),
      as: t.Array(literalUnion(["assigned", "mentioned"])),
    }),
  ),
);
