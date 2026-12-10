import {
  bearerTokenOf,
  hasBearer,
  verifiedApiKeyFor,
} from "@/api/features/core/api-keys/api-keys.request";
import {
  isAccessTokenShape,
  verifyAccessToken,
} from "@/api/features/mcp/oauth/tokens";
import {
  apiKeyPrincipal,
  inItsOrganization,
  type Principal,
} from "@/api/lib/auth";
import { ServiceUnavailableError } from "@/api/lib/errors";
import logger from "@/api/lib/logger";
import { refuseSuspendedOrganization } from "@/api/lib/organization-suspension";

// NOTE: The MCP transport takes two credentials, both as `Authorization: Bearer`: an agent's API
// key (`fzp_...`), and an OAuth access token issued to an agent by this app's authorization server
// (`fzpat_...`, fazer-ai/projects#190). The prefix picks the resolver, so a key never costs an
// OAuth lookup and the other way around. Either way the principal is the AGENT, `via: "MCP"`.
//
// The session cookie is never consulted, even when the request carries one: an MCP client is not
// a browser, and a credential that fails must not quietly act as whoever is logged in on the same
// machine.
//
// The key path is the SAME verification the REST guard uses (`verifiedApiKeyFor`, memoized per
// Request), so the rate limiter and this resolver pay for one lookup, the owner is re-read from the
// database on every call, and a database failure surfaces as the retryable 503. The OAuth path
// re-reads the token, the agent and its owner on every call for the same reasons.
// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). A credential of an organization the
// instance operator suspended is refused with 403 `organization_suspended`, as on REST.
// `authenticated` runs for a credential that resolved, before the suspension is read, so the access
// record of the Marco Civil is written for a refused one too (Codex r1 on #895).
export async function resolveMcpPrincipal(
  request: Request,
  authenticated?: (principal: Principal) => void,
): Promise<Principal | null> {
  const principal = await resolveMcpCredential(request);
  if (principal) {
    authenticated?.(principal);
    await refuseSuspendedOrganization(principal.orgId);
  }
  return principal;
}

async function resolveMcpCredential(
  request: Request,
): Promise<Principal | null> {
  if (!hasBearer(request)) return null;
  const token = bearerTokenOf(request) ?? "";
  if (isAccessTokenShape(token)) {
    try {
      const principal = await verifyAccessToken(token, "MCP");
      return principal ? inItsOrganization(principal) : null;
    } catch (error) {
      logger.warn(
        { error },
        "OAuth token lookup failed; treating as transient",
      );
      throw new ServiceUnavailableError();
    }
  }
  const verified = await verifiedApiKeyFor(request);
  // NOTE: fazer-ai/projects#648. The tool calls run in the key's organization.
  return verified ? inItsOrganization(apiKeyPrincipal(verified, "MCP")) : null;
}
