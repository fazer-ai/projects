import {
  Prisma,
  type UserKind,
  type UserRole,
} from "@/../generated/prisma/client";
import {
  type ActorVia,
  recordActivity,
  registerVisibleEntities,
} from "@/api/features/core/activity/activity.service";
import { holdActorFirst } from "@/api/features/core/principals/actor-lock";
import {
  AVATAR_SELECT,
  type OwnerSource,
  type OwnerView,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import { revokeAllAgentGrants } from "@/api/features/mcp/oauth/tokens";
import type { Principal } from "@/api/lib/auth";
import { instanceTransaction } from "@/api/lib/cross-org";
import {
  type OffsetPage,
  offsetPage,
  type PageRequest,
  readPageSize,
} from "@/api/lib/offset-page";
import prisma from "@/api/lib/prisma";
import { SNAPSHOT_READ_LIMITS } from "@/api/lib/transaction-start";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { holdAgentRoom } from "@/shared/agent-limit";
import {
  DEFAULT_TIMEZONE,
  isValidHandle,
  isValidTimezone,
  normalizeDisplayName,
  normalizeHandle,
  uniqueHandleFor as uniqueHandleForClient,
} from "@/shared/handles";
import { ADMIN_AGENTS_PAGE_SIZE } from "@/shared/page-limits";
import { escapeLikePattern, findUserIdByHandle } from "@/shared/user-lookup";

// NOTE: The pure half of these rules lives in `@/shared/handles`, which imports neither Prisma nor
// the app config, so the maintenance CLIs can use it with their own client. Re-exported here so
// the API keeps one import site for "everything about principals".
export {
  DEFAULT_TIMEZONE,
  HANDLE_MAX_LENGTH,
  HANDLE_RE,
  HANDLE_SCHEMA_PATTERN,
  handleFromEmail,
  isValidHandle,
  isValidTimezone,
  NAME_MAX_LENGTH,
  normalizeHandle,
  todayIn,
} from "@/shared/handles";

import {
  ACTIVE_USER_WHERE,
  memberWhere,
} from "@/api/features/core/principals/active-user";

// NOTE: Who reads the activities on a USER entity in `/changes` (issue #19): the person the entity
// is, the owner of an agent entity (fazer-ai/projects#80: a person follows their own agents' keys
// and lifecycle), and whoever holds the `admin` scope, nobody else. Those rows carry key names,
// scopes and prefixes, which the rest of the API keeps between an owner and `admin`. The scope
// decides, not the role: an ADMIN reading through a key without `admin` is an ordinary reader. An
// agent reads as its owner, exactly like everywhere else, so it sees its owner's entity and its
// siblings' too.
registerVisibleEntities("USER", (viewer) => {
  if (viewer.scopes.includes("admin")) return Prisma.sql`true`;
  const self = visibilityUserIdOf(viewer);
  return Prisma.sql`(a.entity_id = ${self} OR EXISTS (
    SELECT 1 FROM users fu WHERE fu.id = a.entity_id AND fu.owner_id = ${self}))`;
});

// NOTE: Whose eyes a principal sees through (fazer-ai/projects#80): an agent sees exactly what its
// owner sees, a human sees as themselves. Authorship is NOT this: what an agent writes is still
// authored by the agent (`principal.user.id`).
export function visibilityUserIdOf(principal: Pick<Principal, "user">): bigint {
  return principal.user.ownerId ?? principal.user.id;
}

export const PEOPLE_DEFAULT_LIMIT = 50;
export const PEOPLE_MAX_LIMIT = 200;
// NOTE: `Number.MAX_SAFE_INTEGER` is the largest offset Prisma will forward (measured: it accepts
// that and rejects 1e20), and it is comfortably inside Postgres' bigint.
export const MAX_PAGINATION_OFFSET = Number.MAX_SAFE_INTEGER;

export interface PrincipalUser {
  id: bigint;
  handle: string;
  name: string | null;
  email: string | null;
  kind: UserKind;
  role: UserRole;
  timezone: string;
  // NOTE: The human who owns this agent; null for a human (fazer-ai/projects#80).
  ownerId: bigint | null;
  // NOTE: Read only through `avatarUrlOf` (fazer-ai/projects#208).
  googlePictureUrl: string | null;
  photoId: string | null;
}

export const PRINCIPAL_USER_SELECT = {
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
} as const;

// NOTE: fazer-ai/projects#337. The owner of the principal as `/me` and `whoami` answer it, with the
// owner's picture; null for a human. Read apart from the principal, whose select every request
// shares (`PRINCIPAL_USER_SELECT`).
export async function principalOwnerOf(
  user: Pick<PrincipalUser, "ownerId">,
  client: Pick<TransactionClient, "user"> = prisma,
): Promise<OwnerView | null> {
  if (user.ownerId === null) return null;
  const owner = await client.user.findUnique({
    where: { id: user.ownerId },
    select: AVATAR_SELECT.owner.select,
  });
  return ownerOf({ owner });
}

export class HandleTakenError extends Error {
  constructor(handle: string) {
    super(`Handle "${handle}" is already taken`);
    this.name = "HandleTakenError";
  }
}

// NOTE: fazer-ai/projects#694 (docs/saas.md, section 3.5). One more live agent would pass the person's
// limit (`AGENTS_PER_PERSON_MAX`, 10 by default): a 409 `agent_limit`.
export { AgentLimitError } from "@/shared/agent-limit";

// NOTE: fazer-ai/projects#694. Every path here that makes a live agent (a creation, a reactivation)
// holds the person's limit; `bun mint-agent-key` holds the same one (`src/shared/agent-limit.ts`).
function assertAgentRoom(
  tx: TransactionClient,
  ownerId: bigint,
): Promise<void> {
  return holdAgentRoom(tx, ownerId, config.limits.agentsPerPerson);
}

export class InvalidHandleError extends Error {
  constructor(handle: string) {
    super(`Handle "${handle}" is not valid`);
    this.name = "InvalidHandleError";
  }
}

export class InvalidTimezoneError extends Error {
  constructor(timezone: string) {
    super(`Timezone "${timezone}" is not a valid IANA name`);
    this.name = "InvalidTimezoneError";
  }
}

// NOTE: The app's binding of the shared helper to the app's own Prisma client, so call sites here
// (and the tests that mock `@/api/lib/prisma`) keep the one-argument shape.
export async function uniqueHandleFor(
  email: string,
  db: Pick<typeof prisma, "user" | "$queryRaw"> = prisma,
): Promise<string> {
  return uniqueHandleForClient(email, db);
}

export interface PersonSummary extends OwnerSource {
  id: bigint;
  handle: string;
  name: string | null;
  email: string | null;
  kind: UserKind;
  googlePictureUrl: string | null;
  photoId: string | null;
}

const PERSON_SELECT = {
  id: true,
  handle: true,
  name: true,
  email: true,
  // NOTE: with the agent's owner (`AVATAR_SELECT`), so a search and a mention can say whose agent
  // it is ("Agente de Gabriel", @gabriel).
  ...AVATAR_SELECT,
} as const;

export interface PersonProfile extends PersonSummary {
  timezone: string;
}

export class PersonNotFoundError extends Error {
  constructor() {
    super("Person not found");
    this.name = "PersonNotFoundError";
  }
}

// NOTE: One active person or agent by handle (fazer-ai/projects#248), for the person card and the
// person page. A handle nobody has and a deactivated account are the same answer, as in
// `searchPeople`: who left is not offered anywhere a person is picked or looked up. A leading `@`
// is how a handle is written in a mention, so it is accepted; the needle is compared byte for byte
// (see `@/shared/user-lookup`).
// NOTE: with `orgId`, someone outside that organization is the same 404 (fazer-ai/projects#646);
// without it, the caller is reading itself (`/me`).
export async function getPersonByHandle(
  handle: string,
  client: TransactionClient = prisma,
  orgId?: bigint,
): Promise<PersonProfile> {
  const person = await client.user.findFirst({
    where: {
      handle: normalizeHandle(handle.replace(/^\s*@/, "")),
      ...ACTIVE_USER_WHERE,
      ...(orgId === undefined ? {} : { AND: [memberWhere(orgId)] }),
    },
    select: { ...PERSON_SELECT, timezone: true },
  });
  if (!person) throw new PersonNotFoundError();
  return person;
}

// NOTE: fazer-ai/projects#870. `getPersonByHandle` for many handles in one query, in the order asked:
// null where that one refuses.
export async function getPeopleByHandles(
  handles: readonly string[],
  orgId: bigint,
): Promise<(PersonProfile | null)[]> {
  const wanted = handles.map((handle) =>
    normalizeHandle(handle.replace(/^\s*@/, "")),
  );
  const people = await prisma.user.findMany({
    where: {
      handle: { in: [...new Set(wanted)] },
      ...ACTIVE_USER_WHERE,
      AND: [memberWhere(orgId)],
    },
    select: { ...PERSON_SELECT, timezone: true },
  });
  const byHandle = new Map(people.map((person) => [person.handle, person]));
  return wanted.map((handle) => byHandle.get(handle) ?? null);
}

// NOTE: The agents a person owns, deactivated ones included: a task assigned to an agent that was
// switched off is still work on that person's plate.
export async function agentIdsOf(
  ownerId: bigint,
  client: TransactionClient = prisma,
): Promise<bigint[]> {
  const rows = await client.user.findMany({
    where: { ownerId, kind: "AGENT" },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return rows.map((row) => row.id);
}

export async function searchPeople(params: {
  // NOTE: only the organization's members and their agents (fazer-ai/projects#646).
  orgId: bigint;
  q?: string;
  // NOTE: humans or agents only (fazer-ai/projects#211): a list that shows them in two sections
  // asks for each with its own quota, so one kind never crowds the other out of the page.
  kind?: UserKind;
  limit?: number;
  offset?: number;
  // NOTE: narrows who may be listed at all, before the page is cut, so the page and `total` are of
  // that set (the approvers of a task, fazer-ai/projects#273).
  among?: Prisma.UserWhereInput;
}): Promise<{
  data: PersonSummary[];
  total: number;
  limit: number;
  offset: number;
}> {
  const limit = Math.min(
    Math.max(1, Math.trunc(params.limit ?? PEOPLE_DEFAULT_LIMIT)),
    PEOPLE_MAX_LIMIT,
  );
  // NOTE: Clamped to a value Postgres can take as an OFFSET: Prisma forwards `skip` as given and
  // rejects anything past the safe integer range, which turned caller-controlled pagination into a
  // 500. The route schema refuses it first (422); this is the service's own floor and ceiling.
  const offset = Math.min(
    Math.max(0, Math.trunc(params.offset ?? 0)),
    MAX_PAGINATION_OFFSET,
  );
  const q = params.q?.trim();
  // NOTE: `contains` compiles to ILIKE with no ESCAPE clause, so an unescaped `%` in the query
  // matches every row and `_` matches any character. Here that is only a too-wide search rather
  // than a wrong identity, but a search for `a_b` should find `a_b`, not `axb`.
  const pattern = q ? escapeLikePattern(q) : undefined;
  const where: Prisma.UserWhereInput = {
    ...ACTIVE_USER_WHERE,
    AND: [memberWhere(params.orgId), ...(params.among ? [params.among] : [])],
    ...(params.kind ? { kind: params.kind } : {}),
    ...(pattern
      ? {
          OR: [
            { name: { contains: pattern, mode: "insensitive" as const } },
            { email: { contains: pattern, mode: "insensitive" as const } },
            { handle: { contains: pattern, mode: "insensitive" as const } },
          ],
        }
      : {}),
  };
  const [data, total] = await Promise.all([
    prisma.user.findMany({
      where,
      select: PERSON_SELECT,
      orderBy: [{ handle: "asc" }],
      take: limit,
      skip: offset,
    }),
    prisma.user.count({ where }),
  ]);
  return { data, total, limit, offset };
}

export interface AgentSummary extends PrincipalUser {
  isDefaultAgent: boolean;
  deactivatedAt: Date | null;
  createdAt: Date;
}

const AGENT_SELECT = {
  ...PRINCIPAL_USER_SELECT,
  isDefaultAgent: true,
  deactivatedAt: true,
  createdAt: true,
} as const;

export interface AgentListItem extends AgentSummary {
  activeKeyCount: number;
  lastUsedAt: Date | null;
}

interface KeyActivity {
  revokedAt: Date | null;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
}

// NOTE: What a list needs to tell a live agent from a dormant one. `activeKeyCount` counts only
// keys that would authenticate right now (not revoked, not expired), because a list saying "2
// keys" when both are dead invites the wrong conclusion. `lastUsedAt` is the latest use across
// EVERY key, revoked ones included: it answers "when did this agent last act", which a revocation
// does not undo. Computed from the key rows rather than aggregated in SQL: an agent has a handful
// of keys, and the expiry test needs the same clock `verifyApiKeyToken` uses.
function keyActivityOf(
  keys: readonly KeyActivity[],
  now: Date,
): { activeKeyCount: number; lastUsedAt: Date | null } {
  let activeKeyCount = 0;
  let lastUsedAt: Date | null = null;
  for (const key of keys) {
    if (isKeyLive(key, now)) activeKeyCount += 1;
    if (
      key.lastUsedAt &&
      (!lastUsedAt || key.lastUsedAt.getTime() > lastUsedAt.getTime())
    ) {
      lastUsedAt = key.lastUsedAt;
    }
  }
  return { activeKeyCount, lastUsedAt };
}

export function isKeyLive(
  key: { revokedAt: Date | null; expiresAt: Date | null },
  now: Date,
): boolean {
  const expired =
    key.expiresAt !== null && key.expiresAt.getTime() <= now.getTime();
  return !key.revokedAt && !expired;
}

// NOTE: The agents of ONE owner (fazer-ai/projects#80), the default one first and then by handle,
// deactivated ones included. Ownership is the WHERE: nobody lists someone else's agents here.
export async function listOwnedAgents(
  ownerId: bigint,
  now = new Date(),
): Promise<AgentListItem[]> {
  const rows = await prisma.user.findMany({
    where: { kind: "AGENT", ownerId },
    select: {
      ...AGENT_SELECT,
      apiKeys: {
        select: { revokedAt: true, expiresAt: true, lastUsedAt: true },
      },
    },
    orderBy: [{ isDefaultAgent: "desc" }, { handle: "asc" }],
  });
  return rows.map(({ apiKeys, ...agent }) => ({
    ...agent,
    ...keyActivityOf(apiKeys, now),
  }));
}

export interface OversightKey {
  id: bigint;
  name: string;
  prefix: string;
  scopes: ("read" | "write" | "admin")[];
  instanceOperator: boolean;
  expiresAt: Date | null;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
  createdAt: Date;
}

export interface OversightAgent extends AgentSummary {
  owner: {
    id: bigint;
    handle: string;
    name: string | null;
    email: string | null;
    role: UserRole;
    deactivatedAt: Date | null;
  } | null;
  apiKeys: OversightKey[];
}

// NOTE: The organization admin's oversight (fazer-ai/projects#80, scoped to the organization by
// #646): every agent whose owner is a member of the organization, each with its owner and every key
// it has in that organization, revoked ones included, so the admin sees scope and expiry at a glance
// and can revoke any of them. Ordered by owner, then default agent first, then handle, then id.
// NOTE: fazer-ai/projects#985 (docs/pagination.md). By page number, an agent a row with all of its keys:
// the count, the page and the live admin keys of the whole organization (what the page warns about,
// on every page) from one snapshot, with `liveAt`, the instant the keys were counted live against, so
// a page reads each key's liveness at the same cutoff. No `pageSize` is the ceiling, the closest to the whole list the
// route answered before it paged.
export async function listAgentsForOversight(
  orgId: bigint,
  options: PageRequest & { now?: Date } = {},
): Promise<
  OffsetPage<OversightAgent> & {
    liveAdminKeys: number;
    liveAt: Date;
    nextAdminExpiry: Date | null;
  }
> {
  const pageSize = readPageSize(options.pageSize, ADMIN_AGENTS_PAGE_SIZE);
  const where = {
    kind: "AGENT" as const,
    owner: { organizationMemberships: { some: { orgId } } },
  };
  return prisma.$transaction(
    async (tx) => {
      // NOTE: the cutoff once the transaction holds its connection, not before a wait for the pool, so a
      // key minted or expired during that wait is read on the same side of it as the snapshot (Codex
      // r13 on #996).
      const now = options.now ?? new Date();
      const page = await offsetPage({
        page: options.page,
        pageSize,
        count: () => tx.user.count({ where }),
        read: (window) =>
          tx.user.findMany({
            where,
            select: {
              ...AGENT_SELECT,
              owner: {
                select: {
                  id: true,
                  handle: true,
                  name: true,
                  email: true,
                  role: true,
                  deactivatedAt: true,
                },
              },
              apiKeys: {
                where: { orgId },
                select: {
                  id: true,
                  name: true,
                  prefix: true,
                  scopes: true,
                  instanceOperator: true,
                  expiresAt: true,
                  revokedAt: true,
                  lastUsedAt: true,
                  createdAt: true,
                },
                orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              },
            },
            orderBy: [
              { ownerId: "asc" },
              { isDefaultAgent: "desc" },
              { handle: "asc" },
              { id: "asc" },
            ],
            ...window,
          }),
      });
      const liveAdmin = {
        orgId,
        revokedAt: null,
        scopes: { has: "admin" as const },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        user: where,
      };
      // NOTE: the live admin keys and when that count first changes by itself: the earliest expiry
      // among them, wherever they are paged, so a reader of any page knows when to read again (Codex r8
      // on #996). One aggregate for both, so the org-wide filter runs once (Codex r9).
      const { _count, _min } = await tx.apiKey.aggregate({
        where: liveAdmin,
        _count: { _all: true },
        _min: { expiresAt: true },
      });
      const liveAdminKeys = _count._all;
      return {
        ...page,
        liveAdminKeys,
        liveAt: now,
        nextAdminExpiry: _min.expiresAt,
      };
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      ...SNAPSHOT_READ_LIMITS,
    },
  );
}

// NOTE: `client` for a caller already inside a transaction (an idempotent write), which must not
// wait on the singleton for a connection it may itself be holding.
export async function getAgent(
  id: bigint,
  client: TransactionClient = prisma,
): Promise<AgentSummary | null> {
  return client.user.findFirst({
    where: { id, kind: "AGENT" },
    select: AGENT_SELECT,
  });
}

// NOTE: An agent of THIS owner, or null: someone else's agent, a human's id and an id nobody has
// are the same answer, so the routes answer the same 404 for all three.
export async function getOwnedAgent(
  ownerId: bigint,
  id: bigint,
  client: TransactionClient = prisma,
): Promise<AgentSummary | null> {
  return client.user.findFirst({
    where: { id, kind: "AGENT", ownerId },
    select: AGENT_SELECT,
  });
}

// NOTE: A handle is stored lowercase, so the needle is normalized and compared byte for byte (see
// `@/shared/user-lookup` for why this is never a `mode: "insensitive"` equality). A human's handle
// is "no such agent", exactly as a human's id is for `getAgent`.
export async function getAgentByHandle(
  handle: string,
  client: TransactionClient = prisma,
): Promise<AgentSummary | null> {
  const id = await findUserIdByHandle(client, normalizeHandle(handle));
  return id === null ? null : getAgent(id, client);
}

// NOTE: Handles to ids in one query, for a caller that names people by handle (the MCP tools). The
// needles are normalized and compared byte for byte, like `findUserIdByHandle`; a handle nobody has
// is simply absent from the map, and the caller decides how to refuse it. Deactivated users are
// included on purpose: whether one may be assigned is the task service's rule, not this lookup's.
export async function findUserIdsByHandles(
  handles: readonly string[],
  client: TransactionClient = prisma,
): Promise<Map<string, bigint>> {
  const needles = [...new Set(handles.map(normalizeHandle))];
  if (needles.length === 0) return new Map();
  const rows = await client.user.findMany({
    where: { handle: { in: needles } },
    select: { id: true, handle: true },
  });
  return new Map(rows.map((row) => [row.handle, row.id]));
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "P2002"
  );
}

// NOTE: WHICH unique index a P2002 came from. `users_handle_key` and `users_email_key` are both
// raw-SQL indexes on an expression, so Prisma cannot report them through `meta.target` (that field
// carries model fields); the adapter puts the index name in the nested cause, and the message
// carries it too. Both are read, the nested shape first, because the nested shape is the pg
// adapter's and the message is the one thing every driver has.
export function isUniqueViolationOn(error: unknown, index: string): boolean {
  if (!isUniqueViolation(error)) return false;
  const meta = (error as { meta?: Record<string, unknown> }).meta;
  const nested = (
    meta as
      | {
          driverAdapterError?: {
            cause?: { constraint?: { index?: string } };
          };
        }
      | undefined
  )?.driverAdapterError?.cause?.constraint?.index;
  if (typeof nested === "string") return nested === index;
  return String((error as { message?: string }).message ?? "").includes(index);
}

export const HANDLE_UNIQUE_INDEX = "users_handle_key";
// NOTE: Each attempt re-derives the handle, so the loser of a race sees the winner's row and takes
// the next suffix. Two attempts would already be enough for one contender; five covers a burst
// without spinning, and exhausting them rethrows rather than inventing a handle nobody asked for.
const HANDLE_ATTEMPTS = 5;

// NOTE: `uniqueHandleFor` reads, then the caller writes, and nothing holds a lock in between: two
// signups with different emails and the same local part (ana@a.example, ana@b.example) both derive "ana"
// and the loser's insert dies on the unique index as a 500. The index is the authority, so the
// answer is to retry against it rather than to widen the read. Only DERIVED handles are retried:
// a handle the caller chose (createAgent) must stay a 409, because silently creating @ops-bot-2
// for someone who asked for @ops-bot is a different account than the one they asked for.
export async function withDerivedHandle<T>(
  email: string,
  create: (handle: string) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < HANDLE_ATTEMPTS; attempt++) {
    const handle = await uniqueHandleFor(email);
    try {
      return await create(handle);
    } catch (error) {
      if (!isUniqueViolationOn(error, HANDLE_UNIQUE_INDEX)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

export async function createAgent(params: {
  handle: string;
  name: string;
  timezone?: string;
  // NOTE: The human who owns it (fazer-ai/projects#80). Always the caller on the web route: a
  // person creates agents for themselves only.
  ownerId: bigint;
  actorId: bigint | null;
  actorVia: ActorVia;
  // NOTE: Same reason as `createApiKey`: an idempotent write commits the row, its activity and the
  // recorded response in one transaction, so the insert has to be able to join one.
  client?: TransactionClient;
}): Promise<AgentSummary> {
  const handle = normalizeHandle(params.handle);
  if (!isValidHandle(handle)) throw new InvalidHandleError(params.handle);
  const timezone = params.timezone?.trim() || DEFAULT_TIMEZONE;
  if (!isValidTimezone(timezone)) throw new InvalidTimezoneError(timezone);
  // NOTE: The pre-check gives a clean 409 in the common case; the unique index on lower(handle)
  // closes the race between two concurrent creations, and its P2002 is mapped to the same error.
  // Through the caller's client when there is one: the singleton is ANOTHER connection, and a
  // lookup on it from inside the caller's transaction waits for a connection that transaction may
  // be holding (with a pool of one, until the transaction times out).
  if (await findUserIdByHandle(params.client ?? prisma, handle)) {
    throw new HandleTakenError(handle);
  }
  const run = async (tx: TransactionClient) => {
    await assertAgentRoom(tx, params.ownerId);
    const agent = await tx.user.create({
      data: {
        kind: "AGENT",
        handle,
        name: params.name.trim(),
        timezone,
        ownerId: params.ownerId,
      },
      select: AGENT_SELECT,
    });
    // NOTE: On the AGENT's own entity, not on the admin who created it: "what happened to this
    // principal" is the question the feed answers, and the admin is the actor, not the subject.
    await recordActivity(tx, {
      entityType: "USER",
      entityId: agent.id,
      actorId: params.actorId,
      actorVia: params.actorVia,
      action: "agent.created",
      after: {
        handle: agent.handle,
        name: agent.name,
        timezone: agent.timezone,
        ownerId: params.ownerId.toString(),
      },
    });
    return agent;
  };
  try {
    return params.client
      ? await run(params.client)
      : await prisma.$transaction(run);
  } catch (error) {
    if (isUniqueViolation(error)) throw new HandleTakenError(handle);
    throw error;
  }
}

// NOTE: `ownerId` scopes the lock itself: an agent of someone else is not found, and is never
// locked, read or written.
export async function updateAgent(
  id: bigint,
  ownerId: bigint,
  patch: { name?: string; timezone?: string; deactivated?: boolean },
  actor: { id: bigint | null; via: ActorVia },
): Promise<AgentSummary | null> {
  if (patch.timezone !== undefined && !isValidTimezone(patch.timezone)) {
    throw new InvalidTimezoneError(patch.timezone);
  }
  // NOTE: fazer-ai/projects#648. An agent is a person's, not one organization's, and its OAuth grants
  // live in every organization it connected in: the instance's transaction, so a deactivation
  // revokes them all with the change itself. What it writes besides is the agent's own row and an
  // identity activity (no organization).
  return instanceTransaction(async (tx) => {
    // NOTE: The preimage is read INSIDE the transaction and UNDER the row lock the update takes
    // anyway, and the lock is held through the activity insert. Read before the transaction, two
    // concurrent patches both see the same `before`: A→B and B→C would be recorded as A→B and
    // A→C, and the second audit row would describe a change that never happened. An unlocked read
    // inside the transaction keeps the race (READ COMMITTED shows the pre-update row until the
    // other writer commits); the lock is what makes the second reader wait for the first
    // writer, so its `before` is the first writer's `after`.
    // NOTE: fazer-ai/projects#1690. A reactivation counts the owner's agents under the owner's row, so it takes
    // both at once and by id, the order of `holdIssuingSession` and of a member's removal.
    if (patch.deactivated === false)
      await tx.$queryRaw`
        SELECT id FROM users WHERE id = ${ownerId} OR (id = ${id} AND owner_id = ${ownerId})
        ORDER BY id FOR NO KEY UPDATE`;
    const existing = await lockAgentForUpdate(tx, id, ownerId);
    if (!existing) return null;
    // NOTE: Only what actually differs from the locked preimage goes into the write. A patch that
    // resubmits the current name, or deactivates an already deactivated agent, changes nothing.
    const data: {
      name?: string;
      timezone?: string;
      deactivatedAt?: Date | null;
    } = {};
    if (patch.name !== undefined && patch.name.trim() !== existing.name) {
      data.name = patch.name.trim();
    }
    if (patch.timezone !== undefined && patch.timezone !== existing.timezone) {
      data.timezone = patch.timezone;
    }
    if (patch.deactivated !== undefined) {
      // NOTE: Re-deactivating keeps the original timestamp; reactivating clears it.
      const deactivatedAt = patch.deactivated
        ? (existing.deactivatedAt ?? new Date())
        : null;
      if (
        (deactivatedAt?.getTime() ?? null) !==
        (existing.deactivatedAt?.getTime() ?? null)
      ) {
        data.deactivatedAt = deactivatedAt;
      }
    }
    // NOTE: Nothing changed, nothing is written: not the row (its `updatedAt` would move for no
    // reason) and not an activity, because the feed records only mutations that changed something
    // and an `agent.updated` whose `before` equals its `after` describes an event that did not
    // happen. Same rule as the idempotent revoke.
    if (Object.keys(data).length === 0) return existing;
    // NOTE: fazer-ai/projects#694. Reactivating makes one more live agent, so it is held to the same
    // limit as a creation.
    if (data.deactivatedAt === null) await assertAgentRoom(tx, ownerId);
    const updated = await tx.user.update({
      where: { id },
      data,
      select: AGENT_SELECT,
    });
    // NOTE: fazer-ai/projects#190. Deactivating an agent cuts every MCP client signed in as it:
    // tokens revoked and approvals forgotten, so reactivating it later brings no connection back
    // without the person approving it again. Verification already refuses a deactivated agent;
    // this makes the cut permanent.
    if (data.deactivatedAt) await revokeAllAgentGrants(tx, id);
    // NOTE: `before`/`after` carry only the fields the patch touched. An audit row that says
    // "updated" without saying what changed answers nothing, and one that dumps the whole entity
    // makes the reader diff it themselves.
    await recordActivity(tx, {
      entityType: "USER",
      entityId: id,
      actorId: actor.id,
      actorVia: actor.via,
      action: "agent.updated",
      before: changedFields(existing, Object.keys(data)),
      after: changedFields(updated, Object.keys(data)),
    });
    return updated;
  });
}

export interface ProfilePatch {
  // NOTE: `null` or a blank string clears the name; omitted leaves it alone.
  name?: string | null;
  handle?: string;
  timezone?: string;
}

// NOTE: The caller edits their own principal (`PATCH /me`), human or agent alike: the route is the
// same for a browser session and for a key, so an agent can move its own timezone the way a person
// does. The actor is the subject, except for an agent editing its owner (`PATCH /me/owner`), which
// passes its own id so the activity names the agent.
export async function updateOwnProfile(
  userId: bigint,
  patch: ProfilePatch,
  actor: { via: ActorVia; id?: bigint },
  // NOTE: Joins the caller's transaction when there is one (the idempotency ledger commits the
  // recorded response with the work), and then EVERY read and write goes through it.
  client?: TransactionClient,
): Promise<PrincipalUser | null> {
  const handle =
    patch.handle === undefined ? undefined : normalizeHandle(patch.handle);
  if (handle !== undefined && !isValidHandle(handle)) {
    throw new InvalidHandleError(patch.handle ?? "");
  }
  const timezone = patch.timezone?.trim();
  if (timezone !== undefined && !isValidTimezone(timezone)) {
    throw new InvalidTimezoneError(timezone);
  }
  const name =
    patch.name === undefined ? undefined : normalizeDisplayName(patch.name);

  const run = async (tx: TransactionClient) => {
    await holdActorFirst(tx, userId, actor.id);
    // NOTE: Same reason as `updateAgent`: the preimage is read under the row lock the update takes
    // anyway, so two concurrent patches chain their `before`/`after` instead of both claiming the
    // same starting point.
    const rows = await tx.$queryRaw<PrincipalUser[]>`
      SELECT id, handle, name, email, kind, role, timezone, owner_id AS "ownerId",
        google_picture_url AS "googlePictureUrl", photo_id AS "photoId"
      FROM users
      WHERE id = ${userId}
      FOR UPDATE
    `;
    const existing = rows[0];
    if (!existing) return null;

    const data: { name?: string | null; handle?: string; timezone?: string } =
      {};
    if (name !== undefined && name !== existing.name) data.name = name;
    if (handle !== undefined && handle !== existing.handle) {
      // NOTE: A clean 409 in the common case; the unique index on the handle is the authority for
      // the race between two people asking for the same one, and its P2002 maps to the same error.
      const holder = await findUserIdByHandle(tx, handle);
      if (holder !== null && holder !== userId) {
        throw new HandleTakenError(handle);
      }
      data.handle = handle;
    }
    if (timezone !== undefined && timezone !== existing.timezone) {
      data.timezone = timezone;
    }
    // NOTE: Nothing changed, nothing is written: no `updatedAt` bump and no activity whose
    // `before` equals its `after`.
    if (Object.keys(data).length === 0) return existing;

    let updated: PrincipalUser;
    try {
      updated = await tx.user.update({
        where: { id: userId },
        data,
        select: PRINCIPAL_USER_SELECT,
      });
    } catch (error) {
      if (isUniqueViolationOn(error, HANDLE_UNIQUE_INDEX) && data.handle) {
        throw new HandleTakenError(data.handle);
      }
      throw error;
    }
    const keys = Object.keys(data);
    await recordActivity(tx, {
      entityType: "USER",
      entityId: userId,
      actorId: actor.id ?? userId,
      actorVia: actor.via,
      action: "user.updated",
      before: pickFields(existing, keys),
      after: pickFields(updated, keys),
    });
    return updated;
  };

  return client ? run(client) : prisma.$transaction(run);
}

function pickFields(source: object, keys: string[]): Record<string, unknown> {
  const record = source as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) out[key] = record[key] ?? null;
  return out;
}

// NOTE: Prisma's query builder has no `FOR UPDATE`, so the locked read is raw. Same columns as
// `AGENT_SELECT`, aliased to the model's names; `kind = 'AGENT'` keeps a human's id a "no such
// agent" here exactly as `getAgent` does, and `owner_id` keeps someone else's agent one too.
async function lockAgentForUpdate(
  tx: TransactionClient,
  id: bigint,
  ownerId: bigint,
): Promise<AgentSummary | null> {
  const rows = await tx.$queryRaw<AgentSummary[]>`
    SELECT id, handle, name, email, kind, role, timezone, owner_id AS "ownerId",
           google_picture_url AS "googlePictureUrl", photo_id AS "photoId",
           is_default_agent AS "isDefaultAgent",
           deactivated_at AS "deactivatedAt", created_at AS "createdAt"
    FROM users
    WHERE id = ${id} AND kind = 'AGENT' AND owner_id = ${ownerId}
    FOR NO KEY UPDATE
  `;
  return rows[0] ?? null;
}

function changedFields(
  agent: AgentSummary,
  keys: string[],
): Record<string, unknown> {
  const source = agent as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = source[key];
    out[key] = value instanceof Date ? value.toISOString() : (value ?? null);
  }
  return out;
}
