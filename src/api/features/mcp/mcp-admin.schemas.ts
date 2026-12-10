import { t } from "elysia";
import { ScopeSchema } from "@/api/features/core/api-keys/api-keys.http";
import { pageSchema } from "@/api/lib/page-schema";

// NOTE: fazer-ai/projects#985. What the operator's MCP lists answer, published as their 200 (doc-only,
// under `detail.responses`, see `jsonResponse`), and checked against real answers by
// integration-tests/offset-pagination.test.ts so the two cannot drift apart.

export const McpClientSchema = t.Object({
  clientId: t.String(),
  name: t.String(),
  redirectUris: t.Array(t.String()),
  firstParty: t.Boolean(),
  dynamicallyRegistered: t.Boolean(),
  unverified: t.Boolean(),
  createdAt: t.String({ format: "date-time" }),
});

export const McpTokenSchema = t.Object({
  id: t.String(),
  clientId: t.String(),
  clientName: t.String(),
  agentId: t.String(),
  agentHandle: t.String(),
  ownerHandle: t.Nullable(t.String()),
  ownerEmail: t.Nullable(t.String()),
  scopes: t.Array(ScopeSchema),
  createdAt: t.String({ format: "date-time" }),
  expiresAt: t.String({ format: "date-time" }),
});

export const McpClientsPageSchema = pageSchema("clients", McpClientSchema);
export const McpTokensPageSchema = pageSchema("tokens", McpTokenSchema);
