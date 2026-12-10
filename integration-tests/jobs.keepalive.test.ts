import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cancelJob,
  claimBatch,
  type JobContext,
  reapStaleJobs,
  registerJobHandler,
  renewClaim,
  runJob,
} from "@/api/features/core/jobs/jobs.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { at, cleanJobsBetweenTests, plusMs, seedJob } from "./helpers/jobs";

// NOTE: fazer-ai/projects#677 (docs/portability.md 3.3). A run that outlasts the claim TTL renews its
// claim, under the same compare-and-set on status and claimSeq as every closing write, so the reaper
// leaves it; a run that lost its job cannot revive the claim.

const KIND = "test.keepalive";
const NOW = at("2026-09-23T12:00:00.000Z");
const TTL = 60_000;

describeIntegration("jobs: keeping a claim alive", () => {
  cleanJobsBetweenTests();
  let unregister: () => void = () => undefined;
  beforeAll(() => {
    unregister = registerJobHandler(KIND, () => ({ result: "done" }));
  });
  afterAll(() => unregister());

  test("a renewed claim is not reaped past the TTL from the claim, and one that is not renewed is", async () => {
    await seedJob({ kind: KIND, dedupeKey: "a", runAt: plusMs(NOW, -1000) });
    await seedJob({ kind: KIND, dedupeKey: "b", runAt: plusMs(NOW, -1000) });
    const [a, b] = await claimBatch(2, { now: NOW });
    if (!a || !b) throw new Error("both jobs claimed");
    expect(await renewClaim(a, plusMs(NOW, TTL - 1000))).toBe(true);
    const reaped = await reapStaleJobs({
      now: plusMs(NOW, TTL + 1000),
      ttlMs: TTL,
    });
    expect(reaped.map((r) => r.dedupeKey)).toEqual(["b"]);
    const row = await prisma.job.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.status).toBe("CLAIMED");
  });

  test("a run that lost its job, cancelled or claimed again, cannot renew the claim", async () => {
    await seedJob({ kind: KIND, dedupeKey: "c", runAt: plusMs(NOW, -1000) });
    const [job] = await claimBatch(1, { now: NOW });
    if (!job) throw new Error("claimed");
    await cancelJob(KIND, "c");
    expect(await renewClaim(job, plusMs(NOW, 1000))).toBe(false);

    await seedJob({ kind: KIND, dedupeKey: "d", runAt: plusMs(NOW, -1000) });
    const [first] = await claimBatch(1, { now: NOW });
    if (!first) throw new Error("claimed");
    await reapStaleJobs({ now: plusMs(NOW, TTL + 1000), ttlMs: TTL });
    const [second] = await claimBatch(1, { now: plusMs(NOW, TTL + 2000) });
    expect(second?.id).toBe(first.id);
    expect(await renewClaim(first, plusMs(NOW, TTL + 3000))).toBe(false);
    expect(second && (await renewClaim(second, plusMs(NOW, TTL + 3000)))).toBe(
      true,
    );
  });

  test("the handler's keepAlive renews its own claim and tells the runtime", async () => {
    await seedJob({
      kind: "test.keepalive.handler",
      dedupeKey: "e",
      runAt: plusMs(NOW, -1000),
    });
    let renewed: boolean | undefined;
    const restore = registerJobHandler(
      "test.keepalive.handler",
      async (_job, context: JobContext) => {
        renewed = await context.keepAlive?.();
        return { result: "done" };
      },
    );
    try {
      const [job] = await claimBatch(1, {
        now: NOW,
        kinds: ["test.keepalive.handler"],
      });
      if (!job) throw new Error("claimed");
      let told = 0;
      await runJob(job, { now: NOW, onKeepAlive: () => told++ });
      expect(renewed).toBe(true);
      expect(told).toBe(1);
    } finally {
      restore();
    }
  });
});
