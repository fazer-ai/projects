import type { OrgRole, Prisma } from "@/../generated/prisma/client";
import {
  PRINCIPAL_USER_SELECT,
  type PrincipalUser,
} from "@/api/features/core/principals/principals.service";
import type { Principal, Scope } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";
import { isOrganizationAdmin } from "@/shared/organizations";
import type { OAuthResource } from "./metadata";
import { newSecret, sha256 } from "./secrets";

// NOTE: Access tokens are OPAQUE (random, looked up by hash), not JWTs. Every request reaches the
// database anyway, to honour revocation and to see the agent or its owner deactivated since
// issuance, so a self-describing token would buy nothing and cost a signing key, an algorithm
// allowlist and an audience check to get right. The prefix makes a leaked token recognizable to
// secret scanners and tells the transport apart from an API key (`fzp_`, which an underscore
// right after `fzp` keeps distinct) before any lookup.
export const ACCESS_TOKEN_PREFIX = "fzpat_";
export const REFRESH_TOKEN_PREFIX = "fzprt_";
export const ACCESS_TTL_S = 60 * 60;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
// NOTE: The same ceiling an `admin` API key has (docs/principals.md): a grant carrying `admin`
// lives at most seven days from its first exchange, and rotating its refresh token never moves
// that end. After it, the person approves again.
export const ADMIN_GRANT_TTL_MS = 7 * 24 * 60 * 60_000;

type Db = Prisma.TransactionClient;

export interface LiveAgent {
  agent: PrincipalUser;
  ownerOrgRole: OrgRole | null;
  ownerIsInstanceOperator: boolean;
}

// NOTE: The agent a grant names, as it is NOW, with its owner's role in the grant's organization
// (null when the owner is not a member there): null when the row is not an agent, or the agent or
// its owner is deactivated. Every exchange, refresh and request reads it, so deactivating either one
// stops the grant on the next call without touching a token.
export async function liveAgent(
  agentId: bigint,
  orgId: bigint,
  db: Db = prisma,
): Promise<LiveAgent | null> {
  const row = await db.user.findUnique({
    where: { id: agentId },
    select: {
      ...PRINCIPAL_USER_SELECT,
      deactivatedAt: true,
      owner: {
        select: {
          role: true,
          deactivatedAt: true,
          // NOTE: fazer-ai/projects#885. A hidden organization (`deleted_at`, set when its scheduled
          // deletion starts) counts as one the owner is not a member of, so no grant, code or token
          // issued before it reopens it.
          organizationMemberships: {
            where: { orgId, organization: { deletedAt: null } },
            select: { role: true },
          },
        },
      },
    },
  });
  if (row?.kind !== "AGENT" || row.deactivatedAt) return null;
  const { deactivatedAt: _d, owner, ...agent } = row;
  if (!owner || owner.deactivatedAt) return null;
  // NOTE: fazer-ai/projects#649 (section 8.4). A grant acts in its organization only while the
  // agent's owner is a member there, whatever was issued around a removal.
  const ownerOrgRole = owner.organizationMemberships[0]?.role ?? null;
  if (ownerOrgRole === null) return null;
  return {
    agent,
    ownerOrgRole,
    ownerIsInstanceOperator: owner.role === "ADMIN",
  };
}

// NOTE: What a grant may still carry: `admin` only while the owner is an owner or admin of the
// grant's organization (fazer-ai/projects#646). A demotion narrows every grant on its next use; a
// promotion widens none, since the person never approved more.
export function effectiveScopes(
  granted: readonly Scope[],
  ownerOrgRole: OrgRole | null,
): Scope[] {
  return isOrganizationAdmin(ownerOrgRole)
    ? [...granted]
    : granted.filter((scope) => scope !== "admin");
}

// NOTE: fazer-ai/projects#1372. Whether a grant still reaches the instance operator's tools: the person
// turned them on, `admin` is in effect (`scopes` are the effective ones) and they are the instance
// operator now. Like `effectiveScopes`, a refresh stores what is in effect, so a demotion seen by one
// drops the permission for good.
export function effectiveOperator(
  granted: boolean,
  scopes: readonly Scope[],
  live: Pick<LiveAgent, "ownerIsInstanceOperator">,
): boolean {
  return granted && scopes.includes("admin") && live.ownerIsInstanceOperator;
}

export async function issueAccessToken(
  db: Db,
  params: {
    clientId: string;
    agentId: bigint;
    orgId: bigint;
    scopes: Scope[];
    // NOTE: absent is no: the operator's tools are only ever granted on purpose.
    instanceOperator?: boolean;
    resource: OAuthResource;
    // The end of the grant it belongs to: an access token never outlives it (an `admin` grant's
    // seven days end at that instant, not up to an hour later).
    notAfter: Date;
  },
): Promise<{ token: string; expiresIn: number }> {
  const token = newSecret(ACCESS_TOKEN_PREFIX);
  // NOTE: One instant for the row and the answer: `expires_in` is the lifetime granted (3600 for a
  // full hour), not that lifetime minus the milliseconds the insert took.
  const issuedAt = Date.now();
  const expiresAt = new Date(
    Math.min(issuedAt + ACCESS_TTL_S * 1000, params.notAfter.getTime()),
  );
  await db.mcpOAuthAccessToken.create({
    data: {
      tokenHash: sha256(token),
      clientId: params.clientId,
      agentId: params.agentId,
      orgId: params.orgId,
      scopes: params.scopes,
      instanceOperator: params.instanceOperator ?? false,
      resource: params.resource,
      expiresAt,
    },
  });
  return {
    token,
    expiresIn: Math.max(0, Math.floor((expiresAt.getTime() - issuedAt) / 1000)),
  };
}

export function isAccessTokenShape(token: string): boolean {
  return token.startsWith(ACCESS_TOKEN_PREFIX);
}

// NOTE: The principal an OAuth access token acts as on the resource it is presented to: its AGENT,
// with the client it was issued to, which every activity it records names. `via` is the transport,
// as for an API key: `MCP` on the MCP server, `API_KEY` (the REST bearer channel) on /api/v1
// (fazer-ai/projects#455). Null for anything that is not a live token for a live agent right now
// minted for THIS resource: unknown, revoked, expired, a deactivated agent or owner, a deleted
// client (the row cascades away), or a token of the other resource, which answers exactly like an
// unknown one. Never throws for a bad token; a database failure does throw, and surfaces as the
// retryable 503.
export async function verifyAccessToken(
  token: string,
  resource: OAuthResource,
): Promise<Principal | null> {
  if (!isAccessTokenShape(token)) return null;
  // NOTE: fazer-ai/projects#648. Looked up by its hash before any organization is known, through the
  // system client.
  const row = await systemPrisma.mcpOAuthAccessToken.findUnique({
    where: { tokenHash: sha256(token) },
    select: {
      agentId: true,
      orgId: true,
      scopes: true,
      instanceOperator: true,
      resource: true,
      revokedAt: true,
      expiresAt: true,
      client: { select: { id: true } },
    },
  });
  if (
    !row ||
    row.resource !== resource ||
    row.revokedAt ||
    row.expiresAt.getTime() <= Date.now()
  ) {
    return null;
  }
  // NOTE: the agent and its owner's role are part of resolving the credential, read like the key's
  // (api-keys.service.ts) before the request has an organization.
  const live = await liveAgent(row.agentId, row.orgId, systemPrisma);
  if (!live) return null;
  const scopes = effectiveScopes(row.scopes, live.ownerOrgRole);
  return {
    user: live.agent,
    via: resource === "MCP" ? "MCP" : "API_KEY",
    scopes,
    instanceOperator:
      resource === "MCP" &&
      effectiveOperator(row.instanceOperator, scopes, live),
    keyId: null,
    oauthClientId: row.client.id,
    orgId: row.orgId,
  };
}

// NOTE: fazer-ai/projects#804. Who a live access token for `resource` spends the request budget of:
// its organization and the PERSON who owns its agent, read before the route resolves its principal, in
// one indexed read by the hash with the agent and its owner joined. A token that is not live here
// (unknown, revoked, expired, another resource, an agent or an owner deactivated) is null, and the
// request goes on to the 401 its principal resolution answers, uncounted. Every agent has a human
// owner (`users_owner_shape_check`), so a live token always names a person.
export async function accessTokenBudgetOwner(
  token: string,
  resource: OAuthResource,
): Promise<{ orgId: bigint; personId: bigint } | null> {
  if (!isAccessTokenShape(token)) return null;
  const row = await systemPrisma.mcpOAuthAccessToken.findUnique({
    where: { tokenHash: sha256(token) },
    select: {
      orgId: true,
      resource: true,
      revokedAt: true,
      expiresAt: true,
      // NOTE: fazer-ai/projects#885. A token of a hidden organization is not live here either, so it
      // is never charged before its 401.
      org: { select: { deletedAt: true } },
      agent: {
        select: {
          kind: true,
          deactivatedAt: true,
          owner: { select: { id: true, kind: true, deactivatedAt: true } },
        },
      },
    },
  });
  if (
    !row ||
    row.resource !== resource ||
    row.revokedAt ||
    row.expiresAt.getTime() <= Date.now() ||
    row.org.deletedAt
  ) {
    return null;
  }
  const { agent } = row;
  const owner = agent.owner;
  if (agent.kind !== "AGENT" || agent.deactivatedAt) return null;
  if (owner?.kind !== "HUMAN" || owner.deactivatedAt) return null;
  return { orgId: row.orgId, personId: owner.id };
}

// NOTE: Serializes everything that issues or revokes a grant for one agent+client pair: the code
// mint, the code exchange, the refresh and every revocation take it first, inside their
// transaction. Without it a refresh racing a disconnect could insert its new access token after the
// revocation had already swept the table, and that token would live out its hour; a
// transaction alone does not stop that interleaving under READ COMMITTED. Each issuer then
// re-checks its own row (the code, the refresh token, the approval) under the lock, so whichever
// side commits second sees the first.
//
// The order is agent row, pair, client row, in every transaction. The agent row comes first (FOR
// SHARE): deactivating an agent holds that row FOR UPDATE and then takes the lock of each of its
// pairs to revoke them, so an issuer that took the pair first and the agent row later (the token
// insert's foreign key does) would deadlock against it. Holding the agent row also makes the two
// serialize: an issuer waits for a deactivation in flight and then reads the agent as deactivated
// (`liveAgent` under this lock, in the issuing paths), and a deactivation waits for an issuer in
// flight and then revokes what it issued. Then the pair, then the client row (KEY SHARE, what an
// insert's foreign key would take anyway, just later): deleting a client locks that row and then
// cascades to the tokens. Returns false when the client is gone.
export async function lockGrant(
  db: Db,
  agentId: bigint,
  clientId: string,
): Promise<boolean> {
  await db.$executeRaw`SELECT 1 FROM users WHERE id = ${agentId} FOR SHARE`;
  const key = `mcp-grant:${agentId}:${clientId}`;
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  const client = await db.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM mcp_oauth_clients WHERE client_id = ${clientId} FOR KEY SHARE`;
  return client.length > 0;
}

// NOTE: Cuts a client off for one agent, in the caller's transaction and under the pair's lock:
// outstanding codes (one minted a moment before would otherwise still exchange), access tokens and
// the refresh tokens that could mint new ones, all at once.
export async function revokeAgentClientTokens(
  db: Db,
  agentId: bigint,
  clientId: string,
): Promise<{ accessTokens: number; refreshTokens: number }> {
  await lockGrant(db, agentId, clientId);
  const now = new Date();
  await db.mcpOAuthAuthorizationCode.updateMany({
    where: { agentId, clientId, consumedAt: null },
    data: { consumedAt: now },
  });
  const access = await db.mcpOAuthAccessToken.updateMany({
    where: { agentId, clientId, revokedAt: null },
    data: { revokedAt: now },
  });
  const refresh = await db.mcpOAuthRefreshToken.updateMany({
    where: { agentId, clientId, revokedAt: null },
    data: { revokedAt: now },
  });
  return { accessTokens: access.count, refreshTokens: refresh.count };
}

// NOTE: Every client of one agent, for a deactivation: the approvals go too, so reactivating the
// agent does not bring a connection back without the person approving it again.
export async function revokeAllAgentGrants(
  db: Db,
  agentId: bigint,
): Promise<void> {
  const pairs = await db.mcpOAuthClientApproval.findMany({
    where: { agentId },
    select: { clientId: true },
  });
  const tokenClients = await db.mcpOAuthRefreshToken.findMany({
    where: { agentId, revokedAt: null },
    select: { clientId: true },
    distinct: ["clientId"],
  });
  const clientIds = [
    ...new Set([...pairs, ...tokenClients].map((p) => p.clientId)),
  ].sort();
  for (const clientId of clientIds) {
    await revokeAgentClientTokens(db, agentId, clientId);
  }
  await db.mcpOAuthClientApproval.deleteMany({ where: { agentId } });
}

// NOTE: Expired rows are kept for a day and then deleted. Called from /token at most every ten
// minutes per process, so there is no job to schedule; the indexes on `expires_at` keep it cheap.
const RETENTION_MS = 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 10 * 60_000;
let lastPruneAt = 0;

// NOTE: fazer-ai/projects#648. A maintenance pass over every organization's grants: through the
// system client.
export async function pruneExpiredGrants(now = Date.now()): Promise<void> {
  if (now - lastPruneAt < PRUNE_EVERY_MS) return;
  lastPruneAt = now;
  const cutoff = new Date(now - RETENTION_MS);
  await systemPrisma.$transaction([
    systemPrisma.mcpOAuthAuthorizationCode.deleteMany({
      where: { expiresAt: { lt: cutoff } },
    }),
    systemPrisma.mcpOAuthPendingAuthorization.deleteMany({
      where: { expiresAt: { lt: cutoff } },
    }),
    systemPrisma.mcpOAuthAccessToken.deleteMany({
      where: { expiresAt: { lt: cutoff } },
    }),
    systemPrisma.mcpOAuthRefreshToken.deleteMany({
      where: { expiresAt: { lt: cutoff } },
    }),
  ]);
}
