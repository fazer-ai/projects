import type {
  OrgRole,
  ApiKeyScope as PrismaApiKeyScope,
  UserKind,
  UserRole,
} from "@/../generated/prisma/client";
import {
  type ActorVia,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import { RequestOrganizationError } from "@/api/lib/errors";
import logger from "@/api/lib/logger";
import prisma from "@/api/lib/prisma";
import { background } from "@/api/lib/shutdown";
import systemPrisma from "@/api/lib/system-prisma";
import type { TransactionClient } from "@/api/lib/tx";
import {
  API_KEY_TOKEN_RE,
  type ApiKeyScope,
  apiKeyPrefixOf,
  generateApiKeyToken,
  hashApiKeyToken,
} from "@/shared/api-key-token";
import { organizationRoleOf } from "@/shared/organizations";

// NOTE: The token shape and its hashing live in `@/shared/api-key-token`, free of Prisma and the
// app config so `bun mint-agent-key` can run with DATABASE_URL alone. Re-exported here so the API
// keeps one import site.
export {
  API_KEY_DISPLAY_PREFIX_LENGTH,
  API_KEY_PREFIX,
  API_KEY_SCOPES,
  API_KEY_TOKEN_RE,
  type ApiKeyScope,
  apiKeyPrefixOf,
  generateApiKeyToken,
  hashApiKeyToken,
} from "@/shared/api-key-token";

// NOTE: The shared module declares the scope union itself rather than importing the generated
// client. These two assignments are the compile-time proof that it still matches the Prisma enum
// exactly: adding a value to one without the other fails to type-check here.
type _ScopesMatchPrisma = ApiKeyScope extends PrismaApiKeyScope ? true : never;
type _PrismaMatchesScopes = PrismaApiKeyScope extends ApiKeyScope
  ? true
  : never;
const _scopeParity: [_ScopesMatchPrisma, _PrismaMatchesScopes] = [true, true];
// biome-ignore lint/plugin/no-void-promise-in-server: a type-level parity check, not a promise
void _scopeParity;

// NOTE: `lastUsedAt` is informational ("is this key still in use?"), so it is written at most once a
// minute per key: a busy agent would otherwise turn every request into a write.
export const LAST_USED_THROTTLE_MS = 60_000;

export interface ApiKeyOwner {
  id: bigint;
  handle: string;
  name: string | null;
  email: string | null;
  kind: UserKind;
  role: UserRole;
  timezone: string;
  ownerId: bigint | null;
  googlePictureUrl: string | null;
  photoId: string | null;
  deactivatedAt: Date | null;
}

export interface VerifiedApiKey {
  key: {
    id: bigint;
    userId: bigint;
    scopes: ApiKeyScope[];
    expiresAt: Date | null;
    // NOTE: The organization the key opens, and the only one (docs/organizations.md, section 9).
    orgId: bigint;
    // NOTE: fazer-ai/projects#887. Minted for the instance operator's MCP tools.
    instanceOperator: boolean;
  };
  // NOTE: The agent the key belongs to, and the human who owns that agent. The owner is what the
  // key's reach is measured against: their role in the key's organization decides `admin`
  // (fazer-ai/projects#646), their deactivation refuses the key. `role` is the instance role, kept
  // for the operator checks; it decides nothing about the key.
  user: ApiKeyOwner;
  owner: { id: bigint; role: UserRole; orgRole: OrgRole | null };
}

export interface ApiKeySummary {
  id: bigint;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  instanceOperator: boolean;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}

const SUMMARY_SELECT = {
  id: true,
  name: true,
  prefix: true,
  scopes: true,
  instanceOperator: true,
  expiresAt: true,
  revokedAt: true,
  lastUsedAt: true,
  createdAt: true,
} as const;

export async function createApiKey(params: {
  userId: bigint;
  // NOTE: The organization the key opens: the minting principal's, never one from the body.
  orgId: bigint;
  createdByUserId: bigint | null;
  name: string;
  scopes: ApiKeyScope[];
  expiresAt: Date | null;
  // NOTE: fazer-ai/projects#887. The caller checked it may: the instance operator, for their own
  // agent, with `admin`.
  instanceOperator?: boolean;
  // NOTE: WHO minted it and through which channel, which is not the same as whose key it is: an
  // admin minting for an agent is `actorId` = the admin, `userId` = the agent, and the activity is
  // recorded on the agent's entity. Collapsing the two would lose exactly what an audit trail is
  // for.
  actorId: bigint | null;
  actorVia: ActorVia;
  // NOTE: When the caller is already inside a transaction (an idempotent write, which commits the
  // recorded response together with the work), the insert and its activity join THAT transaction
  // instead of opening a second one. Called on its own, it opens its own.
  client?: TransactionClient;
}): Promise<ApiKeySummary & { token: string }> {
  const token = generateApiKeyToken();
  const run = async (tx: TransactionClient) => {
    // NOTE: fazer-ai/projects#649 (Codex r25 on #771). The agent's row first, as every OAuth issuance
    // holds it (`lockGrant`), and its owner's membership read under it: a removal of the owner holds
    // that row while it revokes, so a key minted meanwhile is either revoked by it or refused here.
    const agent = await tx.$queryRaw<{ ownerId: bigint | null }[]>`
      SELECT "owner_id" AS "ownerId" FROM "users" WHERE "id" = ${params.userId} FOR SHARE`;
    const ownerId = agent[0]?.ownerId ?? null;
    if (
      ownerId !== null &&
      !(await organizationRoleOf(tx, params.orgId, ownerId))
    )
      throw new RequestOrganizationError(404, "organization_not_found");
    const created = await tx.apiKey.create({
      data: {
        userId: params.userId,
        orgId: params.orgId,
        createdByUserId: params.createdByUserId,
        name: params.name,
        tokenHash: hashApiKeyToken(token),
        prefix: apiKeyPrefixOf(token),
        scopes: params.scopes,
        instanceOperator: params.instanceOperator ?? false,
        expiresAt: params.expiresAt,
      },
      select: SUMMARY_SELECT,
    });
    // NOTE: Same transaction as the insert. The row and its activity commit together or neither
    // does; the feed is the audit trail, so a key that exists without a line saying who created it
    // is the one thing it cannot show.
    await recordActivity(tx, {
      entityType: "USER",
      entityId: params.userId,
      orgId: params.orgId,
      actorId: params.actorId,
      actorVia: params.actorVia,
      action: "api_key.created",
      after: {
        name: created.name,
        scopes: created.scopes,
        expiresAt: created.expiresAt?.toISOString() ?? null,
        ...(created.instanceOperator ? { instanceOperator: true } : {}),
      },
      // NOTE: The prefix, never the token and never its hash: the feed hands this row to the key's
      // owner and to `admin` readers, and the prefix is what a person matches against the list.
      meta: { keyId: created.id.toString(), prefix: created.prefix },
    });
    return created;
  };
  const row = params.client
    ? await run(params.client)
    : await prisma.$transaction(run);
  return { ...row, token };
}

// NOTE: fazer-ai/projects#651 (docs/organizations.md, section 9). The agent's keys of one organization,
// the one the page is in: a key minted in another opens nothing here and is listed there.
export async function listApiKeys(
  userId: bigint,
  orgId: bigint,
): Promise<ApiKeySummary[]> {
  return prisma.apiKey.findMany({
    where: { userId, orgId },
    select: SUMMARY_SELECT,
    orderBy: { createdAt: "asc" },
  });
}

// NOTE: Whose key this is, for the admin's revoke, which names a key and nothing else.
// NOTE: the agent holding a key of the organization, or null for a key of another one, which the
// organization's admin cannot see (fazer-ai/projects#646): the same 404 as a key that does not exist.
export async function findApiKeyHolder(
  keyId: bigint,
  orgId: bigint,
): Promise<bigint | null> {
  const row = await prisma.apiKey.findFirst({
    where: { id: keyId, orgId },
    select: { userId: true },
  });
  return row?.userId ?? null;
}

export type RevokeResult = "revoked" | "already_revoked" | "not_found";

// NOTE: Idempotent by construction: the conditional update only touches a live key, so a second
// call neither rewrites `revokedAt` nor errors. Ownership is part of the WHERE, so a key id that
// belongs to someone else is indistinguishable from one that does not exist.
export async function revokeApiKey(params: {
  userId: bigint;
  keyId: bigint;
  // NOTE: the organization the request acts in: a key of another one is not found here, like a key
  // of someone else (fazer-ai/projects#651).
  orgId: bigint;
  actorId: bigint | null;
  actorVia: ActorVia;
  // NOTE: Same contract as `createApiKey`: inside an idempotent write the update and its activity
  // join the caller's transaction, and so does the read that tells "already revoked" from "not
  // yours", which on the singleton would wait for a connection that transaction may be holding.
  client?: TransactionClient;
}): Promise<RevokeResult> {
  const run = async (tx: TransactionClient) => {
    const updated = await tx.apiKey.updateMany({
      where: {
        id: params.keyId,
        userId: params.userId,
        orgId: params.orgId,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });
    // NOTE: Only when a row actually changed. The second DELETE of the same key still answers 200
    // (revoking is idempotent), but recording it again would put an event in the feed that never
    // happened.
    if (updated.count > 0) {
      // NOTE: The prefix is what a person matches against their key list, so the revocation names
      // it exactly as the creation does. Read after the update and inside the transaction: the
      // update just locked the row, so it is there, and a prefix never changes.
      const key = await tx.apiKey.findUniqueOrThrow({
        where: { id: params.keyId },
        select: { prefix: true, orgId: true },
      });
      await recordActivity(tx, {
        entityType: "USER",
        entityId: params.userId,
        // NOTE: The key's organization, whoever revokes it.
        orgId: key.orgId,
        actorId: params.actorId,
        actorVia: params.actorVia,
        action: "api_key.revoked",
        meta: { keyId: params.keyId.toString(), prefix: key.prefix },
      });
    }
    return updated;
  };
  const result = params.client
    ? await run(params.client)
    : await prisma.$transaction(run);
  if (result.count > 0) return "revoked";
  const existing = await (params.client ?? prisma).apiKey.findFirst({
    where: { id: params.keyId, userId: params.userId, orgId: params.orgId },
    select: { id: true },
  });
  return existing ? "already_revoked" : "not_found";
}

export function shouldTouchLastUsed(
  lastUsedAt: Date | null,
  now: Date,
): boolean {
  if (!lastUsedAt) return true;
  return now.getTime() - lastUsedAt.getTime() > LAST_USED_THROTTLE_MS;
}

// NOTE: Fire-and-forget: the request must not wait on a bookkeeping write, and a failure here is
// not a reason to refuse it. The WHERE repeats the throttle so two replicas racing on the same key
// cannot both write inside the window.
export function touchLastUsed(keyId: bigint, now: Date): void {
  const threshold = new Date(now.getTime() - LAST_USED_THROTTLE_MS);
  background(
    systemPrisma.apiKey
      .updateMany({
        where: {
          id: keyId,
          OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: threshold } }],
        },
        data: { lastUsedAt: now },
      })
      .catch((error) => {
        logger.warn(
          { error, keyId: keyId.toString() },
          "Failed to stamp api key lastUsedAt",
        );
      }),
  );
}

// NOTE: The whole Bearer check, in one place: looked up by hash (never by the token), refused when
// revoked, expired, held by anything but an active agent, or when the agent's owner is missing,
// not a human or deactivated. The agent and its owner are re-read from the database on every call,
// so a demotion or a deactivation applies on the next request, not by a cascade someone has to
// remember to run. The caller cannot tell WHICH check failed: every refusal is `null`.
export async function verifyApiKeyToken(
  token: string,
  now = new Date(),
): Promise<VerifiedApiKey | null> {
  if (!API_KEY_TOKEN_RE.test(token)) return null;
  // NOTE: fazer-ai/projects#648. Looked up before any organization is known (the key is what names
  // it), so through the system client.
  const row = await systemPrisma.apiKey.findUnique({
    where: { tokenHash: hashApiKeyToken(token) },
    select: {
      id: true,
      userId: true,
      orgId: true,
      scopes: true,
      instanceOperator: true,
      expiresAt: true,
      revokedAt: true,
      lastUsedAt: true,
      user: {
        select: {
          id: true,
          handle: true,
          name: true,
          email: true,
          kind: true,
          role: true,
          timezone: true,
          ownerId: true,
          googlePictureUrl: true,
          photoId: true,
          deactivatedAt: true,
          owner: {
            select: {
              id: true,
              kind: true,
              role: true,
              deactivatedAt: true,
              // NOTE: fazer-ai/projects#885. A hidden organization (its scheduled deletion started)
              // counts as one the owner is not a member of, so a key minted around the hide, past
              // its revocation, authenticates nobody there either.
              organizationMemberships: {
                where: { organization: { deletedAt: null } },
                select: { orgId: true, role: true },
              },
            },
          },
        },
      },
    },
  });
  if (!row) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;
  // NOTE: A key on a human row is one the migration should have moved; personal keys no longer
  // exist, so it authenticates nobody rather than acting as the person.
  if (row.user.kind !== "AGENT" || row.user.deactivatedAt) return null;
  const owner = row.user.owner;
  if (owner?.kind !== "HUMAN" || owner.deactivatedAt) return null;
  // NOTE: fazer-ai/projects#649 (docs/organizations.md, section 8.4). A key acts in its own
  // organization only while its agent's owner is a member there: one minted while the owner was being
  // removed, past the removal's revocation, authenticates nobody.
  const orgRole =
    owner.organizationMemberships.find(
      (membership) => membership.orgId === row.orgId,
    )?.role ?? null;
  if (orgRole === null) return null;

  if (shouldTouchLastUsed(row.lastUsedAt, now)) touchLastUsed(row.id, now);

  const { owner: _owner, ...user } = row.user;
  return {
    key: {
      id: row.id,
      userId: row.userId,
      scopes: row.scopes,
      expiresAt: row.expiresAt,
      orgId: row.orgId,
      instanceOperator: row.instanceOperator,
    },
    user,
    owner: { id: owner.id, role: owner.role, orgRole },
  };
}
