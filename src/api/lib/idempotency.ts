import { createHash } from "node:crypto";
import { withActorCredential } from "@/api/lib/actor-key";
import { instanceTransaction } from "@/api/lib/cross-org";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import prisma from "@/api/lib/prisma";
import systemPrisma from "@/api/lib/system-prisma";
import type { TransactionClient } from "@/api/lib/tx";
import {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_TTL_MS,
} from "@/shared/text-limits";

// NOTE: An agent that retries a write because it never saw the response must not create a second
// row. The ledger is what turns "I do not know whether it happened" into "it happened once": the
// unique `(principalUserId, key)` IS the lock, because the INSERT either wins or tells us who did.

export {
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_TTL_MS,
} from "@/shared/text-limits";

// NOTE: How long a reservation may sit incomplete before another request may take it over. It is
// the recovery path for the one failure the ledger cannot otherwise survive: a process that dies
// between reserving and completing leaves a row nothing will ever finish, and without a takeover
// every retry of that write would answer 409 until the 24 h TTL. Well above any request this app
// serves, so a genuinely slow first call still holds its key.
export const IDEMPOTENCY_STALE_MS = 60_000;

export function isValidIdempotencyKey(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.length > 0 && key.length <= IDEMPOTENCY_KEY_MAX_LENGTH;
}

// NOTE: Two requests are "the same request" when method, path and body match. The body is
// canonicalized by sorting OBJECT keys, because JSON object order carries no meaning and a client
// that serializes differently on the retry is still retrying. Array order is left alone: it is
// data, and reordering it would make this layer decide that two different requests are one.
export function requestHashOf(
  method: string,
  path: string,
  body: unknown,
): string {
  return createHash("sha256")
    .update(`${method.toUpperCase()}\n${path}\n${canonicalize(body)}`)
    .digest("hex");
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`);
  return `{${entries.join(",")}}`;
}

export interface IdempotentResponse<T> {
  status: number;
  body: T;
}

// NOTE: One member per outcome, so narrowing on `outcome` gives the caller the response without a
// cast. Two different refusals on purpose: `mismatch` is the caller's bug (same key, different
// request) and answers 422; `conflict` is a race with their own earlier call and answers 409,
// which is retryable once the first one lands.
export type IdempotentResult<T> =
  | { outcome: "executed"; response: IdempotentResponse<T> }
  | { outcome: "replayed"; response: IdempotentResponse<T> }
  | { outcome: "mismatch"; response?: undefined }
  | { outcome: "conflict"; response?: undefined };

function workTransaction<R>(
  instanceWide: boolean | undefined,
  fn: (tx: TransactionClient) => Promise<R>,
): Promise<R> {
  // NOTE: the instance's transaction bounds its lock waits like the app client's (Codex r3 on #895):
  // a row held elsewhere is a 503, never a transaction that expires as a 500.
  return instanceWide ? instanceTransaction(fn) : prisma.$transaction(fn);
}

export async function withIdempotency<T>(params: {
  principalUserId: bigint;
  // NOTE: The organization of the request, stored on the reservation (`idempotency_keys.org_id`).
  orgId: bigint;
  key: string;
  requestHash: string;
  // NOTE: The handler receives the transaction its work must run in, because the recorded response
  // is written in that same transaction. See the note on the commit below.
  run: (tx: TransactionClient) => Promise<IdempotentResponse<T>>;
  // NOTE: Work that runs once per fresh execution, after the key is reserved and BEFORE the
  // transaction opens, with nothing held: network I/O (a bucket upload) that must not run inside an
  // interactive transaction nor be repeated by a replay (fazer-ai/projects#210, Codex r2 on #234). A
  // throw here releases the reservation like a throw from `run`.
  outside?: () => Promise<void>;
  // NOTE: fazer-ai/projects#648. The work is the instance's (an operator's route over every
  // organization's rows): it and the recorded response commit in the system client's transaction.
  instanceWide?: boolean;
  now?: Date;
}): Promise<IdempotentResult<T>> {
  const now = params.now ?? new Date();
  // NOTE: per organization (docs/organizations.md, section 5): the same key in another organization
  // is a new request, never that organization's recorded answer.
  const where = {
    orgId_principalUserId_key: {
      orgId: params.orgId,
      principalUserId: params.principalUserId,
      key: params.key,
    },
  };

  const reserved = await reserve<T>(params, now, where);
  if (reserved.outcome !== "reserved") return reserved.result;
  const { reservationId } = reserved;

  let response: IdempotentResponse<T>;
  try {
    // NOTE: The work and the recorded response commit TOGETHER. Completing the ledger in a second
    // transaction leaves a window where the key exists and the reservation does not know it: every
    // retry then answers 409 and the token, which is only ever shown once, is gone for good. That
    // is the exact failure this ledger exists to prevent, so the two writes cannot be two commits.
    if (params.outside) await params.outside();
    response = await workTransaction(params.instanceWide, async (tx) => {
      const result = await params.run(tx);
      // NOTE: Addressed by the reservation's OWN id, never by `(principalUserId, key)`. A worker
      // that stalled past `IDEMPOTENCY_STALE_MS` between reserving and getting here may have had
      // its reservation taken over and completed by a retry; by key, its completion would overwrite
      // the response that retry recorded and commit a second mutation under it. By id, the row is
      // gone or already completed, the count says so, and throwing rolls the superseded work back
      // with the transaction. The takeover's `deleteMany` waits on this row's lock while the
      // update is uncommitted, so once the count is 1 the row cannot be taken over any more.
      const { count } = await tx.idempotencyKey.updateMany({
        where: { id: reservationId, completedAt: null },
        data: {
          responseStatus: result.status,
          // NOTE: CIPHERED. The replay of `POST /agents/:id/api-keys` has to return the same token, so a
          // live credential lives here for 24 h; issue #2 established that a token is never at rest
          // in the clear, and reading the database must not hand anyone a working key.
          responseBody: encryptJson(result.body),
          completedAt: new Date(),
        },
      });
      if (count !== 1) throw new ReservationSupersededError();
      return result;
    });
  } catch (error) {
    if (error instanceof ReservationSupersededError) {
      // NOTE: Nothing of ours was committed. The retry that took the key over is the request of
      // record now, so its recorded response (or a 409 while it still runs) is the answer.
      return replay<T>(where, params.requestHash);
    }
    // NOTE: Nothing was committed, so the reservation describes a write that did not happen.
    // Leaving it behind would answer 409 to every retry until the TTL expired, locking the caller
    // out of a write that never occurred. Only OUR row, and only while incomplete: by key, a
    // stalled worker would delete the reservation a retry took over. Best-effort: the original
    // error is what the caller needs.
    await prisma.idempotencyKey
      .deleteMany({ where: { id: reservationId, completedAt: null } })
      .catch(() => undefined);
    throw error;
  }

  return { outcome: "executed", response };
}

class ReservationSupersededError extends Error {
  constructor() {
    super("idempotency reservation was taken over while the request ran");
    this.name = "ReservationSupersededError";
  }
}

// NOTE: The insert IS the lock, so this is where a second request is decided. A reservation that
// has been sitting incomplete for longer than a request can plausibly take is treated as abandoned
// (a process that died mid-flight) and taken over ONCE: `deleteMany` with the staleness in its
// `where` means only one of several racing requests can win it, and whoever loses falls back to
// asking the row again.
async function reserve<T>(
  params: {
    principalUserId: bigint;
    orgId: bigint;
    key: string;
    requestHash: string;
  },
  now: Date,
  where: {
    orgId_principalUserId_key: {
      orgId: bigint;
      principalUserId: bigint;
      key: string;
    };
  },
): Promise<
  | { outcome: "reserved"; reservationId: bigint }
  | { outcome: "answered"; result: IdempotentResult<T> }
> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // NOTE: fazer-ai/projects#769. An interactive transaction, not a lone operation: the insert
      // checks its foreign key to the organization's row (`FOR KEY SHARE`), which a session holding
      // that row `FOR UPDATE` blocks, and a lone operation's 600 s budget let a create with a key
      // wait for the whole hold while the same create without one answered 503. Here the wait is
      // bounded like the work's (`lockTimeoutFor`), and the refusal leaves no reservation behind.
      const { id } = await prisma.$transaction((tx) =>
        tx.idempotencyKey.create({
          data: {
            principalUserId: params.principalUserId,
            orgId: params.orgId,
            key: params.key,
            requestHash: params.requestHash,
            expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
          },
          select: { id: true },
        }),
      );
      return { outcome: "reserved", reservationId: id };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const answer = await replay<T>(where, params.requestHash);
      if (answer.outcome !== "conflict" || attempt > 0) {
        return { outcome: "answered", result: answer };
      }
      const { count } = await prisma.idempotencyKey.deleteMany({
        where: {
          orgId: params.orgId,
          principalUserId: params.principalUserId,
          key: params.key,
          completedAt: null,
          createdAt: { lt: new Date(now.getTime() - IDEMPOTENCY_STALE_MS) },
        },
      });
      if (count === 0) return { outcome: "answered", result: answer };
    }
  }
  return { outcome: "answered", result: { outcome: "conflict" } };
}

async function replay<T>(
  where: {
    orgId_principalUserId_key: {
      orgId: bigint;
      principalUserId: bigint;
      key: string;
    };
  },
  requestHash: string,
): Promise<IdempotentResult<T>> {
  const existing = await prisma.idempotencyKey.findUnique({
    where,
    select: {
      requestHash: true,
      responseStatus: true,
      responseBody: true,
      completedAt: true,
    },
  });
  // NOTE: Gone between the failed insert and this read (expired and purged, in practice). Treating
  // it as a conflict asks the caller to retry, which is the answer that cannot invent a second
  // write.
  if (!existing) return { outcome: "conflict" };
  if (existing.requestHash !== requestHash) return { outcome: "mismatch" };
  if (existing.completedAt === null || existing.responseStatus === null) {
    return { outcome: "conflict" };
  }
  return {
    outcome: "replayed",
    response: {
      status: existing.responseStatus,
      body:
        existing.responseBody === null
          ? (null as T)
          : decryptJson<T>(existing.responseBody),
    },
  };
}

// NOTE: Called by the planner of issue #4. Exported with an injectable clock so the test does not
// have to wait a day.
// NOTE: fazer-ai/projects#648. A maintenance pass over every organization's rows, which owns no
// business rule of any of them: through the system client.
export async function purgeExpiredIdempotencyKeys(
  now: Date = new Date(),
): Promise<number> {
  const { count } = await systemPrisma.idempotencyKey.deleteMany({
    where: { expiresAt: { lt: now } },
  });
  return count;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "P2002"
  );
}

// NOTE: The HTTP shape of the same thing, so every route spells the header, the limits and the two
// refusals identically. Returns what the route should answer; the route still owns its own headers
// (`Cache-Control: no-store` on the key routes has to be set on the REPLAY too, since the replay
// carries the same token).
export interface IdempotentHttpResult<T> {
  status: number;
  body: T | { error: string };
  replayed: boolean;
}

export async function withRequestIdempotency<T>(params: {
  principalUserId: bigint;
  orgId: bigint;
  // NOTE: The API key making the request, null for a browser session: every activity the work
  // records is stamped with it (see `src/api/lib/actor-key.ts`).
  actorKeyId?: bigint | null;
  // NOTE: The OAuth client an MCP request came through (fazer-ai/projects#190), stamped the same way.
  actorOAuthClientId?: bigint | null;
  method: string;
  path: string;
  idempotencyKey: string | null;
  body: unknown;
  run: (tx: TransactionClient) => Promise<IdempotentResponse<T>>;
  // NOTE: See `withIdempotency`; without a key it simply runs before the transaction.
  outside?: () => Promise<void>;
  // NOTE: See `withIdempotency`.
  instanceWide?: boolean;
  translate: (key: string, fallback: string) => string;
}): Promise<IdempotentHttpResult<T>> {
  const credential = {
    keyId: params.actorKeyId ?? null,
    oauthClientId: params.actorOAuthClientId ?? null,
  };
  const run = (tx: TransactionClient) =>
    withActorCredential(credential, () => params.run(tx));
  const key = params.idempotencyKey;
  if (key === null) {
    // NOTE: No ledger to keep, but the work still runs in one transaction, so a route's body
    // behaves the same whether or not the caller sent a key.
    if (params.outside) await params.outside();
    const { status, body } = await workTransaction(params.instanceWide, run);
    return { status, body, replayed: false };
  }
  if (!isValidIdempotencyKey(key)) {
    // NOTE: Refused BEFORE `run`, so an oversized key never creates anything.
    return {
      status: 422,
      body: {
        error: params.translate(
          "errors.idempotencyKeyInvalid",
          `Idempotency-Key must be 1 to ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`,
        ),
      },
      replayed: false,
    };
  }

  const result = await withIdempotency({
    principalUserId: params.principalUserId,
    orgId: params.orgId,
    key,
    requestHash: requestHashOf(params.method, params.path, params.body),
    run,
    outside: params.outside,
    instanceWide: params.instanceWide,
  });

  if (result.outcome === "mismatch") {
    return {
      status: 422,
      body: {
        error: params.translate(
          "errors.idempotencyKeyReused",
          "This Idempotency-Key was already used for a different request",
        ),
      },
      replayed: false,
    };
  }
  if (result.outcome === "conflict") {
    return {
      status: 409,
      body: {
        error: params.translate(
          "errors.idempotencyKeyInFlight",
          "A request with this Idempotency-Key is still in progress",
        ),
      },
      replayed: false,
    };
  }
  const { status, body } = result.response;
  return { status, body, replayed: result.outcome === "replayed" };
}
