import type { Prisma } from "@/../generated/prisma/client";
import type { Scope } from "@/api/lib/auth";
import { setOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";
import { type OAuthResource, resourceNamed } from "./metadata";
import { constantTimeEqual, newSecret, pkceS256, sha256 } from "./secrets";
import {
  ADMIN_GRANT_TTL_MS,
  effectiveScopes,
  issueAccessToken,
  liveAgent,
  lockGrant,
  REFRESH_TOKEN_PREFIX,
  REFRESH_TTL_MS,
  revokeAgentClientTokens,
} from "./tokens";

// NOTE: The authorization_code and refresh_token grants. What makes them safe, each pinned by an
// integration test:
//   - a code is single-use (compare-and-swap on `consumed_at`), bound to the client, the
//     redirect_uri and the PKCE challenge, and dies in ten minutes;
//   - a refresh token rotates on every use, and presenting one that was already rotated revokes
//     everything the agent holds for that client, so a leaked token is good for at most one
//     exchange, and the next exchange by either party signs both out;
//   - both re-read the agent and its owner, so a deactivation stops the grant, and a demotion
//     narrows the scopes a refresh can carry.

const CODE_TTL_MS = 10 * 60_000;

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_grant"
  | "invalid_client"
  | "invalid_target"
  | "unsupported_grant_type";

// NOTE: OAuth's own error vocabulary (RFC 6749 §5.2), which clients switch on, so the token
// endpoint answers `{ error: "invalid_grant" }` rather than a translated sentence.
export class OAuthError extends Error {
  constructor(
    readonly code: OAuthErrorCode,
    readonly status = 400,
  ) {
    super(code);
    this.name = "OAuthError";
  }
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

// NOTE: The caller holds the pair's lock (`lockGrant`).
export async function createAuthorizationCode(
  db: Prisma.TransactionClient,
  params: {
    clientId: string;
    agentId: bigint;
    orgId: bigint;
    redirectUri: string;
    scopes: Scope[];
    codeChallenge: string;
    resource: string | null;
  },
): Promise<string> {
  const code = newSecret();
  await db.mcpOAuthAuthorizationCode.create({
    data: {
      codeHash: sha256(code),
      clientId: params.clientId,
      agentId: params.agentId,
      orgId: params.orgId,
      redirectUri: params.redirectUri,
      scopes: params.scopes,
      codeChallenge: params.codeChallenge,
      resource: params.resource,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    },
  });
  return code;
}

async function issuePair(
  db: Prisma.TransactionClient,
  args: {
    clientId: string;
    agentId: bigint;
    // NOTE: The grant's organization, carried from the code through every rotation.
    orgId: bigint;
    scopes: Scope[];
    resource: OAuthResource;
    refreshExpiresAt: Date;
  },
): Promise<TokenResponse> {
  const access = await issueAccessToken(db, {
    ...args,
    notAfter: args.refreshExpiresAt,
  });
  const refreshToken = newSecret(REFRESH_TOKEN_PREFIX);
  await db.mcpOAuthRefreshToken.create({
    data: {
      tokenHash: sha256(refreshToken),
      clientId: args.clientId,
      agentId: args.agentId,
      orgId: args.orgId,
      scopes: args.scopes,
      resource: args.resource,
      expiresAt: args.refreshExpiresAt,
    },
  });
  return {
    access_token: access.token,
    token_type: "Bearer",
    expires_in: access.expiresIn,
    refresh_token: refreshToken,
    scope: args.scopes.join(" "),
  };
}

// NOTE: A grant carrying `admin` ends seven days after its first exchange and rotation keeps that
// end; any other grant gets the full refresh lifetime on every rotation.
function refreshEnd(scopes: Scope[], previousEnd: Date | null): Date {
  if (scopes.includes("admin")) {
    return previousEnd ?? new Date(Date.now() + ADMIN_GRANT_TTL_MS);
  }
  return new Date(Date.now() + REFRESH_TTL_MS);
}

export async function exchangeAuthorizationCode(params: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  // NOTE: The `resource` the /token request named, already read (absent is the default, MCP). It
  // must be the one the code was authorized for: a code never mints a token for the other resource.
  resource: OAuthResource;
}): Promise<TokenResponse> {
  // NOTE: fazer-ai/projects#648. The code is what names the organization, so it is looked up by its
  // hash through the system client, and the rest of the request acts in the code's organization.
  const row = await systemPrisma.mcpOAuthAuthorizationCode.findUnique({
    where: { codeHash: sha256(params.code) },
  });
  if (row) setOrganization(row.orgId, null);
  if (
    !row ||
    row.consumedAt ||
    row.expiresAt.getTime() <= Date.now() ||
    row.clientId !== params.clientId ||
    row.redirectUri !== params.redirectUri ||
    !constantTimeEqual(pkceS256(params.codeVerifier), row.codeChallenge)
  ) {
    throw new OAuthError("invalid_grant");
  }
  const resource = resourceNamed(row.resource);
  if (!resource || resource !== params.resource) {
    throw new OAuthError("invalid_target");
  }
  const pair = await prisma.$transaction(async (tx) => {
    if (!(await lockGrant(tx, row.agentId, row.clientId))) return null;
    // NOTE: Read under the agent's row lock, so a deactivation or a demotion committed a moment
    // ago is seen, and one still in flight waits for this to commit and then revokes it.
    const live = await liveAgent(row.agentId, row.orgId, tx);
    if (!live) return null;
    const scopes = effectiveScopes(row.scopes, live.ownerOrgRole);
    const consumed = await tx.mcpOAuthAuthorizationCode.updateMany({
      // NOTE: The expiry again, under the lock: a code that expired while this waited for it does
      // not exchange.
      where: { id: row.id, consumedAt: null, expiresAt: { gt: new Date() } },
      data: { consumedAt: new Date() },
    });
    if (consumed.count === 0) return null;
    return issuePair(tx, {
      clientId: row.clientId,
      agentId: row.agentId,
      orgId: row.orgId,
      scopes,
      resource,
      refreshExpiresAt: refreshEnd(scopes, null),
    });
  });
  if (!pair) throw new OAuthError("invalid_grant");
  return pair;
}

// NOTE: Cuts the agent+client pair off entirely, access tokens included: revoking only the refresh
// tokens left whatever access token the thief already minted working for its 15 minutes.
async function revokeGrant(row: {
  agentId: bigint;
  clientId: string;
}): Promise<void> {
  await prisma.$transaction((tx) =>
    revokeAgentClientTokens(tx, row.agentId, row.clientId),
  );
}

// NOTE: The replay revocation, re-decided under the pair's lock: the token was read before it, and
// a disconnect plus a reconnect may have landed in between. Already revoked, the token belonged to
// the connection that ended, and sweeping the pair now would cut off the one approved since.
async function revokeReplayedGrant(row: {
  id: bigint;
  agentId: bigint;
  clientId: string;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockGrant(tx, row.agentId, row.clientId);
    const current = await tx.mcpOAuthRefreshToken.findUnique({
      where: { id: row.id },
      select: { revokedAt: true },
    });
    if (!current || current.revokedAt) return;
    await revokeAgentClientTokens(tx, row.agentId, row.clientId);
  });
}

export async function refreshAccessToken(params: {
  refreshToken: string;
  clientId: string;
  // NOTE: The `resource` the request named, when it named one: it must be the grant's own. Absent,
  // the grant keeps its resource, so a client that never sends the parameter keeps working.
  resource: OAuthResource | null;
}): Promise<TokenResponse> {
  // NOTE: fazer-ai/projects#648. As the code exchange: the token names the organization.
  const row = await systemPrisma.mcpOAuthRefreshToken.findUnique({
    where: { tokenHash: sha256(params.refreshToken) },
  });
  if (row) setOrganization(row.orgId, null);
  if (!row || row.clientId !== params.clientId) {
    throw new OAuthError("invalid_grant");
  }
  if (params.resource && params.resource !== row.resource) {
    throw new OAuthError("invalid_target");
  }
  // NOTE: A revoked token is just refused. Every revocation (a disconnect, a replay caught, a
  // deactivation) stamps every refresh token of the pair, rotated ones included, so a revoked token
  // belongs to a connection that already ended; revoking the pair again for it would cut off the
  // connection the person approved since, and anyone holding an old token could do it at will.
  if (row.revokedAt) throw new OAuthError("invalid_grant");
  // NOTE: Reuse of a rotated token of the LIVE connection is the leak signal: either the attacker or
  // the legitimate client is holding a copy, and there is no telling which, so both lose the grant
  // and the person connects again.
  if (row.rotatedAt) {
    await revokeReplayedGrant(row);
    throw new OAuthError("invalid_grant");
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    throw new OAuthError("invalid_grant");
  }
  const live = await liveAgent(row.agentId, row.orgId);
  if (!live) {
    await revokeGrant(row);
    throw new OAuthError("invalid_grant");
  }
  const pair = await prisma.$transaction(async (tx) => {
    if (!(await lockGrant(tx, row.agentId, row.clientId))) return null;
    // NOTE: Re-read under the agent's row lock, like the code exchange.
    const current = await liveAgent(row.agentId, row.orgId, tx);
    if (!current) return null;
    const scopes = effectiveScopes(row.scopes, current.ownerOrgRole);
    const rotated = await tx.mcpOAuthRefreshToken.updateMany({
      where: {
        id: row.id,
        rotatedAt: null,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { rotatedAt: new Date() },
    });
    // NOTE: A concurrent refresh with the same token won the swap. The loser is refused without
    // revoking the grant: a client retrying a request that timed out is the likelier cause than a
    // thief racing it.
    if (rotated.count === 0) return null;
    return issuePair(tx, {
      clientId: row.clientId,
      agentId: row.agentId,
      orgId: row.orgId,
      scopes,
      resource: row.resource,
      refreshExpiresAt: refreshEnd(
        scopes,
        row.scopes.includes("admin") ? row.expiresAt : null,
      ),
    });
  });
  if (!pair) throw new OAuthError("invalid_grant");
  return pair;
}
