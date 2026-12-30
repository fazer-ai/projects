import { t } from "elysia";
import { OAuthResource } from "@/../generated/prisma/enums";
import { ScopeSchema } from "@/api/features/core/api-keys/api-keys.http";
import { OrganizationRefSchema } from "@/api/features/core/principals/principals.schemas";
import { count, nullableString } from "@/api/lib/response-schemas";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const OAuthTokenSchema = t.Object({
  access_token: t.String(),
  token_type: t.Literal("Bearer"),
  expires_in: count,
  refresh_token: t.String(),
  scope: t.String(),
});

export const OAuthConsentSchema = t.Object({
  clientName: t.String(),
  unverified: t.Boolean(),
  resource: literalUnion(Object.values(OAuthResource)),
  redirectHost: t.String(),
  scopes: t.Array(ScopeSchema),
  optInScopes: t.Array(ScopeSchema),
  operatorOption: t.Boolean(),
  accountEmail: nullableString,
  organization: OrganizationRefSchema,
  organizations: t.Array(t.Object({ slug: t.String(), name: t.String() })),
  agents: t.Array(
    t.Object({
      id: t.String(),
      handle: t.String(),
      name: nullableString,
      isDefault: t.Boolean(),
      connected: t.Boolean(),
    }),
  ),
  preselectedAgentId: nullableString,
  csrfToken: t.String(),
});

export const OAuthClientSchema = t.Object({
  client_id: t.String(),
  client_id_issued_at: count,
  client_name: t.String(),
  redirect_uris: t.Array(t.String()),
  grant_types: t.Array(t.String()),
  response_types: t.Array(t.String()),
  token_endpoint_auth_method: t.String(),
});
