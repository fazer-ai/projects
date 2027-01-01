import { registerCoreJobs } from "@/api/features/core/jobs/core-jobs";
import {
  type ClaimedJob,
  claimBatch,
  type JobOutcome,
  reapStaleJobs,
  runJob,
  runPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { background } from "@/api/lib/shutdown";
import config from "@/config";

// NOTE: The tick that drives the queue, inside the app's own process. A chained `setTimeout` rather
// than an interval, so a slow round never overlaps the next one: the next is armed only when this one
// ends.

export const PLANNER_INTERVAL_MS = 5 * 60_000;

export interface TickSummary {
  reaped: number;
  claimed: number;
  ran: number;
  done: number;
  rescheduled: number;
  retrying: number;
  dead: number;
  rearmed: number;
  superseded: number;
  // NOTE: A handler still running past its claim TTL. The round stops waiting on it instead of
  // blocking there forever, so the one handler that never returns cannot also stop the reaper and
  // the claim behind it from ever running again. See "the claim and the reaper" in docs/jobs.md.
  abandoned: number;
}

// NOTE: `concurrency` lanes, each pulling its own next item with `claim()` and handing it to `run()`
// until `claim()` reports there is nothing left (`undefined`). Exported as a seam: the property this
// guards (one lane's failure must not decide the others') is a plain control-flow property of the
// lanes, easiest to prove directly with fakes instead of through a real claim and a real handler.
// `Promise.all` rejects the instant ANY of its promises rejects, without waiting for the rest, so a
// `claim()` that throws must never escape a lane: escaping would end the round while a sibling lane
// is still mid-`run()`, and the caller (a round ending, the next one arming) would have no way to
// know handlers from this round are still out there when it decides whether to start the next one.
export async function runLanes<T>(
  concurrency: number,
  claim: () => Promise<T | undefined>,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let stopped = false;
  async function lane(): Promise<void> {
    while (!stopped) {
      let item: T | undefined;
      try {
        item = await claim();
      } catch (error) {
        // NOTE: Every lane stops looking for more work, but none is cut off mid-`run()`: this only
        // decides what happens NEXT, so a sibling lane already running a job keeps running it to the
        // end before this function (and whoever awaits it) returns.
        stopped = true;
        logger.error(
          { err: error },
          "jobs: could not claim the next job, stopping this round's lanes",
        );
        reportError(error, { route: "jobs claim" });
        return;
      }
      if (item === undefined) {
        stopped = true;
        return;
      }
      await run(item);
    }
  }
  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, () => lane()),
  );
}

// NOTE: Claims and runs at most `maxBatch` jobs, at most `concurrency` at a time, one claim per free
// lane rather than the whole batch up front. Claiming ahead of a free lane starts a job's claim TTL
// before a handler can even begin: with a batch bigger than the concurrency, a later wave can sit
// claimed through one or more earlier waves before it gets to run, and that wait counts against the
// same TTL the reaper uses to decide the claim is abandoned, so a handler well inside its own budget
// could still be reaped and re-run by another replica. Claiming one job per lane, right when the
// lane is free, keeps a job's TTL clock starting at (or after) the moment it begins running.
async function runClaimedBatch(
  maxBatch: number,
  concurrency: number,
  ttlMs: number,
  now: Date | undefined,
  summary: TickSummary,
  mayClaim: () => boolean,
  awaitRenewing = false,
): Promise<void> {
  let budget = Math.max(0, Math.floor(maxBatch));

  async function claimNext(): Promise<ClaimedJob | undefined> {
    if (budget <= 0 || !mayClaim()) return undefined;
    budget -= 1;
    const [job] = await claimBatch(1, { now });
    if (job) summary.claimed += 1;
    return job;
  }

  async function runOne(job: ClaimedJob): Promise<void> {
    let timer!: ReturnType<typeof setTimeout>;
    const timedOut = new Promise<"timed-out">((resolve) => {
      timer = setTimeout(() => resolve("timed-out"), ttlMs);
    });
    // NOTE: fazer-ai/projects#677. A handler that renews its claim (`keepAlive`, the export's
    // snapshot) is a live run the reaper leaves alone, but the round still stops waiting for it at the
    // TTL, as for any other long handler: an export of hours must not hold the next round, its planner
    // and every other kind behind it. It goes on in the background and closes its own row.
    let renewed = false;
    const onKeepAlive = () => {
      renewed = true;
    };
    // NOTE: Not awaited directly: a handler that never settles must not stop this lane, or the
    // round, from moving on. `runJob` closes the row itself (CAS on status + claimSeq), so whatever
    // this reports, whenever it reports it, lands safely whether or not the round is still around
    // to hear it.
    const settling = runJob(job, { now, onKeepAlive }).then(
      (outcome) => {
        clearTimeout(timer);
        return outcome;
      },
      (error) => {
        clearTimeout(timer);
        throw error;
      },
    );
    let result: JobOutcome | "timed-out";
    try {
      result = await Promise.race([settling, timedOut]);
      if (result === "timed-out" && renewed && awaitRenewing)
        result = await settling;
    } catch (error) {
      // NOTE: The handler's own errors never get here (they are the job's failure, already closed
      // by `runJob`); this is the closing write itself refused for good (while the database is only
      // away, `runJob` keeps trying). The row stays CLAIMED and the reaper hands it back after the
      // TTL. One job's write must not decide the other jobs' rounds.
      logger.error(
        { err: error, jobId: job.id.toString(), kind: job.kind },
        "jobs: could not record the outcome of a run",
      );
      reportError(error, { route: "jobs outcome" });
      return;
    }
    if (result === "timed-out") {
      summary.abandoned += 1;
      if (renewed)
        logger.info(
          { jobId: job.id.toString(), kind: job.kind, claimSeq: job.claimSeq },
          "jobs: a handler that keeps its claim alive goes on in the background, moving on to the next job",
        );
      else
        logger.warn(
          { jobId: job.id.toString(), kind: job.kind, claimSeq: job.claimSeq },
          "jobs: a handler is still running past its claim TTL, moving on to the next job",
        );
      settling.then(
        (outcome) =>
          logger.info(
            { jobId: job.id.toString(), kind: job.kind, outcome },
            "jobs: a handler abandoned past its claim TTL finished afterwards",
          ),
        (error) => {
          logger.error(
            { err: error, jobId: job.id.toString(), kind: job.kind },
            "jobs: could not record the outcome of a run abandoned past its claim TTL",
          );
          reportError(error, { route: "jobs outcome" });
        },
      );
      return;
    }
    summary.ran += 1;
    summary[result] += 1;
  }

  await runLanes(concurrency, claimNext, runOne);
}

// NOTE: One round of the runtime and nothing else: reaper, claim of up to a batch, handlers with
// bounded parallelism. No timer, which is what `bun scripts/jobs.ts tick` and the tests run. The
// planner is not part of it: it keeps its own five-minute cadence in the timer loop below, so a
// manual tick runs exactly the jobs that are due.
export async function runTickOnce(
  options: {
    now?: Date;
    batch?: number;
    concurrency?: number;
    ttlMs?: number;
    // NOTE: asked before every claim. The timer loop passes "this round's generation is still the
    // current one", so a stop (a graceful shutdown's drain, src/api/lib/shutdown.ts) ends the claims
    // of a round already running, not only the next round; the jobs it already claimed still run.
    mayClaim?: () => boolean;
    // NOTE: For a one-shot caller (`bun jobs tick`), which exits after the round: wait for a handler
    // that keeps its claim alive past the TTL instead of leaving it behind (fazer-ai/projects#677). The
    // server's loop never sets it, so its next round does not wait for an export.
    awaitRenewing?: boolean;
  } = {},
): Promise<TickSummary> {
  const { now } = options;
  const ttlMs = options.ttlMs ?? config.jobs.claimTtlMs;
  const reaped = await reapStaleJobs({ now, ttlMs });
  const summary: TickSummary = {
    reaped: reaped.length,
    claimed: 0,
    ran: 0,
    done: 0,
    rescheduled: 0,
    retrying: 0,
    dead: 0,
    rearmed: 0,
    superseded: 0,
    abandoned: 0,
  };
  await runClaimedBatch(
    options.batch ?? config.jobs.batch,
    options.concurrency ?? config.jobs.concurrency,
    ttlMs,
    now,
    summary,
    options.mayClaim ?? (() => true),
    options.awaitRenewing ?? false,
  );
  return summary;
}

// NOTE: The handles live on globalThis because `bun --hot` re-evaluates this module and leaves the
// previous module's timers armed: a module-level variable would be a fresh one that knows nothing of
// them, and every reload would stack another loop beside the first.
const HANDLES = Symbol.for("projects.jobs");

interface Handles {
  timer: ReturnType<typeof setTimeout> | undefined;
  // NOTE: Bumped by every stop. Clearing the timer does not cancel a round already running, parked on
  // an await with no handle to clear; what can be cancelled is its DECISION to arm the next one, and
  // that needs a token to compare against when it resumes.
  generation: number;
  lastPlannedAt: number | undefined;
}

function handles(): Handles {
  const g = globalThis as unknown as Record<symbol, Handles | undefined>;
  g[HANDLES] ??= { timer: undefined, generation: 0, lastPlannedAt: undefined };
  return g[HANDLES];
}

export function jobsRuntimeState(): { generation: number; armed: boolean } {
  const h = handles();
  return { generation: h.generation, armed: h.timer !== undefined };
}

async function runRound(): Promise<void> {
  const h = handles();
  const generation = h.generation;
  const now = Date.now();
  if (
    h.lastPlannedAt === undefined ||
    now - h.lastPlannedAt >= PLANNER_INTERVAL_MS
  ) {
    // NOTE: Stamped before it runs, so a planner that keeps failing is retried on its cadence and not
    // on every tick, and its failure does not keep the due jobs from running below.
    h.lastPlannedAt = now;
    try {
      await runPlanner();
    } catch (error) {
      logger.error({ err: error }, "jobs: planner failed");
      reportError(error, { route: "jobs planner" });
    }
  }
  const summary = await runTickOnce({
    mayClaim: () => handles().generation === generation,
  });
  if (summary.claimed > 0 || summary.reaped > 0) {
    logger.debug({ ...summary }, "jobs: round finished");
  }
}

export interface StartJobsOptions {
  // NOTE: Test seams. Production passes nothing and runs `runRound` every `JOBS_TICK_MS`.
  tick?: () => Promise<unknown>;
  tickMs?: number;
  firstDelayMs?: number;
}

// NOTE: The only place a round is armed, and so the only place the generation has to be checked: a
// round that resumes after a stop (or after a reload started a newer generation) comes back here and
// is refused.
function arm(
  generation: number,
  delay: number,
  tick: () => Promise<unknown>,
  tickMs: number,
): void {
  const h = handles();
  if (h.generation !== generation) return;
  const timer = setTimeout(() => {
    if (handles().timer === timer) handles().timer = undefined;
    // NOTE: a round in flight is background work a graceful shutdown waits for (src/api/lib/shutdown.ts),
    // after `stopJobs` has kept the loop from arming another.
    background(loop(generation, tick, tickMs));
  }, delay);
  h.timer = timer;
}

async function loop(
  generation: number,
  tick: () => Promise<unknown>,
  tickMs: number,
): Promise<void> {
  try {
    await tick();
  } catch (error) {
    logger.error({ err: error }, "jobs: round failed");
    reportError(error, { route: "jobs round" });
  }
  arm(generation, tickMs, tick, tickMs);
}

// NOTE: Called from the `listen` callback in src/index.ts, which fires again on every `bun --hot`
// reload: it stops whatever the previous module left running first, so a reload replaces the loop
// instead of adding one. `JOBS_ENABLED=false` arms nothing at all.
export function startJobs(options: StartJobsOptions = {}): void {
  stopJobs();
  if (!config.jobs.enabled) {
    logger.info("jobs: runtime disabled (JOBS_ENABLED=false)");
    return;
  }
  registerCoreJobs();
  const tickMs = options.tickMs ?? config.jobs.tickMs;
  arm(
    handles().generation,
    options.firstDelayMs ?? tickMs,
    options.tick ?? runRound,
    tickMs,
  );
  logger.info(
    {
      tickMs,
      batch: config.jobs.batch,
      concurrency: config.jobs.concurrency,
      claimTtlMs: config.jobs.claimTtlMs,
    },
    "jobs: runtime started",
  );
}

export function stopJobs(): void {
  const h = handles();
  if (h.timer) clearTimeout(h.timer);
  h.timer = undefined;
  h.generation += 1;
}
