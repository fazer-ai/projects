import { afterEach, expect, spyOn, test } from "bun:test";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import {
  claimBatch,
  type JobHandler,
  REAPED_ERROR,
  reapStaleJobs,
  registerJobHandler,
  runJob,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import { pendingBackground } from "@/api/lib/background";
import { setDraining, shutdown } from "@/api/lib/shutdown";
import { systemPool } from "@/api/lib/system-prisma";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { signal } from "./helpers/concurrency";
import {
  at,
  cleanJobsBetweenTests,
  jobRow,
  plusMs,
  seedJob,
} from "./helpers/jobs";

// NOTE: fazer-ai/projects#900. The database goes away under the write that closes a run. The outage is
// made at the queue's own pool, and only for that statement, so each test decides which try fails and
// whether its write landed first.
const KIND = "test.outage";
const NOW = at("2026-09-23T12:00:00.000Z");
const LATER = plusMs(NOW, 300_000);

const away = () =>
  Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

type Try = "answer" | "away" | "lost" | "deadlock" | "refused";
const restores: Array<() => void> = [];

function closingWrites(next: (attempt: number) => Try | Promise<Try>) {
  const real = systemPool.query.bind(systemPool) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  const seen = { tries: 0 };
  const spy = spyOn(systemPool, "query").mockImplementation((async (
    ...args: unknown[]
  ) => {
    const text = (args[0] as { text?: string })?.text ?? "";
    if (!text.includes("WITH owned AS")) return real(...args);
    seen.tries += 1;
    const how = await next(seen.tries);
    if (how === "answer") return real(...args);
    if (how === "refused" || how === "deadlock")
      throw Object.assign(new Error(how), {
        code: how === "refused" ? "42501" : "40P01",
        severity: "ERROR",
        // NOTE: the fields the adapter tells a server's error from any other by.
        detail: undefined,
        column: undefined,
        hint: undefined,
      });
    if (how === "lost") await real(...args);
    throw away();
  }) as never);
  restores.push(() => spy.mockRestore());
  return seen;
}

function handle(handler: JobHandler) {
  restores.push(registerJobHandler(KIND, handler));
}

const again: JobHandler = () => ({ result: "reschedule", runAt: LATER });

async function claimed(attempts = 4) {
  await seedJob({ kind: KIND, dedupeKey: "k", runAt: NOW, attempts });
  const [job] = await claimBatch(1, { now: NOW });
  if (!job) throw new Error("nothing claimed");
  return job;
}

describeIntegration("jobs: the database away at the closing write", () => {
  cleanJobsBetweenTests();
  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
    setDraining(false);
  });

  test("the outcome is written once the database is back, and the attempt is not spent", async () => {
    handle(again);
    const seen = closingWrites((n) =>
      n < 3 ? "away" : n === 3 ? "deadlock" : "answer",
    );
    const job = await claimed();
    expect(await runJob(job, { now: NOW })).toBe("rescheduled");
    expect(seen.tries).toBe(4);
    expect(await jobRow(KIND, "k")).toMatchObject({
      status: "PENDING",
      attempts: 0,
      runAt: LATER,
      claimedAt: null,
      lastError: null,
    });
  });

  test("a write that landed and lost its answer is reported as what it was, and applied once", async () => {
    const outcomes: Array<[JobHandler, string, object]> = [
      [again, "rescheduled", { status: "PENDING", runAt: LATER, attempts: 0 }],
      [() => ({ result: "done" }), "done", { status: "DONE" }],
      [
        () => ({ result: "fail", error: "boom" }),
        "dead",
        { status: "DEAD", lastError: "boom", attempts: 5 },
      ],
    ];
    for (const [handler, outcome, row] of outcomes) {
      await prisma.job.deleteMany({ where: { kind: KIND } });
      handle(handler);
      const seen = closingWrites((n) => (n === 1 ? "lost" : "answer"));
      const job = await claimed();
      expect(await runJob(job, { now: NOW })).toBe(outcome as never);
      expect(seen.tries).toBe(2);
      expect(await jobRow(KIND, "k")).toMatchObject({
        ...row,
        claimSeq: job.claimSeq,
      });
      for (const restore of restores.splice(0).reverse()) restore();
    }
  });

  test("a lost answer over a job re-armed during the run is the re-arm, with its own time", async () => {
    const rearmedFor = plusMs(NOW, 60_000);
    for (const result of [
      { result: "reschedule", runAt: LATER },
      { result: "done" },
    ] as const) {
      await prisma.job.deleteMany({ where: { kind: KIND } });
      handle(async () => {
        await upsertJob({ kind: KIND, dedupeKey: "k", runAt: rearmedFor });
        return result;
      });
      closingWrites((n) => (n === 1 ? "lost" : "answer"));
      expect(await runJob(await claimed(), { now: NOW })).toBe("rearmed");
      expect(await jobRow(KIND, "k")).toMatchObject({
        status: "PENDING",
        runAt: rearmedFor,
        attempts: 0,
      });
      for (const restore of restores.splice(0).reverse()) restore();
    }
  });

  test("an outcome that arrives after another run took the job writes nothing", async () => {
    handle(again);
    // NOTE: both ways it happens: another replica reaped the claim during the outage, or this run's
    // write landed, its answer was lost and the job it put back was claimed at once.
    for (const first of ["away", "lost"] as const) {
      await prisma.job.deleteMany({ where: { kind: KIND } });
      closingWrites(async (n) => {
        if (n === 1) return first;
        await prisma.job.updateMany({
          where: { kind: KIND },
          data: {
            status: "CLAIMED",
            claimSeq: { increment: 1 },
            claimedAt: LATER,
            attempts: 2,
            updatedAt: NOW,
          },
        });
        return "answer";
      });
      const job = await claimed();
      expect(await runJob(job, { now: NOW })).toBe("superseded");
      expect(await jobRow(KIND, "k")).toMatchObject({
        status: "CLAIMED",
        claimSeq: job.claimSeq + 1,
        claimedAt: LATER,
        attempts: 2,
      });
      for (const restore of restores.splice(0).reverse()) restore();
      handle(again);
    }
  });

  test("an outcome is never taken for landed when somebody else wrote the row", async () => {
    // NOTE: each differs from what this run would have left in one thing only: the error of a cancel,
    // the token of a newer run that ended the same way, the instant of a later write.
    const others: Array<[JobHandler, object]> = [
      [
        () => ({ result: "done" }),
        { status: "DONE", lastError: "cancelled", updatedAt: NOW },
      ],
      [again, { runAt: LATER, claimSeq: { increment: 1 }, updatedAt: NOW }],
      [again, { runAt: LATER, updatedAt: LATER }],
    ];
    for (const [handler, data] of others) {
      await prisma.job.deleteMany({ where: { kind: KIND } });
      handle(handler);
      closingWrites(async (n) => {
        if (n === 1) return "away";
        await prisma.job.updateMany({
          where: { kind: KIND },
          data: { status: "PENDING", claimedAt: null, attempts: 0, ...data },
        });
        return "answer";
      });
      expect(await runJob(await claimed(), { now: NOW })).toBe("superseded");
      for (const restore of restores.splice(0).reverse()) restore();
    }
  });

  test("a write the database refuses for good is not tried again", async () => {
    handle(again);
    const seen = closingWrites(() => "refused");
    await expect(runJob(await claimed(), { now: NOW })).rejects.toThrow();
    expect(seen.tries).toBe(1);
    expect(pendingBackground()).toBe(0);
  });

  test("six outages in a row, each longer than the claim, never kill the job, and the round does not wait for them", async () => {
    let runs = 0;
    handle((_job, { now }) => {
      runs += 1;
      return runs > 6
        ? { result: "done" }
        : { result: "reschedule", runAt: now };
    });
    let up = true;
    closingWrites(() => (up ? "answer" : "away"));
    await seedJob({ kind: KIND, dedupeKey: "k", runAt: NOW });
    for (let i = 0; i < 6; i++) {
      const now = plusMs(NOW, i * 600_000);
      up = false;
      const round = await runTickOnce({ now, ttlMs: 250 });
      expect(round).toMatchObject({ reaped: 0, claimed: 1, abandoned: 1 });
      // NOTE: the database is back, and the reaper gets there first, with the claim long expired.
      const reaped = await reapStaleJobs({
        now: plusMs(now, 300_000),
        ttlMs: 60_000,
      });
      expect(reaped).toEqual([]);
      expect((await jobRow(KIND, "k"))?.status).toBe("CLAIMED");
      up = true;
      while (pendingBackground() > 0) await Bun.sleep(10);
      expect(await jobRow(KIND, "k")).toMatchObject({
        status: "PENDING",
        attempts: 0,
      });
    }
    const last = await runTickOnce({ now: plusMs(NOW, 6 * 600_000) });
    expect(last.done).toBe(1);
  });

  test("an outcome still being tried is vouched for however long ago the first try was", async () => {
    handle(again);
    let up = false;
    const seen = closingWrites(() => (up ? "answer" : "away"));
    const running = runJob(await claimed(), { now: NOW });
    // NOTE: the tries come at about 0, 100, 300 and 700 ms, so the first is older than this TTL.
    while (seen.tries < 4) await Bun.sleep(5);
    await Bun.sleep(20);
    const late = plusMs(NOW, 600_000);
    expect(await reapStaleJobs({ now: late, ttlMs: 500 })).toEqual([]);
    up = true;
    expect(await running).toBe("rescheduled");
  });

  test("the reaper still takes a claim nobody here vouches for: a run that died, an older token, a try that hangs", async () => {
    await seedJob({
      kind: KIND,
      dedupeKey: "died",
      runAt: NOW,
      status: "CLAIMED",
      claimedAt: NOW,
      attempts: 1,
      claimSeq: 1,
    });
    handle(again);
    const hung = signal();
    const release = signal();
    closingWrites(async (n) => {
      if (n === 1) return "away";
      hung.resolve();
      await release.promise;
      return "answer";
    });
    const job = await claimed(0);
    const running = runJob(job, { now: NOW });
    await hung.promise;
    const late = plusMs(NOW, 600_000);
    const names = (jobs: Array<{ dedupeKey: string }>) =>
      jobs.map((j) => j.dedupeKey);
    expect(names(await reapStaleJobs({ now: late, ttlMs: 60_000 }))).toEqual([
      "died",
    ]);
    // NOTE: the same row under a newer claim is another run's, and the held outcome says nothing of it.
    await prisma.job.updateMany({
      where: { dedupeKey: "k" },
      data: { claimSeq: job.claimSeq + 1 },
    });
    expect(names(await reapStaleJobs({ now: late, ttlMs: 60_000 }))).toEqual([
      "k",
    ]);
    await prisma.job.updateMany({
      where: { dedupeKey: "k" },
      data: { status: "CLAIMED", claimedAt: NOW, claimSeq: job.claimSeq },
    });
    await Bun.sleep(60);
    expect(names(await reapStaleJobs({ now: late, ttlMs: 50 }))).toEqual(["k"]);
    expect((await jobRow(KIND, "k"))?.lastError).toBe(REAPED_ERROR);
    release.resolve();
    expect(await running).toBe("superseded");
  });

  test("a shutdown waits for the write, and not past its own timeout", async () => {
    handle(again);
    let up = false;
    closingWrites(() => (up ? "answer" : "away"));
    const stop = async (timeoutMs: number) => {
      const started = Date.now();
      await shutdown("SIGTERM", {
        drainMs: 0,
        timeoutMs,
        server: () => ({ stop: async () => {}, pendingRequests: 0 }),
        release: async () => {},
        exit: () => {},
      });
      return Date.now() - started;
    };
    const running = runJob(await claimed(), { now: NOW });
    while (pendingBackground() === 0) await Bun.sleep(5);
    const took = await stop(400);
    expect(took).toBeGreaterThanOrEqual(400);
    expect(took).toBeLessThan(5_000);
    const second = stop(30_000);
    up = true;
    expect(await second).toBeLessThan(15_000);
    expect((await jobRow(KIND, "k"))?.status).toBe("PENDING");
    expect(await running).toBe("rescheduled");
  });
});
