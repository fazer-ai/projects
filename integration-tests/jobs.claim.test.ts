import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  type ClaimedJob,
  claimBatch,
  registerJobHandler,
  runJob,
} from "@/api/features/core/jobs/jobs.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { settlesWithoutWaitingOnALock, signal } from "./helpers/concurrency";
import {
  at,
  cleanJobsBetweenTests,
  countingHandler,
  plusMs,
  seedJob,
} from "./helpers/jobs";

const KIND = "test.claim";
const NOW = at("2026-09-23T12:00:00.000Z");

async function seedDue(count: number) {
  for (let i = 0; i < count; i++) {
    await seedJob({
      kind: KIND,
      dedupeKey: `job-${i}`,
      runAt: plusMs(NOW, -(count - i) * 1000),
    });
  }
}

const ids = (jobs: ClaimedJob[]) => jobs.map((j) => j.id.toString());

describeIntegration("jobs: concurrent claim", () => {
  cleanJobsBetweenTests();
  // NOTE: a claim only takes kinds this process has a handler for (fazer-ai/projects#93), so the
  // kind these tests claim is registered for the whole file; a test that counts runs installs its
  // own on top and puts this one back.
  let unregister: () => void = () => undefined;
  beforeAll(() => {
    unregister = registerJobHandler(KIND, () => ({ result: "done" }));
  });
  afterAll(() => unregister());

  test("two claimers asking for 30 of 50 due jobs get disjoint sets that cover all 50, and no job runs twice", async () => {
    await seedDue(50);

    // NOTE: the interleaving the claim exists for, made deterministic. Claimer A claims inside a
    // transaction it keeps open, so its 30 rows stay locked and uncommitted; claimer B asks for 30
    // while they are. `SKIP LOCKED` is what lets B take the other 20 at once. With a plain
    // `FOR UPDATE` B waits on A's rows, which `settlesWithoutWaitingOnALock` reports by name.
    const aClaimed = signal<ClaimedJob[]>();
    const releaseA = signal();
    const txA = prisma.$transaction(
      async (tx) => {
        const jobs = await claimBatch(30, { now: NOW, client: tx });
        aClaimed.resolve(jobs);
        await releaseA.promise;
        return jobs;
      },
      { timeout: 15_000 },
    );
    const a = await aClaimed.promise;
    const b = await settlesWithoutWaitingOnALock(claimBatch(30, { now: NOW }));
    releaseA.resolve();
    await txA;

    expect(a).toHaveLength(30);
    expect(b).toHaveLength(20);
    const union = new Set([...ids(a), ...ids(b)]);
    expect(union.size).toBe(50);
    expect(ids(a).filter((id) => ids(b).includes(id))).toEqual([]);

    const counter = countingHandler();
    const restore = registerJobHandler(KIND, counter.handler);
    try {
      const outcomes = await Promise.all(
        [...a, ...b].map((job) => runJob(job, { now: NOW })),
      );
      expect(new Set(outcomes)).toEqual(new Set(["done"]));
      // NOTE: and nothing is left for a third claimer: every row was claimed once.
      expect(await claimBatch(30, { now: NOW })).toEqual([]);
    } finally {
      restore();
    }

    expect(counter.runs.size).toBe(50);
    expect([...counter.runs.values()].every((n) => n === 1)).toBe(true);
    const rows = await prisma.job.findMany({ where: { kind: KIND } });
    expect(rows.every((r) => r.status === "DONE")).toBe(true);
    expect(rows.every((r) => r.attempts === 1 && r.claimSeq === 1)).toBe(true);
  });

  test("two claimers racing on the pool, each outside a transaction, still split the backlog", async () => {
    await seedDue(50);
    const [a, b] = await Promise.all([
      claimBatch(30, { now: NOW }),
      claimBatch(30, { now: NOW }),
    ]);
    expect(a.length).toBeLessThanOrEqual(30);
    expect(b.length).toBeLessThanOrEqual(30);
    expect(a.length + b.length).toBe(50);
    expect(new Set([...ids(a), ...ids(b)]).size).toBe(50);
  });

  test("a claim never hands back more rows than it asked for", async () => {
    // NOTE: the bug the MATERIALIZED CTE is there for. Written as `WHERE id IN (SELECT ... LIMIT n
    // FOR UPDATE SKIP LOCKED)` the subquery is the inner side of a semi-join and may be re-run per
    // outer row, each run skipping what the previous one locked, so the claim returns every due row.
    // Measured in fazer-ai/agents (issue #627): LIMIT 5 claimed 10.
    await seedDue(50);
    for (const n of [1, 5, 13]) {
      const claimed = await claimBatch(n, { now: NOW });
      expect(`${n}: ${claimed.length}`).toBe(`${n}: ${n}`);
    }
    expect(await prisma.job.count({ where: { status: "CLAIMED" } })).toBe(19);
  });

  test("the limit holds even under the plan that re-runs the subquery once per row", async () => {
    // NOTE: the planner only picks that plan for some tables and statistics, so the test forces it:
    // no hash or merge join, no hash aggregate, no sort, no materialize leaves a nested-loop semi
    // join with the subquery rescanned for every outer row. Measured on PostgreSQL 18 with rows
    // inserted oldest first (the usual order): the semi-join form claims all 50 for a LIMIT of 5,
    // the MATERIALIZED CTE claims 5.
    await seedDue(50);
    const claimed = await prisma.$transaction(async (tx) => {
      for (const setting of [
        "enable_hashjoin",
        "enable_mergejoin",
        "enable_hashagg",
        "enable_sort",
        "enable_material",
      ]) {
        await tx.$executeRawUnsafe(`SET LOCAL ${setting} = off`);
      }
      return claimBatch(5, { now: NOW, client: tx });
    });
    expect(claimed).toHaveLength(5);
    expect(await prisma.job.count({ where: { status: "CLAIMED" } })).toBe(5);
  });

  test("only due PENDING rows are claimed, oldest first, and the claim counts the attempt", async () => {
    const early = await seedJob({
      kind: KIND,
      dedupeKey: "early",
      runAt: plusMs(NOW, -60_000),
    });
    const late = await seedJob({
      kind: KIND,
      dedupeKey: "late",
      runAt: plusMs(NOW, -1_000),
    });
    const exactlyNow = await seedJob({
      kind: KIND,
      dedupeKey: "now",
      runAt: NOW,
    });
    await seedJob({
      kind: KIND,
      dedupeKey: "future",
      runAt: plusMs(NOW, 1),
    });
    for (const status of ["CLAIMED", "DONE", "FAILED", "DEAD"] as const) {
      await seedJob({
        kind: KIND,
        dedupeKey: status,
        runAt: plusMs(NOW, -120_000),
        status,
        claimedAt: status === "CLAIMED" ? NOW : null,
      });
    }

    // NOTE: under a limit smaller than the backlog, the oldest due job is the one taken.
    const [oldest] = await claimBatch(1, { now: NOW });
    expect(oldest?.id).toBe(early.id);
    const rest = await claimBatch(10, { now: NOW });
    expect(rest.map((j) => j.dedupeKey)).toEqual(["late", "now"]);
    expect(rest.map((j) => j.id)).toEqual([late.id, exactlyNow.id]);
    for (const job of [oldest as ClaimedJob, ...rest]) {
      expect(job.status).toBe("CLAIMED");
      expect(job.attempts).toBe(1);
      expect(job.claimSeq).toBe(1);
      expect(job.claimedAt?.toISOString()).toBe(NOW.toISOString());
    }
  });
});
