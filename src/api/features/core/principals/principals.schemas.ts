import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import { ScopeSchema } from "@/api/features/core/api-keys/api-keys.http";
import { docText } from "@/api/lib/openapi";
import { pageSchema } from "@/api/lib/page-schema";

// NOTE: fazer-ai/projects#337. What `owner` holds wherever a principal is answered, published as the
// `PrincipalOwner` component (`src/api/index.ts`). Doc-only: the routes that answer a principal
// declare `response: errors(...)`, which replaces their documented 2xx (see `src/api/lib/openapi.ts`),
// so their descriptions point at the component instead.

export const PrincipalOwnerSchema = t.Object(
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
  kind: t.String(),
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
      role: t.String(),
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
