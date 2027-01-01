import {
  Prisma,
  type JobStatus as PrismaJobStatus,
} from "@/../generated/prisma/client";
import {
  type ActorVia,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import { track } from "@/api/lib/background";
import { reportError, reportJobError } from "@/api/lib/error-reporting";
import { errorText } from "@/api/lib/error-text";
import {
  isTransientDatabaseError,
  isWriteConflictError,
} from "@/api/lib/errors";
import logger from "@/api/lib/logger";
import {
  runInOrganization,
  runWithoutOrganization,
} from "@/api/lib/org-context";
// NOTE: fazer-ai/projects#648. The queue is the instance's, read and written across organizations
// (the claim, the reaper, the planners' lock, the operator's list), so through the system client; a
// write passed a caller's `client` runs in that caller's transaction and organization.
import prisma from "@/api/lib/system-prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";

// NOTE: The job queue lives in one table and needs no broker. A job is a row per `(kind, dedupeKey)`;
// a replica's tick claims due rows with `FOR UPDATE SKIP LOCKED`, runs their handlers and writes the
// outcome. The one rule everything below serves: a run owns its job only while the row is CLAIMED
// AND carries the `claimSeq` its claim handed out. Every write that closes a run checks both, so a
// run that lost the job (reaped after the TTL, cancelled, claimed again by someone else) writes
// nothing at all. See docs/jobs.md.

export type JobStatus = PrismaJobStatus;
export const JOB_STATUSES = [
  "PENDING",
  "CLAIMED",
  "DONE",
  "FAILED",
  "DEAD",
] as const satisfies readonly JobStatus[];

export interface JobRow {
  id: bigint;
  kind: string;
  dedupeKey: string;
  payload: unknown;
  runAt: Date;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  claimedAt: Date | null;
  claimSeq: number;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ClaimedJob extends JobRow {
  status: "CLAIMED";
  claimedAt: Date;
  // NOTE: fazer-ai/projects#648. The organization the job is about, which its handler runs in; null
  // for a sweep over everything, whose handler reads through the system client.
  orgId?: bigint | null;
}

export type JobResult =
  | { result: "done" }
  | { result: "reschedule"; runAt: Date }
  | { result: "fail"; error?: string };

export interface JobContext {
  // NOTE: The clock of the round that claimed the job. Injected in tests, `new Date()` otherwise.
  now: Date;
  // NOTE: fazer-ai/projects#677 (docs/portability.md 3.3). Renews the run's claim (`claimed_at`) under
  // the same compare-and-set on status and `claimSeq` that closes it, so the reaper does not hand a
  // live run that outlasts `JOBS_CLAIM_TTL_MS` to another replica. Answers false once the run no
  // longer owns its job (reaped, cancelled, claimed again), and the handler should stop. A handler
  // that always finishes inside the TTL never calls it.
  keepAlive?: () => Promise<boolean>;
}

export type JobHandler = (
  job: ClaimedJob,
  context: JobContext,
) => JobResult | Promise<JobResult>;

// NOTE: base 30 s x 2^attempts, +-20 % of jitter so a burst that failed together does not retry
// together. `attempts` already counts the run that just failed (the claim counts it), so the first
// retry waits about a minute. The exponent stops at 12 (about 34 h): past that the number only
// risks an invalid Date, and nothing waits that long on purpose.
export const JOB_BACKOFF_BASE_MS = 30_000;
const BACKOFF_JITTER = 0.2;
const BACKOFF_MAX_EXPONENT = 12;

export const JOB_ERROR_MAX_LENGTH = 1000;
export const NO_HANDLER_ERROR = "no handler";
export const CANCELLED_ERROR = "cancelled";
export const REAPED_ERROR = "claim expired";

// NOTE: One advisory lock for every planner, taken with the non-blocking variant: a replica that
// finds it held skips planning this round instead of queueing behind the one that holds it.
export const PLANNER_LOCK_KEY = "projects:planner";
const PLANNER_TIMEOUT_MS = 30_000;

const JOB_COLUMNS = Prisma.sql`id, kind, dedupe_key AS "dedupeKey", payload, run_at AS "runAt",
  status::text AS status, attempts, max_attempts AS "maxAttempts", claimed_at AS "claimedAt",
  claim_seq AS "claimSeq", last_error AS "lastError", created_at AS "createdAt",
  updated_at AS "updatedAt", org_id AS "orgId"`;

export interface ScheduleJobInput {
  kind: string;
  dedupeKey: string;
  payload?: unknown;
  runAt: Date;
  // NOTE: The organization a job about one task or person belongs to; left out (null) for a sweep
  // that runs over everything (docs/organizations.md, section 3.1).
  orgId?: bigint | null;
}

type WithOptionalClient<T extends unknown[]> =
  T | [client: TransactionClient | undefined, ...rest: T];

// NOTE: The optional transaction client comes FIRST (`upsertJob(tx, input)`), as the issue specifies,
// so the arity tells the two shapes apart.
function splitClient<T extends unknown[]>(
  args: WithOptionalClient<T>,
  arity: number,
): [TransactionClient | undefined, T] {
  return args.length > arity
    ? [args[0] as TransactionClient | undefined, args.slice(1) as T]
    : [undefined, args as T];
}

function payloadJson(payload: unknown): string {
  return JSON.stringify(payload ?? {});
}

// NOTE: Creates the job or reprograms it, and it is the ONE writer allowed to bring a finished job
// back: DONE, FAILED and DEAD return to PENDING with a fresh budget. That is right for a caller that
// means "this unit of work must run (again) at runAt", and wrong for a planner that merely makes sure
// the unit exists, which is why planners use `createJobIfAbsent` instead: through here, a planner
// passing every five minutes would re-run a purge that already ran this hour.
//
// A CLAIMED job keeps its status: a handler is running it, and letting another replica claim it now
// would run two copies side by side. It takes the new runAt and payload at once and is flagged
// `rearmed`, and the closing write of the run in flight turns it back to PENDING instead of recording
// that run's own outcome. Joins the caller's transaction when given one, so a mutation and the job it
// schedules commit or roll back together.
export function upsertJob(input: ScheduleJobInput): Promise<JobRow>;
export function upsertJob(
  client: TransactionClient | undefined,
  input: ScheduleJobInput,
): Promise<JobRow>;
export async function upsertJob(
  ...args: WithOptionalClient<[ScheduleJobInput]>
): Promise<JobRow> {
  const [client, [input]] = splitClient(args, 1);
  const now = new Date();
  const rows = await (client ?? prisma).$queryRaw<JobRow[]>`
    INSERT INTO jobs (kind, dedupe_key, payload, run_at, org_id, updated_at)
    VALUES (${input.kind}, ${input.dedupeKey}, ${payloadJson(input.payload)}::jsonb,
            ${input.runAt}, ${input.orgId ?? null}, ${now})
    ON CONFLICT (kind, dedupe_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      org_id = EXCLUDED.org_id,
      run_at = EXCLUDED.run_at,
      status = CASE WHEN jobs.status = 'CLAIMED' THEN 'CLAIMED'::"JobStatus"
                    ELSE 'PENDING'::"JobStatus" END,
      rearmed = jobs.status = 'CLAIMED',
      attempts = CASE WHEN jobs.status IN ('DONE', 'FAILED', 'DEAD') THEN 0
                      ELSE jobs.attempts END,
      last_error = CASE WHEN jobs.status IN ('DONE', 'FAILED', 'DEAD') THEN NULL
                        ELSE jobs.last_error END,
      updated_at = EXCLUDED.updated_at
    RETURNING ${JOB_COLUMNS}
  `;
  return rows[0] as JobRow;
}

// NOTE: A claimed run's own note for its next pass (a sweep's cursor), written only while the run
// still holds the claim, through the system client: a job with no organization is out of reach of the
// app role's row-level security. False when the claim was lost and nothing was written.
export async function saveClaimedPayload(
  job: Pick<ClaimedJob, "id" | "claimSeq">,
  payload: unknown,
): Promise<boolean> {
  const changed = await prisma.$executeRaw`
    UPDATE jobs SET payload = ${payloadJson(payload)}::jsonb
    WHERE id = ${job.id} AND status = 'CLAIMED' AND claim_seq = ${job.claimSeq}
  `;
  return changed === 1;
}

// NOTE: What a planner calls: the job for this unit of work is created if it does not exist and left
// exactly as it is if it does, whatever its status. `ON CONFLICT DO NOTHING` also makes two planners
// racing on one key safe without the advisory lock: the second insert waits for the first one's
// uncommitted row and then does nothing. Returns whether this call created the row.
export function createJobIfAbsent(input: ScheduleJobInput): Promise<boolean>;
export function createJobIfAbsent(
  client: TransactionClient | undefined,
  input: ScheduleJobInput,
): Promise<boolean>;
export async function createJobIfAbsent(
  ...args: WithOptionalClient<[ScheduleJobInput]>
): Promise<boolean> {
  const [client, [input]] = splitClient(args, 1);
  const rows = await (client ?? prisma).$queryRaw<Array<{ id: bigint }>>`
    INSERT INTO jobs (kind, dedupe_key, payload, run_at, org_id, updated_at)
    VALUES (${input.kind}, ${input.dedupeKey}, ${payloadJson(input.payload)}::jsonb,
            ${input.runAt}, ${input.orgId ?? null}, ${new Date()})
    ON CONFLICT (kind, dedupe_key) DO NOTHING
    RETURNING id
  `;
  return rows.length === 1;
}

export type CancelResult = "deleted" | "cancelled" | null;

// NOTE: A PENDING job is deleted. A CLAIMED one is marked DONE with `lastError = "cancelled"`: its
// handler is already running and cannot be stopped from here, but its closing write requires the row
// to still be CLAIMED, so whatever that run reports afterwards (a late success, a failure that would
// schedule a retry) lands on nothing. Anything already finished is left alone.
//
// The status is read UNDER the row lock. A failing run whose closing write commits between an
// unlocked read and the cancel's own write would leave the cancel acting on CLAIMED, marking DONE a
// job that is in fact queued for a retry; locked, the cancel waits for that write and sees PENDING.
export function cancelJob(
  kind: string,
  dedupeKey: string,
): Promise<CancelResult>;
export function cancelJob(
  client: TransactionClient | undefined,
  kind: string,
  dedupeKey: string,
): Promise<CancelResult>;
export async function cancelJob(
  ...args: WithOptionalClient<[string, string]>
): Promise<CancelResult> {
  const [client, [kind, dedupeKey]] = splitClient(args, 2);
  const run = async (tx: TransactionClient): Promise<CancelResult> => {
    const [row] = await tx.$queryRaw<Array<{ id: bigint; status: JobStatus }>>`
      SELECT id, status::text AS status FROM jobs
      WHERE kind = ${kind} AND dedupe_key = ${dedupeKey}
      FOR UPDATE
    `;
    if (row?.status === "PENDING") {
      await tx.job.delete({ where: { id: row.id } });
      return "deleted";
    }
    if (row?.status === "CLAIMED") {
      await tx.job.update({
        where: { id: row.id },
        data: {
          status: "DONE",
          lastError: CANCELLED_ERROR,
          rearmed: false,
          claimedAt: null,
        },
      });
      return "cancelled";
    }
    return null;
  };
  return client ? run(client) : prisma.$transaction(run);
}

// NOTE: A CTE, and MATERIALIZED on purpose, not the `WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP
// LOCKED)` the shape suggests. Written that way the subquery is the inner side of a semi-join, and
// the planner may re-run it once per outer row; each run skips what the previous one locked and hands
// back different rows, so the claim can take every due row instead of n (measured in fazer-ai/agents,
// issue #627: LIMIT 5 claimed 10). One evaluation is the guarantee the LIMIT needs.
//
// The claim is what counts an attempt (`attempts + 1`), so a run that crashes the process still
// spends budget and a poison job cannot loop forever through the reaper.
//
// Only the kinds this process has a handler for are claimed (fazer-ai/projects#93). During a rolling
// deploy the old replica and the new one share the table; claiming a kind the old image does not know
// used to send it straight to DEAD ("no handler"), silently dropping what the new release enqueued.
// Left alone, the job stays PENDING, attempts untouched, until a replica that knows it comes by. A
// process with no handler at all claims nothing: an empty list returns before the query, so it can
// never become "no filter".
export async function claimBatch(
  n: number,
  options: {
    now?: Date;
    client?: TransactionClient;
    kinds?: readonly string[];
  } = {},
): Promise<ClaimedJob[]> {
  const limit = Math.max(0, Math.floor(n));
  if (limit === 0) return [];
  const kinds = [...(options.kinds ?? registeredJobKinds())];
  if (kinds.length === 0) return [];
  const now = options.now ?? new Date();
  const rows = await (options.client ?? prisma).$queryRaw<ClaimedJob[]>`
    WITH due AS MATERIALIZED (
      SELECT id AS due_id FROM jobs
      WHERE status = 'PENDING' AND run_at <= ${now} AND kind = ANY(${kinds}::text[])
      ORDER BY run_at, id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE jobs SET
      status = 'CLAIMED',
      claimed_at = ${now},
      claim_seq = claim_seq + 1,
      attempts = attempts + 1,
      rearmed = false,
      updated_at = ${now}
    FROM due
    WHERE jobs.id = due.due_id
    RETURNING ${JOB_COLUMNS}
  `;
  return rows.sort(
    (a, b) =>
      a.runAt.getTime() - b.runAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export interface ReapedJob {
  id: bigint;
  kind: string;
  dedupeKey: string;
  status: JobStatus;
}

// NOTE: A claim older than the TTL belongs to a process that died or hung. The job goes back to
// PENDING WITHOUT a new attempt: the claim that was lost already counted one. A job whose lost claim
// was its last attempt goes to DEAD instead, or a handler that kills the process would be re-claimed
// every TTL forever. A hung run that wakes up later finds the row no longer CLAIMED under its token
// and writes nothing.
//
// A claim whose outcome this process holds and is still trying to write (`recordClosing`) is no dead
// claim, so its own reaper leaves it: after a database outage longer than the TTL, the first round
// would otherwise take the job before the write lands, and spend an attempt on a run that ended.
export async function reapStaleJobs(
  options: { now?: Date; ttlMs?: number } = {},
): Promise<ReapedJob[]> {
  const now = options.now ?? new Date();
  const ttlMs = options.ttlMs ?? config.jobs.claimTtlMs;
  const cutoff = new Date(now.getTime() - ttlMs);
  const held = [...unrecorded].filter((h) => Date.now() - h.triedAt < ttlMs);
  const reaped = await prisma.$queryRaw<ReapedJob[]>`
    UPDATE jobs SET
      status = CASE WHEN rearmed OR attempts < max_attempts THEN 'PENDING'::"JobStatus"
                    ELSE 'DEAD'::"JobStatus" END,
      attempts = CASE WHEN rearmed THEN 0 ELSE attempts END,
      last_error = CASE WHEN rearmed THEN NULL ELSE ${REAPED_ERROR}::text END,
      rearmed = false,
      claimed_at = NULL,
      updated_at = ${now}
    WHERE status = 'CLAIMED' AND claimed_at < ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM unnest(${held.map((h) => h.id)}::bigint[],
                             ${held.map((h) => h.claimSeq)}::int[]) AS held(id, claim_seq)
        WHERE held.id = jobs.id AND held.claim_seq = jobs.claim_seq)
    RETURNING id, kind, dedupe_key AS "dedupeKey", status::text AS status
  `;
  for (const job of reaped)
    if (job.status === "DEAD") gaveUp(job, REAPED_ERROR);
  return reaped;
}

// NOTE: a job past its last attempt is nobody's to run again until an operator does, and only the table
// would say so: it is logged whole here and reported once (docs/error-reporting.md).
function gaveUp(job: { id: bigint; kind: string }, error: unknown) {
  logger.error(
    { jobId: job.id.toString(), kind: job.kind },
    "jobs: a job ran out of attempts\n%s",
    errorText(error),
  );
  reportJobError(error, job);
}

// NOTE: fazer-ai/projects#677. A live run's claim, renewed: `claimed_at` moves to now only while the
// row is still CLAIMED under this run's token, the same two halves every closing write checks, so a
// run that lost its job cannot revive a claim another replica holds now.
export async function renewClaim(
  job: Pick<ClaimedJob, "id" | "claimSeq">,
  now: Date = new Date(),
): Promise<boolean> {
  const renewed = await prisma.$executeRaw`
    UPDATE jobs SET claimed_at = ${now}, updated_at = ${now}
    WHERE id = ${job.id} AND status = 'CLAIMED' AND claim_seq = ${job.claimSeq}
  `;
  return renewed > 0;
}

const handlers = new Map<string, JobHandler>();

// NOTE: Returns a function that puts back whatever was registered before, because the registry is
// process-global and a test that installs a handler must not leave it for the next file.
export function registerJobHandler(
  kind: string,
  handler: JobHandler,
): () => void {
  const previous = handlers.get(kind);
  handlers.set(kind, handler);
  return () => {
    if (previous) handlers.set(kind, previous);
    else handlers.delete(kind);
  };
}

export function jobHandlerFor(kind: string): JobHandler | undefined {
  return handlers.get(kind);
}

// NOTE: The kinds this process can run, which is exactly what its claim may take.
export function registeredJobKinds(): string[] {
  return [...handlers.keys()].sort();
}

export interface UnhandledDueKind {
  kind: string;
  count: number;
}

// NOTE: Due PENDING jobs of kinds this process has no handler for: the ones its claim leaves for
// another replica. `bun jobs tick` reports them, so a job that nobody can run is visible instead of
// just sitting there.
export async function unhandledDueKinds(
  options: { now?: Date; kinds?: readonly string[] } = {},
): Promise<UnhandledDueKind[]> {
  const kinds = [...(options.kinds ?? registeredJobKinds())];
  const rows = await prisma.job.groupBy({
    by: ["kind"],
    where: {
      status: "PENDING",
      runAt: { lte: options.now ?? new Date() },
      kind: { notIn: kinds },
    },
    _count: { _all: true },
    orderBy: { kind: "asc" },
  });
  return rows.map((row) => ({ kind: row.kind, count: row._count._all }));
}

export function backoffMs(
  attempts: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.min(Math.max(attempts, 0), BACKOFF_MAX_EXPONENT);
  const nominal = JOB_BACKOFF_BASE_MS * 2 ** exponent;
  const jitter = 1 - BACKOFF_JITTER + 2 * BACKOFF_JITTER * random();
  return Math.round(nominal * jitter);
}

// NOTE: `lastError` is written by the same statement that closes the run, so a character Postgres
// refuses in `text` (a NUL, a lone surrogate) would fail that statement and leave the job CLAIMED
// until the reaper. Whatever a handler threw is cleaned here first, and bounded.
export function sanitizeJobError(error: unknown): string {
  let text: string;
  if (error instanceof Error) text = error.message || error.name;
  else if (typeof error === "string") text = error;
  else if (error === undefined || error === null) text = "failed";
  else text = String(error);
  return text
    .replaceAll("\u0000", "")
    .slice(0, JOB_ERROR_MAX_LENGTH)
    .toWellFormed();
}

export type JobOutcome =
  "done" | "rescheduled" | "retrying" | "dead" | "rearmed" | "superseded";

interface Closing {
  status: "PENDING" | "DONE" | "DEAD";
  runAt?: Date;
  attempts?: number;
  lastError: string | null;
}

// NOTE: THE compare-and-set. The CTE locks the row only while it is still CLAIMED under this run's
// token; a row that was cancelled (DONE), reaped (PENDING) or claimed again (a higher claimSeq)
// matches nothing and the run's outcome is dropped. Checking only `claimSeq` is not enough: a cancel
// leaves the token as it was, and a late failure would put a cancelled job back to PENDING with a
// backoff. A row re-armed while the run was in flight goes back to PENDING with the values the
// re-arm wrote, whatever the run reports: the re-arm is the newer intent.
type Written = { applied: false } | { applied: true; rearmed: boolean };

async function closeClaim(
  job: ClaimedJob,
  closing: Closing,
  now: Date,
): Promise<Written> {
  const rows = await prisma.$queryRaw<Array<{ rearmed: boolean }>>`
    WITH owned AS MATERIALIZED (
      SELECT id, rearmed FROM jobs
      WHERE id = ${job.id} AND status = 'CLAIMED' AND claim_seq = ${job.claimSeq}
      FOR UPDATE
    )
    UPDATE jobs SET
      status = CASE WHEN owned.rearmed THEN 'PENDING'::"JobStatus"
                    ELSE ${closing.status}::"JobStatus" END,
      run_at = CASE WHEN owned.rearmed THEN jobs.run_at
                    ELSE COALESCE(${closing.runAt ?? null}::timestamp(3), jobs.run_at) END,
      attempts = CASE WHEN owned.rearmed THEN 0
                      ELSE COALESCE(${closing.attempts ?? null}::int, jobs.attempts) END,
      last_error = CASE WHEN owned.rearmed THEN NULL ELSE ${closing.lastError}::text END,
      rearmed = false,
      claimed_at = NULL,
      updated_at = ${now}
    FROM owned
    WHERE jobs.id = owned.id
    RETURNING owned.rearmed AS rearmed
  `;
  const [row] = rows;
  return row ? { applied: true, rearmed: row.rearmed } : { applied: false };
}

// NOTE: The outcomes this process could not write yet, each with when its last try failed: one whose
// try has hung for a whole TTL is no longer vouched for, and the reaper takes the job as any other.
interface Unrecorded {
  id: bigint;
  claimSeq: number;
  triedAt: number;
}
const unrecorded = new Set<Unrecorded>();

const RECORD_RETRY_FIRST_MS = 100;
const RECORD_RETRY_MAX_MS = 2_000;

// NOTE: fazer-ai/projects#900. The database that goes away during a run is usually still away when the
// run ends, and an outcome that is lost leaves the job to the reaper, which spends the attempt: five
// outages would kill a job whose handler asked for another try each time. So a write that fails for a
// trouble that passes is tried again until it lands or the run turns out not to own the job any more.
// The round does not wait past the claim's TTL (`runClaimedBatch`), and a graceful shutdown waits for
// it like any background work, inside its own timeout.
async function recordClosing(
  job: ClaimedJob,
  closing: Closing,
  now: Date,
): Promise<Written> {
  const mine: Unrecorded = { id: job.id, claimSeq: job.claimSeq, triedAt: 0 };
  const ended = Promise.withResolvers<void>();
  let wait = RECORD_RETRY_FIRST_MS;
  try {
    while (true) {
      try {
        const written = await closeClaim(job, closing, now);
        return written.applied || mine.triedAt === 0
          ? written
          : await closedByLostAnswer(job, closing, now);
      } catch (error) {
        if (!isTransientDatabaseError(error) && !isWriteConflictError(error))
          throw error;
        if (mine.triedAt === 0) {
          unrecorded.add(mine);
          track(ended.promise);
          logger.warn(
            { err: error, jobId: job.id.toString(), kind: job.kind },
            "jobs: could not record the outcome of a run yet, trying again",
          );
        }
        mine.triedAt = Date.now();
      }
      await Bun.sleep(wait);
      wait = Math.min(wait * 2, RECORD_RETRY_MAX_MS);
    }
  } finally {
    unrecorded.delete(mine);
    ended.resolve();
  }
}

// NOTE: A try can commit and lose only its answer, and the next one then finds the row closed. The row
// still as that write left it, under the same token and instant, is this run's own outcome; anything
// else is somebody's newer write, and this run says it was superseded. Read only, so the outcome is
// never applied twice.
async function closedByLostAnswer(
  job: ClaimedJob,
  closing: Closing,
  now: Date,
): Promise<Written> {
  const row = await prisma.job.findUnique({ where: { id: job.id } });
  if (
    row?.claimSeq !== job.claimSeq ||
    row.updatedAt.getTime() !== now.getTime()
  )
    return { applied: false };
  if (
    row.status === closing.status &&
    row.lastError === closing.lastError &&
    (!closing.runAt || row.runAt.getTime() === closing.runAt.getTime())
  )
    return { applied: true, rearmed: false };
  return row.status === "PENDING" &&
    row.attempts === 0 &&
    row.lastError === null
    ? { applied: true, rearmed: true }
    : { applied: false };
}

async function close(
  job: ClaimedJob,
  closing: Closing,
  outcome: JobOutcome,
  now: Date,
): Promise<JobOutcome> {
  const written = await recordClosing(job, closing, now);
  if (!written.applied) {
    // NOTE: Not an error: the guard doing its job. Logged because the handler DID run, side effects
    // included, and an ordering nobody can see is the one nobody can debug.
    logger.warn(
      {
        jobId: job.id.toString(),
        kind: job.kind,
        claimSeq: job.claimSeq,
        outcome,
      },
      "jobs: the run no longer owned its job, outcome discarded",
    );
    return "superseded";
  }
  return written.rearmed ? "rearmed" : outcome;
}

// NOTE: Runs one claimed job through its handler and records the outcome. A throw is a failure like
// any other. `now` is the clock of the round, which is what the backoff counts from.
export async function runJob(
  job: ClaimedJob,
  options: {
    now?: Date;
    // NOTE: told after every renewal the handler made, so the runtime's own wait on the handler
    // (the TTL race of `runClaimedBatch`) starts over with the claim.
    onKeepAlive?: () => void;
  } = {},
): Promise<JobOutcome> {
  const handler = handlers.get(job.kind);
  if (!handler) {
    // NOTE: The claim only takes registered kinds, so this is the guard for a handler unregistered
    // between the claim and the run (a test restoring its registry, a caller passing its own
    // `kinds`). Straight to DEAD, not through the backoff: no retry can make a handler appear.
    const outcome = await close(
      job,
      { status: "DEAD", lastError: NO_HANDLER_ERROR },
      "dead",
      options.now ?? new Date(),
    );
    if (outcome === "dead") gaveUp(job, NO_HANDLER_ERROR);
    return outcome;
  }
  let result: JobResult;
  let thrown: unknown;
  try {
    // NOTE: fazer-ai/projects#648. A job about one organization's row runs in that organization, so
    // the row-level security policies admit its rows and nothing else; a sweep's runs in none.
    const context: JobContext = {
      now: options.now ?? new Date(),
      keepAlive: async () => {
        const owned = await renewClaim(job);
        if (owned) options.onKeepAlive?.();
        return owned;
      },
    };
    result =
      job.orgId != null
        ? await runInOrganization(job.orgId, null, () => handler(job, context))
        : await runWithoutOrganization(() => handler(job, context));
  } catch (error) {
    thrown = error;
    result = { result: "fail", error: sanitizeJobError(error) };
  }
  const now = options.now ?? new Date();
  if (result?.result === "done") {
    return close(job, { status: "DONE", lastError: null }, "done", now);
  }
  if (
    result?.result === "reschedule" &&
    result.runAt instanceof Date &&
    !Number.isNaN(result.runAt.getTime())
  ) {
    // NOTE: A reschedule is a pass that worked, so the failure budget is cleared: a job that
    // reschedules itself forever must not die on the fifth transient error of its lifetime.
    return close(
      job,
      { status: "PENDING", runAt: result.runAt, attempts: 0, lastError: null },
      "rescheduled",
      now,
    );
  }
  const error =
    result?.result === "fail"
      ? sanitizeJobError(result.error)
      : "invalid handler result";
  if (job.attempts >= job.maxAttempts) {
    const outcome = await close(
      job,
      { status: "DEAD", lastError: error },
      "dead",
      now,
    );
    if (outcome === "dead") gaveUp(job, thrown ?? error);
    return outcome;
  }
  return close(
    job,
    {
      status: "PENDING",
      runAt: new Date(now.getTime() + backoffMs(job.attempts)),
      lastError: error,
    },
    "retrying",
    now,
  );
}

export interface PlannerContext {
  tx: TransactionClient;
  now: Date;
  // NOTE: Work of a planner that needs a transaction of its own (fazer-ai/projects#260): handed
  // here, it runs once the planners' transaction has committed and released its connection, in
  // the order it was handed. Never open one from inside a planner: the planners' transaction
  // holds a connection of the pool for as long as it runs, so on a pool of one
  // (`DATABASE_POOL_MAX=1`) the inner one waits for a connection that is never free, the pass
  // fails and every job the planners before it scheduled is rolled back.
  afterCommit: (work: () => Promise<unknown>) => void;
}

// NOTE: Returns how many jobs it created. Planners run inside one transaction that holds the planner
// lock, and must schedule through `createJobIfAbsent(tx, ...)`, never `upsertJob`.
export type Planner = (context: PlannerContext) => Promise<number | undefined>;

const planners = new Set<Planner>();

export function registerPlanner(planner: Planner): () => void {
  planners.add(planner);
  return () => {
    planners.delete(planner);
  };
}

// NOTE: A test seam: empties the planner registry and returns what puts the previous planners back.
// The registry is process-global and the integration files share one process, so a file that
// counts what `runPlanner` planned would otherwise count the planners any earlier file registered
// (`registerAppJobs` adds the dispatcher's).
export function isolatePlanners(): () => void {
  const previous = [...planners];
  planners.clear();
  return () => {
    planners.clear();
    for (const planner of previous) planners.add(planner);
  };
}

// NOTE: The advisory lock is economy, not correctness: `createJobIfAbsent` already makes planning
// idempotent across replicas through the unique `(kind, dedupeKey)`. It spares the second replica the
// work, and the `try` variant means it never waits: a replica that finds the lock taken skips this
// round and the holder plans for both.
export async function runPlanner(
  options: { now?: Date } = {},
): Promise<{ ran: boolean; planned: number }> {
  const now = options.now ?? new Date();
  const followUps: Array<() => Promise<unknown>> = [];
  const afterCommit = (work: () => Promise<unknown>) => {
    followUps.push(work);
  };
  const result = await prisma.$transaction(
    async (tx) => {
      const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtext(${PLANNER_LOCK_KEY})) AS locked
      `;
      if (!lock?.locked) return { ran: false, planned: 0 };
      let planned = 0;
      for (const planner of planners) {
        planned += (await planner({ tx, now, afterCommit })) ?? 0;
      }
      return { ran: true, planned };
    },
    { timeout: PLANNER_TIMEOUT_MS },
  );
  // NOTE: Past the commit, so what the planners scheduled stands whatever happens here: a
  // follow-up that fails is logged and the next ones still run. The planner lock is gone by now,
  // so a follow-up must be safe to run on two replicas at once.
  for (const work of followUps) {
    try {
      await work();
    } catch (error) {
      logger.error({ err: error }, "jobs: planner follow-up failed");
      reportError(error, { route: "jobs planner follow-up" });
    }
  }
  return result;
}

export const JOBS_LIST_DEFAULT_LIMIT = 50;
export const JOBS_LIST_MAX_LIMIT = 200;

export async function listJobs(params: {
  status?: JobStatus;
  kind?: string;
  limit?: number;
  offset?: number;
}): Promise<{ data: JobRow[]; total: number; limit: number; offset: number }> {
  const limit = params.limit ?? JOBS_LIST_DEFAULT_LIMIT;
  const offset = params.offset ?? 0;
  const where = {
    ...(params.status ? { status: params.status } : {}),
    ...(params.kind ? { kind: params.kind } : {}),
  };
  const [data, total] = await Promise.all([
    prisma.job.findMany({
      where,
      orderBy: { id: "desc" },
      take: limit,
      skip: offset,
      omit: { rearmed: true },
    }),
    prisma.job.count({ where }),
  ]);
  return { data, total, limit, offset };
}

export class JobNotFoundError extends Error {
  constructor(id: bigint) {
    super(`Job ${id} not found`);
    this.name = "JobNotFoundError";
  }
}

export class JobNotRetryableError extends Error {
  constructor(readonly job: JobRow) {
    super(
      `Job ${job.id} is ${job.status}; only DEAD or FAILED jobs can be retried`,
    );
    this.name = "JobNotRetryableError";
  }
}

const RETRY_AUDITED_FIELDS = [
  "status",
  "attempts",
  "runAt",
  "lastError",
] as const;

function auditView(job: JobRow): Record<string, unknown> {
  return {
    status: job.status,
    attempts: job.attempts,
    runAt: job.runAt.toISOString(),
    lastError: job.lastError,
  };
}

// NOTE: An operator's way out of DEAD (and FAILED): back to PENDING, due now, with a fresh budget, so
// it runs on the next round. Anything else is refused rather than silently re-run: a DONE job is
// revived by the code that owns its kind (`upsertJob`), and a PENDING or CLAIMED one is already on its
// way. The preimage is read under the row lock, and the retry is recorded as an activity on the job
// in the same transaction, with the operator as the actor.
export async function retryJob(
  id: bigint,
  // NOTE: `orgId` is the operator's organization: a sweep's job has none of its own, and the
  // activity of a retry is always some organization's (docs/organizations.md, section 3.1).
  actor: { id: bigint | null; via: ActorVia; orgId: bigint },
  options: { client?: TransactionClient; now?: Date } = {},
): Promise<JobRow> {
  const now = options.now ?? new Date();
  const run = async (tx: TransactionClient): Promise<JobRow> => {
    const [existing] = await tx.$queryRaw<JobRow[]>`
      SELECT ${JOB_COLUMNS} FROM jobs WHERE id = ${id} FOR UPDATE
    `;
    if (!existing) throw new JobNotFoundError(id);
    if (existing.status !== "DEAD" && existing.status !== "FAILED") {
      throw new JobNotRetryableError(existing);
    }
    const [job] = await tx.$queryRaw<JobRow[]>`
      UPDATE jobs SET
        status = 'PENDING',
        attempts = 0,
        run_at = ${now},
        last_error = NULL,
        claimed_at = NULL,
        rearmed = false,
        updated_at = ${now}
      WHERE id = ${id}
      RETURNING ${JOB_COLUMNS}
    `;
    const retried = job as JobRow;
    const before = auditView(existing);
    const after = auditView(retried);
    const changed = RETRY_AUDITED_FIELDS.filter(
      (field) => before[field] !== after[field],
    );
    await recordActivity(tx, {
      entityType: "JOB",
      entityId: id,
      orgId: actor.orgId,
      actorId: actor.id,
      actorVia: actor.via,
      action: "job.retried",
      before: Object.fromEntries(changed.map((f) => [f, before[f]])),
      after: Object.fromEntries(changed.map((f) => [f, after[f]])),
      meta: { kind: retried.kind, dedupeKey: retried.dedupeKey },
    });
    return retried;
  };
  return options.client ? run(options.client) : prisma.$transaction(run);
}
