import { afterEach, expect, test } from "bun:test";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import {
  cancelJob,
  claimBatch,
  JOB_BACKOFF_BASE_MS,
  type JobHandler,
  REAPED_ERROR,
  reapStaleJobs,
  registerJobHandler,
  runJob,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { signal, waitForLockWaiter } from "./helpers/concurrency";
import {
  at,
  cleanJobsBetweenTests,
  countingHandler,
  jobRow,
  plusMs,
  seedJob,
} from "./helpers/jobs";

const KIND = "test.lifecycle";
const NOW = at("2026-09-23T12:00:00.000Z");
const HOUR = 3_600_000;

// NOTE: the handler registry is process-global, so every test that installs one puts back whatever
// was there before it, even when it fails half-way.
const restores: Array<() => void> = [];
function handle(kind: string, handler: JobHandler) {
  restores.push(registerJobHandler(kind, handler));
}

describeIntegration("jobs: lifecycle", () => {
  cleanJobsBetweenTests();
  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
  });

  test("upserting the same (kind, dedupeKey) twice keeps one row with the second runAt, and a cancelled PENDING job never runs", async () => {
    const counter = countingHandler();
    handle(KIND, counter.handler);

    const first = await upsertJob({
      kind: KIND,
      dedupeKey: "reminder:1",
      payload: { n: 1 },
      runAt: plusMs(NOW, 60_000),
    });
    const second = await upsertJob({
      kind: KIND,
      dedupeKey: "reminder:1",
      payload: { n: 2 },
      runAt: plusMs(NOW, 120_000),
    });
    expect(second.id).toBe(first.id);
    expect(await prisma.job.count({ where: { kind: KIND } })).toBe(1);
    const row = await jobRow(KIND, "reminder:1");
    expect(row?.runAt.toISOString()).toBe(plusMs(NOW, 120_000).toISOString());
    expect(row?.payload).toEqual({ n: 2 });
    expect(row?.status).toBe("PENDING");

    expect(await cancelJob(KIND, "reminder:1")).toBe("deleted");
    expect(await jobRow(KIND, "reminder:1")).toBeNull();
    const summary = await runTickOnce({ now: plusMs(NOW, 24 * HOUR) });
    expect(summary.ran).toBe(0);
    expect(counter.total()).toBe(0);

    // NOTE: cancelling what does not exist, or what already finished, changes nothing.
    expect(await cancelJob(KIND, "reminder:1")).toBeNull();
    await seedJob({
      kind: KIND,
      dedupeKey: "finished",
      runAt: NOW,
      status: "DONE",
      attempts: 1,
    });
    expect(await cancelJob(KIND, "finished")).toBeNull();
    expect((await jobRow(KIND, "finished"))?.status).toBe("DONE");
    expect((await jobRow(KIND, "finished"))?.lastError).toBeNull();
  });

  test("upsert revives a finished job with a fresh budget, and leaves a PENDING job's attempts alone", async () => {
    for (const status of ["DONE", "FAILED", "DEAD"] as const) {
      await seedJob({
        kind: KIND,
        dedupeKey: status,
        runAt: NOW,
        status,
        attempts: 3,
        lastError: "old",
      });
      const revived = await upsertJob({
        kind: KIND,
        dedupeKey: status,
        payload: { again: true },
        runAt: plusMs(NOW, HOUR),
      });
      expect(`${status} -> ${revived.status}`).toBe(`${status} -> PENDING`);
      expect(`${status}: ${revived.attempts}`).toBe(`${status}: 0`);
      expect(`${status}: ${revived.lastError}`).toBe(`${status}: null`);
      expect(revived.runAt.toISOString()).toBe(plusMs(NOW, HOUR).toISOString());
      expect(revived.payload).toEqual({ again: true });
    }

    await seedJob({
      kind: KIND,
      dedupeKey: "backing-off",
      runAt: plusMs(NOW, 60_000),
      attempts: 2,
      lastError: "boom",
    });
    const moved = await upsertJob({
      kind: KIND,
      dedupeKey: "backing-off",
      payload: {},
      runAt: plusMs(NOW, HOUR),
    });
    expect(moved.status).toBe("PENDING");
    expect(moved.attempts).toBe(2);
    expect(moved.lastError).toBe("boom");
    expect(moved.runAt.toISOString()).toBe(plusMs(NOW, HOUR).toISOString());
  });

  test("upsert and cancel join the caller's transaction and roll back with it", async () => {
    const failed = await prisma
      .$transaction(async (tx) => {
        await upsertJob(tx, {
          kind: KIND,
          dedupeKey: "in-tx",
          payload: {},
          runAt: NOW,
        });
        throw new Error("the mutation that scheduled it failed");
      })
      .catch((error: Error) => error.message);
    expect(failed).toBe("the mutation that scheduled it failed");
    expect(await jobRow(KIND, "in-tx")).toBeNull();

    await prisma.$transaction(async (tx) => {
      await upsertJob(tx, {
        kind: KIND,
        dedupeKey: "in-tx",
        payload: {},
        runAt: NOW,
      });
    });
    expect((await jobRow(KIND, "in-tx"))?.status).toBe("PENDING");

    await prisma
      .$transaction(async (tx) => {
        expect(await cancelJob(tx, KIND, "in-tx")).toBe("deleted");
        throw new Error("rolled back");
      })
      .catch(() => undefined);
    expect((await jobRow(KIND, "in-tx"))?.status).toBe("PENDING");
  });

  test("a CLAIMED job older than the TTL goes back to PENDING on the next reaper pass without spending an attempt", async () => {
    const ttl = config.jobs.claimTtlMs;
    expect(ttl).toBe(300_000);
    await seedJob({
      kind: KIND,
      dedupeKey: "stale",
      runAt: plusMs(NOW, -ttl - 10_000),
      status: "CLAIMED",
      attempts: 1,
      claimSeq: 1,
      claimedAt: plusMs(NOW, -ttl - 1),
    });
    // NOTE: exactly at the TTL is not stale yet, and a younger claim is someone's live run.
    await seedJob({
      kind: KIND,
      dedupeKey: "at-ttl",
      runAt: plusMs(NOW, -ttl - 10_000),
      status: "CLAIMED",
      attempts: 1,
      claimSeq: 1,
      claimedAt: plusMs(NOW, -ttl),
    });
    await seedJob({
      kind: KIND,
      dedupeKey: "live",
      runAt: plusMs(NOW, -60_000),
      status: "CLAIMED",
      attempts: 1,
      claimSeq: 1,
      claimedAt: plusMs(NOW, -1_000),
    });

    const reaped = await reapStaleJobs({ now: NOW });
    expect(reaped.map((r) => r.dedupeKey)).toEqual(["stale"]);
    const stale = await jobRow(KIND, "stale");
    expect(stale?.status).toBe("PENDING");
    expect(stale?.attempts).toBe(1);
    expect(stale?.claimedAt).toBeNull();
    expect(stale?.claimSeq).toBe(1);
    expect((await jobRow(KIND, "at-ttl"))?.status).toBe("CLAIMED");
    expect((await jobRow(KIND, "live"))?.status).toBe("CLAIMED");
  });

  test("the next round of the runtime reaps the orphaned claim and executes it; only the claim counts the attempt", async () => {
    const counter = countingHandler();
    handle(KIND, counter.handler);
    await seedJob({
      kind: KIND,
      dedupeKey: "orphan",
      runAt: plusMs(NOW, -HOUR),
      status: "CLAIMED",
      attempts: 1,
      claimSeq: 1,
      claimedAt: plusMs(NOW, -config.jobs.claimTtlMs - 1),
    });

    const summary = await runTickOnce({ now: NOW });
    expect(summary.reaped).toBe(1);
    expect(summary.ran).toBe(1);
    expect(counter.total()).toBe(1);
    const row = await jobRow(KIND, "orphan");
    expect(row?.status).toBe("DONE");
    expect(row?.attempts).toBe(2);
    expect(row?.claimSeq).toBe(2);
  });

  test("a claim that expires with its budget spent goes to DEAD instead of looping", async () => {
    await seedJob({
      kind: KIND,
      dedupeKey: "poison",
      runAt: plusMs(NOW, -HOUR),
      status: "CLAIMED",
      attempts: 5,
      maxAttempts: 5,
      claimSeq: 5,
      claimedAt: plusMs(NOW, -config.jobs.claimTtlMs - 1),
    });
    const reaped = await reapStaleJobs({ now: NOW });
    expect(reaped.map((r) => r.status)).toEqual(["DEAD"]);
    const row = await jobRow(KIND, "poison");
    expect(row?.status).toBe("DEAD");
    expect(row?.attempts).toBe(5);
    expect(row?.lastError).toBe(REAPED_ERROR);
  });

  test("a handler that throws five times leaves the job DEAD with attempts = 5, backing off further after every failure", async () => {
    let calls = 0;
    handle(KIND, () => {
      calls += 1;
      throw new Error(`boom ${calls}`);
    });
    await upsertJob({
      kind: KIND,
      dedupeKey: "flaky",
      payload: {},
      runAt: NOW,
    });

    let clock = NOW;
    const gaps: number[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      const summary = await runTickOnce({ now: clock });
      expect(`attempt ${attempt}: ran ${summary.ran}`).toBe(
        `attempt ${attempt}: ran 1`,
      );
      const row = await jobRow(KIND, "flaky");
      expect(row?.attempts).toBe(attempt);
      expect(row?.lastError).toBe(`boom ${attempt}`);
      if (attempt < 5) {
        expect(row?.status).toBe("PENDING");
        const retryAt = row?.runAt as Date;
        const gap = retryAt.getTime() - clock.getTime();
        // NOTE: base 30 s x 2^attempts, +-20 % of jitter.
        const nominal = JOB_BACKOFF_BASE_MS * 2 ** attempt;
        expect(gap).toBeGreaterThanOrEqual(nominal * 0.8);
        expect(gap).toBeLessThanOrEqual(nominal * 1.2);
        gaps.push(gap);
        // NOTE: a moment before the backoff runs out, the job is not claimable.
        expect((await runTickOnce({ now: plusMs(retryAt, -1) })).ran).toBe(0);
        clock = retryAt;
      } else {
        expect(row?.status).toBe("DEAD");
      }
    }
    expect(calls).toBe(5);
    expect(gaps).toHaveLength(4);
    for (let i = 1; i < gaps.length; i++) {
      expect(gaps[i] as number).toBeGreaterThan(gaps[i - 1] as number);
    }
    // NOTE: DEAD is final: no later round runs it again.
    expect(
      (await runTickOnce({ now: plusMs(clock, 365 * 24 * HOUR) })).ran,
    ).toBe(0);
  });

  test("a job of a kind this process has no handler for is not claimed: it stays PENDING with attempts = 0, and runs once its handler is registered", async () => {
    const counter = countingHandler();
    handle("test.known", counter.handler);
    await upsertJob({
      kind: "test.known",
      dedupeKey: "a",
      payload: {},
      runAt: NOW,
    });
    await upsertJob({
      kind: "test.unregistered",
      dedupeKey: "b",
      payload: {},
      runAt: NOW,
    });

    const summary = await runTickOnce({ now: NOW });
    expect(summary.claimed).toBe(1);
    expect(summary.dead).toBe(0);
    expect(counter.total()).toBe(1);
    const left = await jobRow("test.unregistered", "b");
    expect(left?.status).toBe("PENDING");
    expect(left?.attempts).toBe(0);
    expect(left?.claimSeq).toBe(0);
    expect(left?.lastError).toBeNull();
    // NOTE: however many rounds pass, a replica that cannot run it never touches it.
    for (let i = 1; i <= 3; i++) {
      expect((await runTickOnce({ now: plusMs(NOW, i * HOUR) })).claimed).toBe(
        0,
      );
    }
    expect((await jobRow("test.unregistered", "b"))?.attempts).toBe(0);

    const late = countingHandler();
    handle("test.unregistered", late.handler);
    const after = await runTickOnce({ now: plusMs(NOW, 4 * HOUR) });
    expect(after.done).toBe(1);
    expect(late.total()).toBe(1);
    const ran = await jobRow("test.unregistered", "b");
    expect(ran?.status).toBe("DONE");
    expect(ran?.attempts).toBe(1);
  });

  // NOTE: a graceful shutdown stops the job loop when its drain starts; a round already running must
  // stop claiming there too, or what it claims next is cut by the exit and waits out its claim TTL.
  test("a round stops claiming once it may no longer claim, and runs what it already claimed", async () => {
    for (const key of ["a", "b", "c"])
      await upsertJob({ kind: KIND, dedupeKey: key, payload: {}, runAt: NOW });
    handle(KIND, () => ({ result: "done" }));
    let claims = 0;
    const summary = await runTickOnce({
      now: NOW,
      batch: 3,
      concurrency: 1,
      mayClaim: () => claims++ < 1,
    });
    expect(summary.claimed).toBe(1);
    expect(summary.done).toBe(1);
    const statuses = await Promise.all(
      ["a", "b", "c"].map(async (key) => (await jobRow(KIND, key))?.status),
    );
    expect(statuses.sort()).toEqual(["DONE", "PENDING", "PENDING"]);
  });

  test("an empty list of kinds claims nothing, rather than becoming no filter at all", async () => {
    await upsertJob({ kind: KIND, dedupeKey: "due", payload: {}, runAt: NOW });
    handle(KIND, () => ({ result: "done" }));
    expect(await claimBatch(10, { now: NOW, kinds: [] })).toEqual([]);
    expect((await jobRow(KIND, "due"))?.status).toBe("PENDING");
    // NOTE: the explicit list narrows the claim like the registry does.
    expect(await claimBatch(10, { now: NOW, kinds: ["test.other"] })).toEqual(
      [],
    );
    expect(
      (await claimBatch(10, { now: NOW, kinds: [KIND] })).map(
        (j) => j.dedupeKey,
      ),
    ).toEqual(["due"]);
  });

  test("a handler unregistered between the claim and the run still sends the job to DEAD with lastError = 'no handler'", async () => {
    await upsertJob({
      kind: "test.vanishing",
      dedupeKey: "x",
      payload: {},
      runAt: NOW,
    });
    const restore = registerJobHandler("test.vanishing", () => ({
      result: "done",
    }));
    const [claimed] = await claimBatch(1, { now: NOW });
    restore();
    expect(claimed?.kind).toBe("test.vanishing");
    expect(await runJob(claimed as never, { now: NOW })).toBe("dead");
    const row = await jobRow("test.vanishing", "x");
    expect(row?.status).toBe("DEAD");
    expect(row?.lastError).toBe("no handler");
    expect(row?.attempts).toBe(1);
  });

  test("reschedule puts the job back at the handler's time and clears the failure budget", async () => {
    const later = plusMs(NOW, 6 * HOUR);
    handle(KIND, () => ({ result: "reschedule", runAt: later }));
    await seedJob({
      kind: KIND,
      dedupeKey: "periodic",
      runAt: NOW,
      attempts: 2,
      lastError: "earlier failure",
    });
    const summary = await runTickOnce({ now: NOW });
    expect(summary.rescheduled).toBe(1);
    const row = await jobRow(KIND, "periodic");
    expect(row?.status).toBe("PENDING");
    expect(row?.runAt.toISOString()).toBe(later.toISOString());
    expect(row?.attempts).toBe(0);
    expect(row?.lastError).toBeNull();
    expect(row?.claimedAt).toBeNull();
  });

  test("an error message Postgres cannot store does not leave the job stuck in CLAIMED", async () => {
    handle(KIND, () => {
      throw new Error(
        "bad\u0000byte \ud800 and a very long tail".padEnd(5000, "x"),
      );
    });
    await upsertJob({ kind: KIND, dedupeKey: "nul", payload: {}, runAt: NOW });
    await runTickOnce({ now: NOW });
    const row = await jobRow(KIND, "nul");
    expect(row?.status).toBe("PENDING");
    expect(row?.lastError?.startsWith("badbyte")).toBe(true);
    expect(row?.lastError?.includes("\u0000")).toBe(false);
    expect((row?.lastError?.length ?? 0) <= 1000).toBe(true);
  });

  test("the result of an older claim does not overwrite what a newer claim of the same job recorded", async () => {
    const ttl = config.jobs.claimTtlMs;
    // NOTE: two executions of one job, told apart by the claim they hold: the first claim is
    // abandoned (its process hung past the TTL), the reaper hands the job back, and a second claim
    // takes it. The hung run then wakes up and reports.
    handle(KIND, (job) =>
      job.claimSeq === 1
        ? { result: "fail", error: "stale run" }
        : { result: "done" },
    );
    await upsertJob({ kind: KIND, dedupeKey: "cas", payload: {}, runAt: NOW });
    const [first] = await claimBatch(1, { now: NOW });
    const afterTtl = plusMs(NOW, ttl + 1);
    await reapStaleJobs({ now: afterTtl });
    const [second] = await claimBatch(1, { now: afterTtl });
    expect(first?.claimSeq).toBe(1);
    expect(second?.claimSeq).toBe(2);

    expect(await runJob(first as never, { now: afterTtl })).toBe("superseded");
    let row = await jobRow(KIND, "cas");
    expect(row?.status).toBe("CLAIMED");
    expect(row?.claimSeq).toBe(2);
    expect(row?.attempts).toBe(2);

    expect(await runJob(second as never, { now: afterTtl })).toBe("done");
    row = await jobRow(KIND, "cas");
    expect(row?.status).toBe("DONE");

    // NOTE: and in the other order: the old claim reports AFTER the new one finished.
    expect(await runJob(first as never, { now: afterTtl })).toBe("superseded");
    row = await jobRow(KIND, "cas");
    expect(row?.status).toBe("DONE");
    expect(row?.lastError).toBeNull();
    expect(row?.attempts).toBe(2);
  });

  for (const [label, outcome] of [
    ["throws", "throw"],
    ["reports a failure", "fail"],
    ["reschedules", "reschedule"],
    ["finishes", "done"],
  ] as const) {
    test(`cancelling a CLAIMED job fences the handler already running: a late run that ${label} writes nothing`, async () => {
      const started = signal();
      const release = signal();
      handle(KIND, async () => {
        started.resolve();
        await release.promise;
        if (outcome === "throw") throw new Error("late failure");
        if (outcome === "fail") return { result: "fail", error: "late" };
        if (outcome === "reschedule") {
          return { result: "reschedule", runAt: plusMs(NOW, HOUR) };
        }
        return { result: "done" };
      });
      await upsertJob({
        kind: KIND,
        dedupeKey: "cancel-me",
        payload: {},
        runAt: NOW,
      });

      const tick = runTickOnce({ now: NOW });
      await started.promise;
      expect(await cancelJob(KIND, "cancel-me")).toBe("cancelled");
      const cancelled = await jobRow(KIND, "cancel-me");
      expect(cancelled?.status).toBe("DONE");
      expect(cancelled?.lastError).toBe("cancelled");

      release.resolve();
      const summary = await tick;
      expect(summary.superseded).toBe(1);
      const row = await jobRow(KIND, "cancel-me");
      expect(row?.status).toBe("DONE");
      expect(row?.lastError).toBe("cancelled");
      expect(row?.attempts).toBe(1);
      expect(row?.runAt.toISOString()).toBe(NOW.toISOString());
      expect((await runTickOnce({ now: plusMs(NOW, 48 * HOUR) })).ran).toBe(0);
    });
  }

  test("cancel waits for the row lock and acts on what committed, not on a stale read", async () => {
    await seedJob({
      kind: KIND,
      dedupeKey: "racing",
      runAt: NOW,
      status: "CLAIMED",
      attempts: 1,
      claimSeq: 1,
      claimedAt: NOW,
    });
    // NOTE: the holder stands in for a failing handler whose write lands first: it locks the row,
    // puts it back to PENDING for a retry and commits only after the cancel is already waiting. A
    // cancel that read the status without the lock would act on CLAIMED and mark a job DONE that is
    // in fact queued to run again.
    const locked = signal();
    const release = signal();
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM jobs WHERE dedupe_key = 'racing' FOR UPDATE`;
      locked.resolve();
      await release.promise;
      await tx.$executeRaw`UPDATE jobs SET status = 'PENDING', claimed_at = NULL WHERE dedupe_key = 'racing'`;
    });
    await locked.promise;
    const cancel = cancelJob(KIND, "racing");
    cancel.catch(() => undefined);
    await waitForLockWaiter();
    release.resolve();
    await holder;
    expect(await cancel).toBe("deleted");
    expect(await jobRow(KIND, "racing")).toBeNull();
  });

  test("upserting a job while its handler runs keeps it CLAIMED, and it returns to PENDING with the new values when the run ends", async () => {
    const started = signal();
    const release = signal();
    const seen: unknown[] = [];
    handle(KIND, async (job) => {
      seen.push(job.payload);
      if (seen.length === 1) {
        started.resolve();
        await release.promise;
      }
      return { result: "done" };
    });
    await upsertJob({
      kind: KIND,
      dedupeKey: "moving",
      payload: { v: 1 },
      runAt: NOW,
    });

    const tick = runTickOnce({ now: NOW });
    await started.promise;
    const later = plusMs(NOW, HOUR);
    const rearmed = await upsertJob({
      kind: KIND,
      dedupeKey: "moving",
      payload: { v: 2 },
      runAt: later,
    });
    // NOTE: still owned by the run in flight, so nobody else can claim it and run it beside it.
    expect(rearmed.status).toBe("CLAIMED");
    expect(rearmed.runAt.toISOString()).toBe(later.toISOString());
    expect(rearmed.payload).toEqual({ v: 2 });
    expect(await claimBatch(10, { now: plusMs(later, 1) })).toEqual([]);

    release.resolve();
    const summary = await tick;
    expect(summary.rearmed).toBe(1);
    const row = await jobRow(KIND, "moving");
    expect(row?.status).toBe("PENDING");
    expect(row?.runAt.toISOString()).toBe(later.toISOString());
    expect(row?.payload).toEqual({ v: 2 });
    expect(row?.attempts).toBe(0);

    expect((await runTickOnce({ now: plusMs(later, -1) })).ran).toBe(0);
    expect((await runTickOnce({ now: later })).done).toBe(1);
    expect(seen).toEqual([{ v: 1 }, { v: 2 }]);
    expect((await jobRow(KIND, "moving"))?.status).toBe("DONE");
  });

  for (const [label, attempts, finish] of [
    ["fails on its last attempt", 4, "throw"],
    ["fails with budget left, so it would back off", 1, "throw"],
    ["reschedules itself", 1, "reschedule"],
  ] as const) {
    test(`a re-arm that lands while the handler ${label} still wins: its runAt, a fresh budget, no error`, async () => {
      const started = signal();
      const release = signal();
      handle(KIND, async () => {
        started.resolve();
        await release.promise;
        if (finish === "reschedule") {
          return { result: "reschedule", runAt: plusMs(NOW, 6 * HOUR) };
        }
        throw new Error("old arm failed");
      });
      await seedJob({
        kind: KIND,
        dedupeKey: "rearm-race",
        runAt: NOW,
        attempts,
      });
      const tick = runTickOnce({ now: NOW });
      await started.promise;
      await upsertJob({
        kind: KIND,
        dedupeKey: "rearm-race",
        payload: { fresh: true },
        runAt: plusMs(NOW, HOUR),
      });
      release.resolve();
      expect((await tick).rearmed).toBe(1);
      const row = await jobRow(KIND, "rearm-race");
      expect(row?.status).toBe("PENDING");
      expect(row?.attempts).toBe(0);
      expect(row?.runAt.toISOString()).toBe(plusMs(NOW, HOUR).toISOString());
      expect(row?.payload).toEqual({ fresh: true });
      expect(row?.lastError).toBeNull();
    });
  }

  test("a round claims at most its batch and runs at most `concurrency` handlers at once", async () => {
    let running = 0;
    let peak = 0;
    let started = 0;
    const twoStarted = signal();
    const release = signal();
    handle(KIND, async () => {
      running += 1;
      started += 1;
      peak = Math.max(peak, running);
      if (started === 2) twoStarted.resolve();
      await release.promise;
      running -= 1;
      return { result: "done" };
    });
    for (let i = 0; i < 7; i++) {
      await seedJob({ kind: KIND, dedupeKey: `p${i}`, runAt: NOW });
    }
    const tick = runTickOnce({ now: NOW, batch: 5, concurrency: 2 });
    await twoStarted.promise;
    release.resolve();
    const summary = await tick;
    expect(summary.claimed).toBe(5);
    expect(summary.ran).toBe(5);
    expect(peak).toBe(2);
    expect(await prisma.job.count({ where: { status: "PENDING" } })).toBe(2);
  });

  test("claims trickle in as lanes free up: a job is not claimed, its TTL clock not started, before a lane is free to run it", async () => {
    for (let i = 0; i < 6; i++) {
      await seedJob({
        kind: KIND,
        dedupeKey: `slot${i}`,
        runAt: plusMs(NOW, -(6 - i)),
      });
    }
    const twoStarted = signal();
    const release = signal();
    let started = 0;
    handle(KIND, async () => {
      started += 1;
      if (started === 2) twoStarted.resolve();
      await release.promise;
      return { result: "done" };
    });

    const tick = runTickOnce({ now: NOW, batch: 6, concurrency: 2 });
    await twoStarted.promise;
    // NOTE: the bug this guards against: claiming the whole batch up front would mark all six
    // CLAIMED (and start all six claim TTLs) before a third handler beyond the concurrency limit
    // ever got to run.
    expect(
      await prisma.job.count({ where: { kind: KIND, status: "CLAIMED" } }),
    ).toBe(2);
    expect(
      await prisma.job.count({ where: { kind: KIND, status: "PENDING" } }),
    ).toBe(4);

    release.resolve();
    const summary = await tick;
    expect(summary.claimed).toBe(6);
    expect(summary.ran).toBe(6);
    expect(summary.done).toBe(6);
    expect(
      await prisma.job.count({ where: { kind: KIND, status: "PENDING" } }),
    ).toBe(0);
  });

  test("a handler that never settles does not block the round: it is abandoned past its claim TTL, and a later round reaps and reruns the job", async () => {
    const release = signal();
    let calls = 0;
    handle(KIND, async () => {
      calls += 1;
      // NOTE: stands in for a handler that never settles: the first call hangs forever (`release`
      // is never resolved in this test), the second (after the reaper hands the job back) finishes
      // at once.
      if (calls === 1) await release.promise;
      return { result: "done" };
    });
    await upsertJob({ kind: KIND, dedupeKey: "hung", payload: {}, runAt: NOW });

    const summary = await runTickOnce({ now: NOW, ttlMs: 30 });
    expect(summary.claimed).toBe(1);
    expect(summary.ran).toBe(0);
    expect(summary.abandoned).toBe(1);
    const stuck = await jobRow(KIND, "hung");
    expect(stuck?.status).toBe("CLAIMED");
    expect(stuck?.attempts).toBe(1);

    // NOTE: the same TTL that gave up waiting locally is what the reaper uses: a later round, once
    // it has elapsed, hands the job back and runs it again. The queue does not stay stuck behind
    // the one handler call that never returned.
    const next = await runTickOnce({ now: plusMs(NOW, 31), ttlMs: 30 });
    expect(next.reaped).toBe(1);
    expect(next.claimed).toBe(1);
    expect(next.done).toBe(1);
    const row = await jobRow(KIND, "hung");
    expect(row?.status).toBe("DONE");
    expect(row?.attempts).toBe(2);
    expect(calls).toBe(2);
  });
});
