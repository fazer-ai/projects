import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  IDEMPOTENCY_PURGE_KIND,
  purgeDedupeKey,
  registerCoreJobs,
} from "@/api/features/core/jobs/core-jobs";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import {
  createJobIfAbsent,
  isolatePlanners,
  PLANNER_LOCK_KEY,
  registerPlanner,
  runPlanner,
  upsertJob,
} from "@/api/features/core/jobs/jobs.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  settlesWithoutWaitingOnALock,
  signal,
  waitForLockWaiter,
} from "./helpers/concurrency";
import { at, cleanJobsBetweenTests, jobRow, plusMs } from "./helpers/jobs";
import { createHuman } from "./helpers/principals";

const NOW = at("2026-09-23T14:07:00.000Z");
const HOUR = 3_600_000;

const restores: Array<() => void> = [];

describeIntegration("jobs: planner", () => {
  cleanJobsBetweenTests();
  // NOTE: Only the planners each test registers: another file's `registerAppJobs` in the same
  // process would add the dispatcher's to every count below, and a test here that
  // calls `registerCoreJobs` would add the purge's to every test after it (fazer-ai/projects#539:
  // isolated once per file, a random order counted it in the afterCommit test).
  let restorePlanners: () => void = () => undefined;
  beforeEach(() => {
    restorePlanners = isolatePlanners();
  });
  afterEach(() => {
    for (const restore of restores.splice(0).reverse()) restore();
    restorePlanners();
  });

  test("the purge is keyed by the UTC hour", () => {
    expect(purgeDedupeKey(NOW)).toBe("purge:2026-09-23T14");
    expect(purgeDedupeKey(at("2026-09-23T23:59:59.999Z"))).toBe(
      "purge:2026-09-23T23",
    );
    expect(purgeDedupeKey(at("2026-09-24T00:00:00.000Z"))).toBe(
      "purge:2026-09-24T00",
    );
  });

  // NOTE: fazer-ai/projects#260, Codex r3 on #262. Work a planner hands to `afterCommit` runs once
  // the planners' transaction has committed, which is where a transaction of its own belongs
  // (docs/jobs.md): it sees what the planners scheduled, and nothing it does can undo it.
  test("work handed to afterCommit runs after the commit, in order, and a failure there keeps what was planned", async () => {
    const seen: string[] = [];
    restores.push(
      registerPlanner(async ({ tx, now, afterCommit }) => {
        await createJobIfAbsent(tx, {
          kind: "follow_up_probe",
          dedupeKey: "probe",
          runAt: now,
        });
        seen.push(`inside: ${await prisma.job.count()}`);
        afterCommit(async () => {
          seen.push(`first: ${await prisma.job.count()}`);
          throw new Error("follow-up failed");
        });
        afterCommit(async () => {
          seen.push("second");
        });
        return 1;
      }),
    );
    expect(await runPlanner({ now: NOW })).toEqual({ ran: true, planned: 1 });
    // NOTE: read on another connection: nothing while the planners' transaction is open, the job
    // once it committed.
    expect(seen).toEqual(["inside: 0", "first: 1", "second"]);
    expect(await prisma.job.count()).toBe(1);
  });

  test("nothing handed to afterCommit runs when the planners' transaction fails, or when the lock is taken", async () => {
    let ran = 0;
    const failing = registerPlanner(async ({ afterCommit }) => {
      afterCommit(async () => {
        ran += 1;
      });
      throw new Error("planner failed");
    });
    await expect(runPlanner({ now: NOW })).rejects.toThrow("planner failed");
    failing();
    expect(ran).toBe(0);

    restores.push(
      registerPlanner(async ({ afterCommit }) => {
        afterCommit(async () => {
          ran += 1;
        });
        return 0;
      }),
    );
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${PLANNER_LOCK_KEY}))`;
      expect(await runPlanner({ now: NOW })).toEqual({
        ran: false,
        planned: 0,
      });
    });
    expect(ran).toBe(0);
    expect((await runPlanner({ now: NOW })).ran).toBe(true);
    expect(ran).toBe(1);
  });

  test("two concurrent runPlanner() plan idempotency_purge once: the one without the advisory lock skips without waiting", async () => {
    registerCoreJobs();
    // NOTE: a planner of the test's own, registered after the purge's, holds the first run inside
    // its transaction (and so inside the advisory lock) until the second run has come and gone.
    const inside = signal();
    const release = signal();
    let holds = 0;
    restores.push(
      registerPlanner(async () => {
        holds += 1;
        if (holds === 1) {
          inside.resolve();
          await release.promise;
        }
        return 0;
      }),
    );

    const first = runPlanner({ now: NOW });
    await inside.promise;
    const second = await settlesWithoutWaitingOnALock(runPlanner({ now: NOW }));
    expect(second).toEqual({ ran: false, planned: 0 });
    release.resolve();
    expect(await first).toEqual({ ran: true, planned: 1 });

    const rows = await prisma.job.findMany({
      where: { kind: IDEMPOTENCY_PURGE_KIND },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.dedupeKey).toBe("purge:2026-09-23T14");
    expect(rows[0]?.status).toBe("PENDING");
    expect(holds).toBe(1);
  });

  test("a planner that cannot take the advisory lock plans nothing this round", async () => {
    registerCoreJobs();
    const locked = signal();
    const release = signal();
    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${PLANNER_LOCK_KEY}))::text`;
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    expect(await runPlanner({ now: NOW })).toEqual({ ran: false, planned: 0 });
    expect(await prisma.job.count()).toBe(0);
    release.resolve();
    await holder;
    expect(await runPlanner({ now: NOW })).toEqual({ ran: true, planned: 1 });
    expect(PLANNER_LOCK_KEY).toBe("projects:planner");
  });

  test("without the lock, the unique (kind, dedupeKey) still admits one row: a second insert waits for the first and does nothing", async () => {
    // NOTE: the advisory lock is economy, not correctness. Two transactions planning the same key
    // straight through `createJobIfAbsent`: the second waits on the first's uncommitted unique
    // entry, and once it commits, the second's insert becomes a no-op instead of an error.
    const inserted = signal();
    const release = signal();
    const input = {
      kind: IDEMPOTENCY_PURGE_KIND,
      dedupeKey: purgeDedupeKey(NOW),
      payload: {},
      runAt: NOW,
    };
    const a = prisma.$transaction(async (tx) => {
      const created = await createJobIfAbsent(tx, input);
      inserted.resolve();
      await release.promise;
      return created;
    });
    await inserted.promise;
    const b = prisma.$transaction((tx) => createJobIfAbsent(tx, input));
    b.catch(() => undefined);
    await waitForLockWaiter();
    release.resolve();
    expect(await a).toBe(true);
    expect(await b).toBe(false);
    expect(await prisma.job.count()).toBe(1);
  });

  test("the planner never revives the hour's purge once it ran; only an explicit upsert does", async () => {
    registerCoreJobs();
    expect((await runPlanner({ now: NOW })).planned).toBe(1);
    const first = await runTickOnce({ now: NOW });
    expect(first.done).toBe(1);
    const done = await jobRow(IDEMPOTENCY_PURGE_KIND, purgeDedupeKey(NOW));
    expect(done?.status).toBe("DONE");

    // NOTE: the planner comes round every five minutes, eleven more times within the hour. Each
    // round finds the row and leaves it DONE, so the purge runs once an hour and not twelve times.
    for (let minutes = 5; minutes < 60 - 7; minutes += 5) {
      const now = plusMs(NOW, minutes * 60_000);
      expect((await runPlanner({ now })).planned).toBe(0);
      expect((await runTickOnce({ now })).ran).toBe(0);
    }
    const after = await jobRow(IDEMPOTENCY_PURGE_KIND, purgeDedupeKey(NOW));
    expect(after?.status).toBe("DONE");
    expect(after?.attempts).toBe(1);
    expect(after?.updatedAt.toISOString()).toBe(done?.updatedAt.toISOString());

    // NOTE: the next hour is a new key, so a new job.
    const nextHour = plusMs(NOW, HOUR);
    expect((await runPlanner({ now: nextHour })).planned).toBe(1);
    expect(
      await prisma.job.count({ where: { kind: IDEMPOTENCY_PURGE_KIND } }),
    ).toBe(2);

    // NOTE: reviving a finished job stays possible, for a caller that means it.
    const revived = await upsertJob({
      kind: IDEMPOTENCY_PURGE_KIND,
      dedupeKey: purgeDedupeKey(NOW),
      payload: {},
      runAt: NOW,
    });
    expect(revived.status).toBe("PENDING");
  });

  test("the purge job deletes the idempotency keys that expired before the job's clock, and nothing else", async () => {
    registerCoreJobs();
    const owner = await createHuman({
      email: "owner@example.com",
      handle: "owner",
    });
    for (const [key, expiresAt] of [
      ["expired", plusMs(NOW, -1)],
      ["alive", plusMs(NOW, HOUR)],
    ] as const) {
      await prisma.idempotencyKey.create({
        data: {
          orgId: 1n,
          principalUserId: owner.id,
          key,
          requestHash: "h",
          expiresAt,
        },
      });
    }
    await runPlanner({ now: NOW });
    expect((await runTickOnce({ now: NOW })).done).toBe(1);
    const left = await prisma.idempotencyKey.findMany({
      select: { key: true },
    });
    expect(left.map((k) => k.key)).toEqual(["alive"]);
  });
});
