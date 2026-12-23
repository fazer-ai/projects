import type { Prisma } from "@/../generated/prisma/client";
import type { Scope } from "@/api/lib/auth";
import logger from "@/api/lib/logger";
import { setOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";
import { type OAuthResource, resourceNamed } from "./metadata";
import {
  constantTimeEqual,
  newSecret,
  pkceS256,
  sha256,
  successorSecret,
} from "./secrets";
import {
  ADMIN_GRANT_TTL_MS,
  effectiveOperator,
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
//   - a refresh token rotates on every use (fazer-ai/projects#1214). Presented again while its
//     successor has not been used, it answers with that same successor: the client that lost the
//     response, or a sibling session that shares its stored credential, converges on the one live
//     token and nothing is revoked. Presented once the successor was used, it is two generations
//     behind, the replay signal of RFC 9700 section 4.14.2, and everything the agent holds for that
//     client is revoked;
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
    instanceOperator: boolean;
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
      instanceOperator: params.instanceOperator,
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
    instanceOperator: boolean;
    resource: OAuthResource;
    refreshExpiresAt: Date;
    // NOTE: A rotation names the token it replaces and hands out the successor derived from it
    // (`successorSecret`); the first pair of a grant has neither and draws a random token.
    replaces?: { id: bigint; refreshToken: string };
  },
): Promise<TokenResponse> {
  const access = await issueAccessToken(db, {
    ...args,
    notAfter: args.refreshExpiresAt,
  });
  const refreshToken = args.replaces
    ? successorSecret(REFRESH_TOKEN_PREFIX, args.replaces.refreshToken)
    : newSecret(REFRESH_TOKEN_PREFIX);
  await db.mcpOAuthRefreshToken.create({
    data: {
      tokenHash: sha256(refreshToken),
      clientId: args.clientId,
      agentId: args.agentId,
      orgId: args.orgId,
      scopes: args.scopes,
      instanceOperator: args.instanceOperator,
      resource: args.resource,
      expiresAt: args.refreshExpiresAt,
      parentId: args.replaces?.id ?? null,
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
      instanceOperator: effectiveOperator(row.instanceOperator, scopes, live),
      resource,
      refreshExpiresAt: refreshEnd(scopes, null),
    });
  });
  if (!pair) throw new OAuthError("invalid_grant");
  return pair;
}

// NOTE: Cuts the agent+client pair off entirely, access tokens included: revoking only the refresh
// tokens left whatever access token the thief already minted working until it expires.
async function revokeGrant(row: {
  agentId: bigint;
  clientId: string;
}): Promise<void> {
  await prisma.$transaction((tx) =>
    revokeAgentClientTokens(tx, row.agentId, row.clientId),
  );
}

// NOTE: How many rotations a replayed token is behind the live one, for the log only, and so read
// after the revocation committed, never under the pair's lock: one recursive query, bounded. `null`
// when the token has no recorded successor (rotated before the link existed, or the successor was
// pruned), and `atLeast` when the walk stopped at its bound rather than at the live token.
const GENERATION_WALK_LIMIT = 50;

async function generationsBehind(
  id: bigint,
): Promise<{ generations: number | null; atLeast: boolean }> {
  const rows = await prisma.$queryRaw<{ depth: number | null }[]>`
    WITH RECURSIVE chain(id, depth) AS (
      SELECT id, 0 FROM mcp_oauth_refresh_tokens WHERE id = ${id}
      UNION ALL
      SELECT t.id, c.depth + 1
        FROM mcp_oauth_refresh_tokens t
        JOIN chain c ON t.parent_id = c.id
       WHERE c.depth < ${GENERATION_WALK_LIMIT}
    )
    SELECT max(depth)::int AS depth FROM chain`;
  const depth = rows[0]?.depth ?? 0;
  if (depth === 0) return { generations: null, atLeast: false };
  return { generations: depth, atLeast: depth >= GENERATION_WALK_LIMIT };
}

// NOTE: Where a presented token sits in its chain, for the log only: 0 for the first token of a
// grant, n for the token minted by the n-th rotation. Counted through `parent_id`, so a token whose
// ancestors were rotated before the link existed, or pruned, counts from the oldest one still linked.
// Read after the transaction, like `generationsBehind`.
async function chainPosition(id: bigint): Promise<number | null> {
  const rows = await prisma.$queryRaw<{ depth: number | null }[]>`
    WITH RECURSIVE chain(id, parent_id, depth) AS (
      SELECT id, parent_id, 0 FROM mcp_oauth_refresh_tokens WHERE id = ${id}
      UNION ALL
      SELECT t.id, t.parent_id, c.depth + 1
        FROM mcp_oauth_refresh_tokens t
        JOIN chain c ON t.id = c.parent_id
       WHERE c.depth < 10000
    )
    SELECT max(depth)::int AS depth FROM chain`;
  return rows[0]?.depth ?? null;
}

// NOTE: Who presented a refresh token, for the log of a reuse or a replay only: never part of a
// decision, since a sibling session behind the same NAT and a thief look alike there.
export interface RefreshCaller {
  ip: string | null;
  userAgent: string | null;
}

type RefreshOutcome =
  | { kind: "refused" }
  | { kind: "rotated"; pair: TokenResponse }
  | { kind: "reissued"; pair: TokenResponse; sinceRotationMs: number }
  | { kind: "replayed" };

export async function refreshAccessToken(params: {
  refreshToken: string;
  clientId: string;
  // NOTE: The `resource` the request named, when it named one: it must be the grant's own. Absent,
  // the grant keeps its resource, so a client that never sends the parameter keeps working.
  resource: OAuthResource | null;
  caller?: RefreshCaller;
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
  if (row.revokedAt || row.expiresAt.getTime() <= Date.now()) {
    throw new OAuthError("invalid_grant");
  }
  const live = await liveAgent(row.agentId, row.orgId);
  if (!live) {
    await revokeGrant(row);
    throw new OAuthError("invalid_grant");
  }
  const outcome = await prisma.$transaction(
    async (tx): Promise<RefreshOutcome> => {
      if (!(await lockGrant(tx, row.agentId, row.clientId))) {
        return { kind: "refused" };
      }
      // NOTE: Re-read under the agent's row lock, like the code exchange.
      const current = await liveAgent(row.agentId, row.orgId, tx);
      if (!current) return { kind: "refused" };
      // NOTE: And the token itself, under the pair's lock, which every rotation and revocation
      // takes: a disconnect, a reconnect or a sibling's rotation that landed since the read above
      // is seen here.
      const now = new Date();
      const held = await tx.mcpOAuthRefreshToken.findUniqueOrThrow({
        where: { id: row.id },
        select: { rotatedAt: true, revokedAt: true, expiresAt: true },
      });
      if (held.revokedAt || held.expiresAt <= now) return { kind: "refused" };
      if (!held.rotatedAt) {
        await tx.mcpOAuthRefreshToken.update({
          where: { id: row.id },
          data: { rotatedAt: now },
        });
        const scopes = effectiveScopes(row.scopes, current.ownerOrgRole);
        const pair = await issuePair(tx, {
          clientId: row.clientId,
          agentId: row.agentId,
          orgId: row.orgId,
          scopes,
          instanceOperator: effectiveOperator(
            row.instanceOperator,
            scopes,
            current,
          ),
          resource: row.resource,
          refreshExpiresAt: refreshEnd(
            scopes,
            row.scopes.includes("admin") ? row.expiresAt : null,
          ),
          replaces: { id: row.id, refreshToken: params.refreshToken },
        });
        return { kind: "rotated", pair };
      }
      // NOTE: Already rotated. While the successor is unused, whoever presents this token gets that
      // same successor (its hash proves it is the one derived from this token) and a fresh access
      // token bounded by it. Nothing new enters the chain, so no branch can later look like a
      // replay. A thief holding this token gets no more than the legitimate client already has.
      const successor = await tx.mcpOAuthRefreshToken.findUnique({
        where: { parentId: row.id },
      });
      const derived = successorSecret(
        REFRESH_TOKEN_PREFIX,
        params.refreshToken,
      );
      // NOTE: The successor proves the chain before anything is written. One that is not the
      // successor derived from this token with the current key means the key changed since the
      // rotation (JWT_SECRET rotated, or an instance running with another one): the token is
      // refused and nothing is revoked, whether that successor was used or not. Only a successor
      // whose hash matches proves a replay.
      if (
        successor &&
        !constantTimeEqual(successor.tokenHash, sha256(derived))
      ) {
        return { kind: "refused" };
      }
      if (
        successor &&
        !successor.rotatedAt &&
        !successor.revokedAt &&
        successor.expiresAt > now
      ) {
        const scopes = effectiveScopes(successor.scopes, current.ownerOrgRole);
        const access = await issueAccessToken(tx, {
          clientId: successor.clientId,
          agentId: successor.agentId,
          orgId: successor.orgId,
          scopes,
          instanceOperator: effectiveOperator(
            successor.instanceOperator,
            scopes,
            current,
          ),
          resource: successor.resource,
          notAfter: successor.expiresAt,
        });
        return {
          kind: "reissued",
          sinceRotationMs: now.getTime() - held.rotatedAt.getTime(),
          pair: {
            access_token: access.token,
            token_type: "Bearer",
            expires_in: access.expiresIn,
            refresh_token: derived,
            scope: scopes.join(" "),
          },
        };
      }
      // NOTE: Unrotated when read above and rotated with no successor link now: a process still on
      // the code from before the link (a rolling upgrade) won the race for this same token. That is
      // the loser of two concurrent refreshes, not a replay, so it is only refused.
      if (!row.rotatedAt && !successor) return { kind: "refused" };
      // NOTE: The successor was used: this token is two or more generations behind the live one,
      // and either the attacker or the legitimate client holds a copy with no telling which, so
      // both lose the grant and the person connects again.
      await revokeAgentClientTokens(tx, row.agentId, row.clientId);
      return { kind: "replayed" };
    },
  );
  const context = {
    clientId: row.clientId,
    agentId: String(row.agentId),
    orgId: String(row.orgId),
    ip: params.caller?.ip ?? null,
    userAgent: params.caller?.userAgent ?? null,
  };
  if (outcome.kind === "reissued") {
    logger.info(
      {
        ...context,
        generation: await chainPosition(row.id).catch(() => null),
        generationsBehind: 1,
        sinceRotationMs: outcome.sinceRotationMs,
      },
      "MCP OAuth: a rotated refresh token was presented again before its successor was used; answered with the same successor",
    );
    return outcome.pair;
  }
  if (outcome.kind === "replayed") {
    const behind = await generationsBehind(row.id).catch(() => null);
    logger.warn(
      {
        ...context,
        generation: await chainPosition(row.id).catch(() => null),
        generationsBehind: behind?.generations ?? null,
        generationsAtLeast: behind?.atLeast ?? false,
      },
      behind?.generations == null
        ? "MCP OAuth: a rotated refresh token with no recorded successor was presented; the grant was revoked"
        : "MCP OAuth: a refresh token behind a used successor was presented; the grant was revoked",
    );
    throw new OAuthError("invalid_grant");
  }
  if (outcome.kind === "refused") throw new OAuthError("invalid_grant");
  return outcome.pair;
}
