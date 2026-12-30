// NOTE: fazer-ai/projects#900 and fazer-ai/projects#1472 (docs/deletion.md, sections 3, 4 and 8). What the
// deletion of an organization and of an account share once the bucket keys are on the request: the
// passes that delete them, and what a run that threw does.

import type { Prisma } from "@/../generated/prisma/client";
import { deleteObject } from "@/api/features/attachments/attachments.storage";
import type {
  ClaimedJob,
  JobResult,
} from "@/api/features/core/jobs/jobs.service";
import { bucketOf } from "@/api/features/deletion/deletion.rules";
import { removePrefix } from "@/api/features/portability/exports.storage";
import {
  isCommitCutShort,
  isTransientDatabaseError,
  isWriteConflictError,
} from "@/api/lib/errors";
import logger from "@/api/lib/logger";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";

// NOTE: a bucket that refuses is tried again this much later, for as long as it takes.
export const DELETION_OBJECTS_RETRY_MS = 5 * 60_000;

// NOTE: fazer-ai/projects#900. A bucket that refused work a row batch needed. It waits like any bucket
// that refuses, for as long as it takes, and never spends the job's attempts.
export class BucketRefusedError extends Error {
  constructor(cause: unknown) {
    super("the bucket refused to abort an export's upload", { cause });
    this.name = "BucketRefusedError";
  }
}

// NOTE: fazer-ai/projects#900. What passes by itself: the database away or busy, a race lost to another
// transaction, a bucket that refuses. A transaction that outlived its own budget is not here, although
// a slow database can cause it: one that never fits its budget would come back forever with nobody
// told, and the queue's attempts already give a slow spell its retries.
function willPass(error: unknown): boolean {
  return (
    error instanceof BucketRefusedError ||
    isTransientDatabaseError(error) ||
    isCommitCutShort(error) ||
    isWriteConflictError(error)
  );
}

// NOTE: the end of a run that threw. Nobody can cancel a deletion under way, and past the rows the job
// is all that knows the keys, so a trouble that passes never spends the attempts: the run is tried
// again later from the saved progress. Anything else is thrown for the queue to count: retried with its
// backoff, then DEAD with the error, where the operator sees it and `retryJob` carries on from the same
// progress. `what` names the deletion and the step for the log.
export function retryIfItPasses(
  error: unknown,
  job: ClaimedJob,
  now: Date,
  what: string,
): JobResult {
  const about = { err: error, jobId: job.id.toString(), payload: job.payload };
  if (!willPass(error)) {
    logger.error(
      { ...about, attempt: job.attempts, maxAttempts: job.maxAttempts },
      `${what} failed`,
    );
    throw error;
  }
  logger.warn(about, `${what} failed, trying again later`);
  return {
    result: "reschedule",
    runAt: new Date(now.getTime() + DELETION_OBJECTS_RETRY_MS),
  };
}

// NOTE: one pass over the bucket's work stops after this long and goes on in the next run, well
// inside the queue's claim lifetime, with its progress kept on the request.
export const DELETION_OBJECTS_PASS_BUDGET_MS = 60_000;
export const DELETION_OBJECTS_BATCH = 25;
// NOTE: one delete that hangs counts as refused after this long, so a stalled bucket sends the job
// back for another try well inside its claim instead of holding it until the reaper takes it.
export const DELETION_OBJECT_TIMEOUT_MS = 30_000;

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`bucket delete took longer than ${ms} ms`)),
      ms,
    );
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

// NOTE: fazer-ai/projects#900. `withDeadline`, and past the deadline the request itself is cancelled
// through its signal: a delete nobody waits for any more must not go on beside the next try.
export function abortedAfter<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return withDeadline(work(AbortSignal.timeout(ms)), ms);
}

type Pass = "complete" | "failed" | "paused";

// NOTE: how many keys a pass reads at a time, and how many batches refused whole, one after the other,
// end it: that is a bucket down, not a bad key, and it must not be asked for every key of a long list.
const DELETION_KEYS_PAGE = 1000;
export const DELETION_REFUSED_BATCHES = 4;
const REFUSED_KEYS_LOGGED = 5;

// NOTE: fazer-ai/projects#1472. What differs between the two deletions that keep their keys on the
// request: the client that sees the row (the organization's own, or the instance's for an account),
// how the row says which pass it is in, and the name in the log.
export interface KeysOwner {
  label: string;
  run: <T>(work: (db: TransactionClient) => Promise<T>) => Promise<T>;
  // NOTE: true of the row only while it is in that pass, and never once its keys are settled.
  inPass: (pass: "first" | "second") => Prisma.Sql;
}

// NOTE: where a pass stands and the next keys of it, or null when the request is not in that pass
// (settled, or its rows already gone for the first, not yet for the second).
async function keysAhead(
  owner: KeysOwner,
  requestId: bigint,
  pass: "first" | "second",
): Promise<{ done: number; total: number; keys: string[] } | null> {
  const [row] = await owner.run(
    (db) =>
      db.$queryRaw<Array<{ done: number; total: number; keys: string[] }>>`
        SELECT objects_done AS done, cardinality(object_keys) AS total,
          object_keys[objects_done + 1 : objects_done + ${DELETION_KEYS_PAGE}::int] AS keys
        FROM deletion_requests
        WHERE id = ${requestId} AND objects_deleted_at IS NULL AND ${owner.inPass(pass)}`,
  );
  return row ?? null;
}

// NOTE: saves a batch: the keys gone count as done and the refused ones move to the end of the list, so
// everything before `objects_done` was deleted and nothing after it was. A compare-and-set on the
// pass, on the position and on the batch itself still being there: a refused batch leaves the position
// where it was with other keys at it, and a run that stalled over the first ones would otherwise count
// those as deleted. The rest of the list is taken from the row, which another run may have appended to.
async function saveBatch(
  owner: KeysOwner,
  requestId: bigint,
  pass: "first" | "second",
  position: number,
  batch: string[],
  gone: string[],
  refused: string[],
): Promise<boolean> {
  const count = await owner.run(
    (db) => db.$executeRaw`
    UPDATE deletion_requests SET
      object_keys = CASE WHEN ${refused.length === 0} THEN object_keys ELSE
        object_keys[1 : ${position}::int] || ${gone}::text[]
          || object_keys[${position + batch.length + 1}::int : cardinality(object_keys)]
          || ${refused}::text[] END,
      objects_done = ${position + gone.length}
    WHERE id = ${requestId} AND objects_deleted_at IS NULL
      AND ${owner.inPass(pass)}
      AND objects_done = ${position}
      AND object_keys[${position + 1}::int : ${position + batch.length}::int] = ${batch}::text[]`,
  );
  return count === 1;
}

// NOTE: deletes the request's keys from where the pass stands on, a batch at a time, saving after each
// batch how far it got. A key the bucket refuses does not stop the others (fazer-ai/projects#900): it
// goes to the end of the list and is tried again by a later pass. Answers `complete` only with every
// key gone, `failed` when some were refused (or the bucket is turned off, which is a failure to retry,
// never an empty bucket), and `paused` past its budget. The save is a compare-and-set (`saveBatch`): a
// run whose claim expired while it stalled, and whose work another run took over, writes nothing and
// stops. Runs with no transaction open.
export async function deleteKeysOf(
  owner: KeysOwner,
  requestId: bigint,
  pass: "first" | "second",
  {
    budgetMs = DELETION_OBJECTS_PASS_BUDGET_MS,
    timeoutMs = DELETION_OBJECT_TIMEOUT_MS,
  }: { budgetMs?: number; timeoutMs?: number } = {},
): Promise<Pass> {
  let ahead = await keysAhead(owner, requestId, pass);
  if (!ahead) return "paused";
  // NOTE: the keys this pass has yet to try, once each. The untried are always at the front.
  let left = ahead.total - ahead.done;
  // NOTE: a pass whose every key was already confirmed is complete, bucket or not.
  if (left <= 0) return "complete";
  if (!config.attachments) {
    logger.warn(
      { requestId: requestId.toString(), keys: left },
      `${owner.label}: attachments are off; the objects wait in the bucket until they are back on`,
    );
    return "failed";
  }
  // NOTE: the keys are in the bucket the request is bound to. A pass against another (the
  // configuration moved meanwhile) would count as deleted files it never reached, so it stops, like a
  // bucket that refuses, until the configuration names that bucket again; the operator's list says
  // why (`objectsBucketChanged`). A request with no bucket yet (hidden with attachments off) is bound
  // to this one.
  const current = bucketOf(config.attachments);
  let bound = await boundBucket(owner, requestId);
  if (bound === undefined) return "paused";
  if (bound === null) {
    await owner.run((db) =>
      db.deletionRequest.updateMany({
        where: { id: requestId, objectsBucket: null },
        data: { objectsBucket: current },
      }),
    );
    bound = await boundBucket(owner, requestId);
  }
  if (bound !== current) {
    logger.warn(
      { requestId: requestId.toString(), bound, current },
      `${owner.label}: the bucket configured is not the one the files are in; the purge waits`,
    );
    return "failed";
  }
  const started = Date.now();
  let position = ahead.done;
  let keys = ahead.keys;
  let deleted = 0;
  let refusedInARow = 0;
  const refusals: string[] = [];
  let reason: unknown;
  let outOfTime = false;
  while (left > 0) {
    if (keys.length === 0) {
      ahead = await keysAhead(owner, requestId, pass);
      if (!ahead || ahead.done !== position || ahead.keys.length === 0)
        return "paused";
      keys = ahead.keys;
    }
    const batch = keys.slice(0, Math.min(DELETION_OBJECTS_BATCH, left));
    keys = keys.slice(batch.length);
    const results = await Promise.allSettled(
      // NOTE: a key ending in `/` is an export's prefix (`exportObjectsOf`): every object under it.
      batch.map((k) =>
        abortedAfter(timeoutMs, (signal) =>
          k.endsWith("/")
            ? removePrefix("bucket", k, signal)
            : deleteObject(k, signal),
        ),
      ),
    );
    const gone = batch.filter((_, i) => results[i]?.status === "fulfilled");
    const refused = batch.filter((_, i) => results[i]?.status !== "fulfilled");
    if (
      !(await saveBatch(owner, requestId, pass, position, batch, gone, refused))
    )
      return "paused";
    position += gone.length;
    left -= batch.length;
    deleted += gone.length;
    refusals.push(...refused);
    reason ??= results.find((r) => r.status === "rejected")?.reason;
    refusedInARow = gone.length === 0 ? refusedInARow + 1 : 0;
    if (refusedInARow >= DELETION_REFUSED_BATCHES) break;
    if (Date.now() - started >= budgetMs && left > 0) {
      outOfTime = true;
      break;
    }
  }
  if (refusals.length > 0)
    logger.warn(
      {
        err: reason,
        requestId: requestId.toString(),
        refused: refusals.length,
        keys: refusals.slice(0, REFUSED_KEYS_LOGGED),
        deleted,
      },
      `${owner.label}: the bucket refused some objects; a later pass tries them again`,
    );
  // NOTE: out of time goes on at once only when the pass got somewhere, or a list of refused keys
  // longer than a pass would ask the bucket for them without a pause.
  if (outOfTime && (deleted > 0 || refusals.length === 0)) return "paused";
  return refusals.length > 0 ? "failed" : "complete";
}

async function boundBucket(
  owner: KeysOwner,
  requestId: bigint,
): Promise<string | null | undefined> {
  const row = await owner.run((db) =>
    db.deletionRequest.findUnique({
      where: { id: requestId },
      select: { objectsBucket: true },
    }),
  );
  return row ? row.objectsBucket : undefined;
}
