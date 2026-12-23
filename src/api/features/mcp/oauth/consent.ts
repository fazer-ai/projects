import { createHmac } from "node:crypto";
import type {
  McpOAuthPendingAuthorization,
  Prisma,
} from "@/../generated/prisma/client";
import type { Scope } from "@/api/lib/auth";
import prisma from "@/api/lib/prisma";
import config from "@/config";
import type { OAuthResource } from "./metadata";
import { constantTimeEqual, newSecret, sha256 } from "./secrets";

// NOTE: The consent step between /authorize and the code. /authorize parks the request here and
// sends the browser to the SPA's /oauth/consent screen, where the PERSON approves or denies and
// picks which of their agents receives the grant. The request id has the same guarantees as a
// code: hashed at rest, single-use, ten minutes, bound to the person who started it. The code is
// minted from THIS row (client, redirect, scopes, PKCE), never from the consent POST body; the body
// only names the agent, and only one of the person's own active agents is accepted.

const PENDING_TTL_MS = 10 * 60_000;

type Db = Prisma.TransactionClient;

export async function createPendingAuthorization(
  params: {
    clientId: string;
    // NOTE: The organization of the session that started it; the code and every token minted from
    // this request carry it, so the grant opens that organization and no other.
    orgId: bigint;
    userId: bigint;
    redirectUri: string;
    scopes: Scope[];
    // NOTE: fazer-ai/projects#651. The client's `scope` parameter, uncapped ("" when it sent none), so
    // the consent screen's organization picker caps it again by the role in the organization picked.
    // null only for a request the previous release parked, carried as is when it moves.
    requestedScope: string | null;
    codeChallenge: string;
    resource: string | null;
    state: string | null;
    // NOTE: fazer-ai/projects#847, #879. The alias the authorization started on, where its consent
    // also runs, answered as `iss`; null is the canonical.
    issuer: string | null;
  },
  db: Db = prisma,
): Promise<string> {
  const requestId = newSecret();
  await db.mcpOAuthPendingAuthorization.create({
    data: {
      ...params,
      requestHash: sha256(requestId),
      expiresAt: new Date(Date.now() + PENDING_TTL_MS),
    },
  });
  return requestId;
}

export async function getPendingAuthorization(
  requestId: string,
  userId: bigint,
  db: Db = prisma,
): Promise<McpOAuthPendingAuthorization | null> {
  const row = await db.mcpOAuthPendingAuthorization.findUnique({
    where: { requestHash: sha256(requestId) },
  });
  if (
    !row ||
    row.userId !== userId ||
    row.consumedAt ||
    row.expiresAt.getTime() <= Date.now()
  ) {
    return null;
  }
  return row;
}

// NOTE: A synchronizer token for the decision POST. The session cookie is SameSite=Lax, which
// already keeps a cross-site POST from carrying it, but a grant is worth the second fence: the
// token only reaches the page through a same-origin GET. DERIVED (an HMAC of the request id), not
// stored, so the same request open in two tabs, a reload or a retry keeps one valid token.
export function consentCsrfToken(requestId: string): string {
  return createHmac("sha256", config.jwtSecret)
    .update(`mcp-consent-csrf:${requestId}`)
    .digest("base64url");
}

export async function consumePendingAuthorization(
  db: Db,
  requestId: string,
  userId: bigint,
  csrfToken: string,
): Promise<McpOAuthPendingAuthorization | null> {
  const row = await getPendingAuthorization(requestId, userId, db);
  if (!row || !constantTimeEqual(csrfToken, consentCsrfToken(requestId))) {
    return null;
  }
  const consumed = await db.mcpOAuthPendingAuthorization.updateMany({
    where: { id: row.id, consumedAt: null },
    data: { consumedAt: new Date() },
  });
  return consumed.count === 1 ? row : null;
}

// NOTE: The person's ACTIVE agents that hold an approval for this client, most recent first, for
// one resource or, without it, any (one row per agent and resource). The consent screen preselects
// the first; /authorize skips the screen for a trusted client only when there is exactly one for
// the resource asked for and it covers the request (fazer-ai/projects#455).
// NOTE: fazer-ai/projects#651 (docs/organizations.md, section 9). Only the approvals given in `orgId`:
// one given in another organization skips nothing here.
export async function approvalsOfPerson(
  ownerId: bigint,
  clientId: string,
  orgId: bigint,
  db: Db = prisma,
  resource?: OAuthResource,
) {
  return db.mcpOAuthClientApproval.findMany({
    where: {
      orgId,
      clientId,
      ...(resource ? { resource } : {}),
      agent: { kind: "AGENT", ownerId, deactivatedAt: null },
    },
    orderBy: { updatedAt: "desc" },
    select: {
      agentId: true,
      scopes: true,
      instanceOperator: true,
      resource: true,
    },
  });
}

// NOTE: Stores the UNION of the scopes ever approved for this agent, client and resource, computed by
// the database under the row lock. A read-merge-upsert would let two concurrent approvals each merge
// against the old set and the second would drop the first.
// NOTE: fazer-ai/projects#1372. The instance operator's tools are not a union: the person's last answer
// stands, so a trusted client that skips the screen later never carries them after a "no". `null` is a
// consent whose screen did not offer the switch, which leaves the answer as it was.
export async function upsertApproval(
  db: Db,
  agentId: bigint,
  clientId: string,
  scopes: Scope[],
  resource: OAuthResource,
  orgId: bigint,
  instanceOperator: boolean | null = null,
): Promise<void> {
  await db.$executeRaw`
    INSERT INTO mcp_oauth_client_approvals (agent_id, client_id, resource, scopes, instance_operator, org_id, created_at, updated_at)
         VALUES (${agentId}, ${clientId}, ${resource}::"OAuthResource", ${scopes}::"ApiKeyScope"[], ${instanceOperator ?? false}, ${orgId}, NOW(), NOW())
    ON CONFLICT (org_id, agent_id, client_id, resource) DO UPDATE
            SET scopes = ARRAY(
                  SELECT DISTINCT unnest(mcp_oauth_client_approvals.scopes || EXCLUDED.scopes)
                   ORDER BY 1
                ),
                instance_operator = COALESCE(${instanceOperator}::boolean, mcp_oauth_client_approvals.instance_operator),
                updated_at = NOW()`;
}
