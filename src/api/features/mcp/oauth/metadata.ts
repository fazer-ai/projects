import config from "@/config";
import { OAUTH_SCOPES } from "./scopes";

// NOTE: OAuth discovery. Clients fetch these at the ISSUER ROOT, not under /api, so src/app.ts
// mounts them ahead of the SPA catch-all, or they would get index.html.

// NOTE: fazer-ai/projects#847 (docs/mcp.md, "Two addresses at once"). The authorization server
// answers as PUBLIC_URL, the canonical, and as every origin of PUBLIC_URL_ALIASES, so a move to a
// new address keeps the clients connected on the old one working while others connect on the new.
// Each origin is an issuer of its own with its own two resources; `originOf` picks the one a request
// came on, and a host outside the list is answered as the canonical, never as itself.
export function canonicalOrigin(): string {
  return config.publicUrl.replace(/\/$/, "");
}

export function oauthOrigins(): string[] {
  const canonical = canonicalOrigin();
  return [
    canonical,
    ...config.publicUrlAliases.filter((alias) => alias !== canonical),
  ];
}

const hostOf = (origin: string): string => new URL(origin).host;

// NOTE: The host is the `Host` header, which the ingress passes through as the browser or the client
// sent it (Traefik's passHostHeader), and never `X-Forwarded-Host`, which a proxy that does not
// manage it forwards as the client wrote it. It only ever SELECTS one of the configured origins, so
// the scheme and the spelling are the configuration's: TLS ends at the ingress, and the request URL
// the app sees is http.
export function originOf(request: Request | undefined): string {
  if (!request) return canonicalOrigin();
  let host = request.headers.get("host");
  if (!host) {
    try {
      host = new URL(request.url).host;
    } catch {
      return canonicalOrigin();
    }
  }
  const wanted = host.toLowerCase();
  return (
    oauthOrigins().find((origin) => hostOf(origin) === wanted) ??
    canonicalOrigin()
  );
}

export const MCP_PATH = "/api/mcp";
export const REST_PATH = "/api/v1";

export function issuerUrl(origin: string = canonicalOrigin()): string {
  return origin;
}

// NOTE: The two protected resources (RFC 8707 / RFC 9728): the MCP server and the REST API
// (fazer-ai/projects#455). A token is minted for one of them, records which, and opens that one and
// nothing else, so a grant approved for an MCP client never opens the REST API on the side.
// /authorize and /token refuse a `resource` that names anything else.
export type OAuthResource = "MCP" | "REST";

const RESOURCE_PATHS: Record<OAuthResource, string> = {
  MCP: MCP_PATH,
  REST: REST_PATH,
};

export function resourceId(
  resource: OAuthResource,
  origin: string = canonicalOrigin(),
): string {
  return `${origin}${RESOURCE_PATHS[resource]}`;
}

export function mcpResourceId(): string {
  return resourceId("MCP");
}

export function protectedResourceMetadataUrl(
  resource: OAuthResource = "MCP",
  origin: string = canonicalOrigin(),
): string {
  return `${origin}/.well-known/oauth-protected-resource${RESOURCE_PATHS[resource]}`;
}

export function authServerMetadata(origin: string = canonicalOrigin()) {
  const b = origin;
  return {
    issuer: b,
    authorization_endpoint: `${b}${MCP_PATH}/oauth/authorize`,
    token_endpoint: `${b}${MCP_PATH}/oauth/token`,
    ...(config.mcp.dcrEnabled
      ? { registration_endpoint: `${b}${MCP_PATH}/oauth/register` }
      : {}),
    scopes_supported: [...OAUTH_SCOPES],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    // NOTE: `iss` is on every authorization response (RFC 9207), but
    // `authorization_response_iss_parameter_supported` is deliberately NOT advertised: rmcp-based
    // clients (OpenAI Codex) then require the callback `iss` and drop it before validating it, so
    // login fails as "missing required issuer" (openai/codex#31573).
  };
}

export function protectedResourceMetadata(
  resource: OAuthResource = "MCP",
  origin: string = canonicalOrigin(),
) {
  return {
    resource: resourceId(resource, origin),
    authorization_servers: [origin],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
  };
}

// NOTE: RFC 8707 §2: an absent indicator is the default resource, the MCP server, which is what
// every client connected before the REST resource existed sends (nothing); a present one must name
// one of the two (a trailing slash is not a different resource), on any of the origins
// (fazer-ai/projects#847): the same server answers on all of them, and what a token opens is the
// resource, never the host it was named on. Null for anything else.
export function resourceNamed(
  resource: string | null | undefined,
): OAuthResource | null {
  if (!resource) return "MCP";
  const norm = (s: string) => s.replace(/\/$/, "");
  for (const origin of oauthOrigins()) {
    for (const known of Object.keys(RESOURCE_PATHS) as OAuthResource[]) {
      if (norm(resource) === norm(resourceId(known, origin))) return known;
    }
  }
  return null;
}
