import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import pg from "pg";
import {
  claimBatch,
  retryJob,
  runJob,
} from "@/api/features/core/jobs/jobs.service";
import {
  ACCOUNT_DELETION_OBJECTS_KIND,
  deleteAccountObjects,
} from "@/api/features/deletion/account-deletion.jobs";
import { accountDeletionJobKey } from "@/api/features/deletion/account-deletion.service";
import { bucketOf } from "@/api/features/deletion/deletion.rules";
import { registerAppJobs } from "@/api/jobs";
import systemPrisma from "@/api/lib/system-prisma";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { startFakeBucket } from "./helpers/fake-bucket";

// NOTE: fazer-ai/projects#1472 (docs/deletion.md, section 8). The files of an account already erased, when
// something refuses: a file the bucket never lets go, a bucket that is down or hangs, a statement the
// database always refuses. Two things hold through all of it: a file still in the bucket is never
// counted as deleted, and the request never says its files are gone with one left.

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const RETRY = 5 * 60_000;
const BATCH = 25;
const NOW = new Date("2027-03-10T12:00:00.000Z");
const SECOND = new Date(NOW.getTime() + DAY);
const STRANGER = "attachments/of-somebody-else";
let fake: ReturnType<typeof startFakeBucket>;

const keysNamed = (count: number) =>
  Array.from({ length: count }, (_, i) => `attachments/k${i}`);

// NOTE: the request as the execution leaves it, with its job, and the files in the bucket.
async function erased(keys: string[], second = false) {
  for (const key of keys) fake.objects.add(key);
  const { id } = await prisma.deletionRequest.create({
    data: {
      subject: "account",
      userId: 987_654n,
      requestedVia: "web",
      dueAt: NOW,
      executedAt: NOW,
      settledAt: NOW,
      objectKeys: keys,
      objectsBucket: bucketOf(config.attachments),
      objectsSecondPassAt: SECOND,
      ...(second && { objectsFirstDeletedAt: NOW }),
    },
  });
  await systemPrisma.job.create({
    data: {
      kind: ACCOUNT_DELETION_OBJECTS_KIND,
      dedupeKey: accountDeletionJobKey(id),
      payload: { requestId: id.toString() },
      runAt: NOW,
    },
  });
  return id;
}

const read = (id: bigint) =>
  prisma.deletionRequest.findUniqueOrThrow({ where: { id } });
const jobOf = (id: bigint) =>
  systemPrisma.job.findFirstOrThrow({
    where: {
      kind: ACCOUNT_DELETION_OBJECTS_KIND,
      dedupeKey: accountDeletionJobKey(id),
    },
  });

async function ticks(count: number, from: Date, stepMs = 0) {
  for (let i = 0; i < count; i++) {
    const now = new Date(from.getTime() + i * stepMs);
    for (const job of await claimBatch(1, {
      now,
      kinds: [ACCOUNT_DELETION_OBJECTS_KIND],
    }))
      await runJob(job, { now });
  }
}

async function expectNoneLost(id: bigint) {
  const { objectKeys, objectsDone } = await read(id);
  expect(
    objectKeys.slice(0, objectsDone).filter((k) => fake.objects.has(k)),
  ).toEqual([]);
  const ahead = new Set([...objectKeys.slice(objectsDone), STRANGER]);
  expect([...fake.objects].filter((k) => !ahead.has(k))).toEqual([]);
}

async function refuseSaves(body: string, deferred = false) {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_1472_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN ${body} RETURN NEW; END $$`);
  await prisma.$executeRawUnsafe(
    deferred
      ? `CREATE CONSTRAINT TRIGGER test_1472_refuse AFTER UPDATE ON deletion_requests
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION test_1472_refuse()`
      : `CREATE TRIGGER test_1472_refuse BEFORE UPDATE ON deletion_requests
         FOR EACH ROW EXECUTE FUNCTION test_1472_refuse()`,
  );
}
const raising = (code: string) =>
  `RAISE EXCEPTION 'refused by the test' USING ERRCODE = '${code}';`;
const acceptSaves = () =>
  prisma.$executeRawUnsafe(
    "DROP FUNCTION IF EXISTS test_1472_refuse() CASCADE",
  );

describeIntegration("the files of an erased account, when refused", () => {
  beforeAll(() => registerAppJobs());
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    fake = startFakeBucket();
    fake.objects.add(STRANGER);
  });
  afterEach(async () => {
    fake.stop();
    await acceptSaves();
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    await prisma.deletionRequest.deleteMany({});
  });
  afterAll(() => {
    expect(fake.objects.has(STRANGER)).toBe(true);
  });

  test("a refused file holds no other in either pass, and neither pass ends before it goes", async () => {
    const keys = keysNamed(60);
    const id = await erased(keys);
    const stuck = keys[2] as string;
    fake.refused.add(stuck);
    await ticks(1, NOW);
    expect([...fake.objects].sort()).toEqual([stuck, STRANGER].sort());
    await expectNoneLost(id);
    expect((await read(id)).objectsFirstDeletedAt).toBeNull();
    let job = await jobOf(id);
    expect(job).toMatchObject({ status: "PENDING", attempts: 0 });
    expect(job.runAt).toEqual(new Date(NOW.getTime() + RETRY));
    // NOTE: past the date of the second pass and many refusals later, it is still the first.
    await ticks(8, SECOND, HOUR);
    expect((await read(id)).objectsFirstDeletedAt).toBeNull();
    expect(await jobOf(id)).toMatchObject({ status: "PENDING", attempts: 0 });
    fake.refused.clear();
    const freed = new Date(SECOND.getTime() + DAY);
    await ticks(1, freed);
    const between = await read(id);
    expect(between.objectsFirstDeletedAt).toEqual(freed);
    expect(between.objectsDone).toBe(0);
    expect(between.objectKeys.toSorted()).toEqual(keys.toSorted());

    // NOTE: two late uploads the bucket holds on to, met by the second pass.
    fake.objects.add(stuck);
    fake.objects.add(keys[50] as string);
    fake.refused.add(stuck);
    await ticks(1, freed);
    expect([...fake.objects].sort()).toEqual([stuck, STRANGER].sort());
    await ticks(6, new Date(freed.getTime() + HOUR), HOUR);
    const held = await read(id);
    expect(held.objectsDeletedAt).toBeNull();
    expect(held.objectKeys.length).toBe(60);
    expect(held.objectKeys.at(-1)).toBe(stuck);
    fake.refused.clear();
    const end = new Date(freed.getTime() + DAY);
    await ticks(1, end);
    expect(await read(id)).toMatchObject({
      objectKeys: [],
      objectsDone: 0,
      objectsDeletedAt: end,
    });
    job = await jobOf(id);
    expect(job.status).toBe("DONE");
    expect([...fake.objects]).toEqual([STRANGER]);
  });

  test("a bucket down, turned off or another one is waited for without spending an attempt", async () => {
    const keys = keysNamed(200);
    const id = await erased(keys);
    fake.state.down = true;
    await ticks(1, NOW);
    // NOTE: a few batches refused whole say the bucket is down: the rest is not asked for.
    expect(fake.deletes.length).toBe(4 * BATCH);
    await ticks(7, new Date(NOW.getTime() + HOUR), HOUR);
    fake.state.down = false;
    const attachments = config.attachments as NonNullable<
      typeof config.attachments
    >;
    fake.deletes.length = 0;
    let at = new Date(NOW.getTime() + DAY);
    for (const other of [null, { ...attachments, bucket: "another" }]) {
      config.attachments = other;
      for (let i = 0; i < 6; i++) {
        await ticks(1, at);
        const job = await jobOf(id);
        expect(job).toMatchObject({ status: "PENDING", attempts: 0 });
        expect(job.runAt).toEqual(new Date(at.getTime() + RETRY));
        at = new Date(at.getTime() + HOUR);
      }
    }
    expect(fake.deletes).toEqual([]);
    expect((await read(id)).objectsDone).toBe(0);
    config.attachments = attachments;
    await ticks(2, at);
    expect((await jobOf(id)).status).toBe("DONE");
    expect([...fake.objects]).toEqual([STRANGER]);
  });

  test("the second pass deletes nothing before its date", async () => {
    const id = await erased(keysNamed(2), true);
    expect(await deleteAccountObjects(id, NOW)).toEqual({
      done: false,
      runAt: SECOND,
    });
    expect(fake.deletes).toEqual([]);
    expect(await deleteAccountObjects(id, SECOND)).toEqual({ done: true });
    expect([...fake.objects]).toEqual([STRANGER]);
  });

  test("a request executed with attachments off is bound to the first bucket configured after", async () => {
    const id = await erased(keysNamed(2));
    await prisma.deletionRequest.update({
      where: { id },
      data: { objectsBucket: null },
    });
    await ticks(1, NOW);
    expect(await read(id)).toMatchObject({
      objectsBucket: bucketOf(config.attachments),
      objectsFirstDeletedAt: NOW,
    });
    expect([...fake.objects]).toEqual([STRANGER]);
  });

  for (const second of [false, true])
    test(`what the database always refuses in the ${second ? "second" : "first"} pass ends DEAD with its error, and a retry goes on from there`, async () => {
      const keys = keysNamed(40);
      const id = await erased(keys, second);
      const from = second ? SECOND : NOW;
      // NOTE: the first batch is saved, and everything after it refused.
      await refuseSaves(
        `IF OLD.objects_done >= 25 THEN ${raising("42501")} END IF;`,
      );
      await ticks(1, from);
      expect(await jobOf(id)).toMatchObject({ status: "PENDING", attempts: 1 });
      await ticks(8, new Date(from.getTime() + HOUR), HOUR);
      const dead = await jobOf(id);
      expect(dead).toMatchObject({ status: "DEAD", attempts: 5 });
      expect(dead.lastError).toContain("refused by the test");
      const held = await read(id);
      expect(held.objectsDone).toBe(25);
      expect(held.objectKeys).toEqual(keys);
      expect(held.objectsDeletedAt).toBeNull();
      expect(held.objectsFirstDeletedAt).toEqual(second ? NOW : null);

      await acceptSaves();
      fake.deletes.length = 0;
      const fixed = new Date(from.getTime() + 2 * DAY);
      await retryJob(
        dead.id,
        { id: null, via: "WEB", orgId: 1n },
        { now: fixed },
      );
      await ticks(1, fixed);
      expect(fake.deletes.toSorted()).toEqual(keys.slice(25).toSorted());
      await ticks(1, fixed);
      expect((await jobOf(id)).status).toBe("DONE");
      expect((await read(id)).objectsDeletedAt).toEqual(fixed);
      expect([...fake.objects]).toEqual([STRANGER]);
    });

  for (const [what, body, deferred] of [
    ["a deadlock", raising("40P01"), false],
    ["a serialization failure", raising("40001"), false],
    ["a lock wait cut", raising("55P03"), false],
    ["a backend ended", raising("57P01"), false],
    [
      "the connection lost at the COMMIT",
      "PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(5);",
      true,
    ],
  ] as const)
    test(`a passing trouble of the database (${what}) never spends the attempts`, async () => {
      const id = await erased(keysNamed(3));
      await refuseSaves(body, deferred);
      await ticks(7, NOW, HOUR);
      const job = await jobOf(id);
      expect(job).toMatchObject({ status: "PENDING", attempts: 0 });
      expect(job.runAt).toEqual(new Date(NOW.getTime() + 6 * HOUR + RETRY));
      await expectNoneLost(id);
      await acceptSaves();
      // NOTE: the pool can still hand the first run a connection that was ended above, and the job then asks for five
      // more minutes: the clock moves between runs.
      await ticks(4, SECOND, HOUR);
      expect((await jobOf(id)).status).toBe("DONE");
      expect((await read(id)).objectsDeletedAt).not.toBeNull();
    });

  test("a long list goes to its end and is never read whole", async () => {
    const keys = keysNamed(2_600);
    const id = await erased(keys);
    let largest = 0;
    const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    const spy = spyOn(pg.Client.prototype, "query").mockImplementation(
      function (this: pg.Client, ...args: unknown[]) {
        const answer = query.apply(this, args);
        if (answer instanceof Promise)
          void answer.then(
            (result: { rows?: unknown }) => {
              largest = Math.max(
                largest,
                JSON.stringify(result?.rows ?? "", (_, v) =>
                  typeof v === "bigint" ? v.toString() : v,
                ).length,
              );
            },
            () => {},
          );
        return answer;
      } as never,
    );
    try {
      await ticks(1, NOW);
    } finally {
      spy.mockRestore();
    }
    expect((await read(id)).objectsFirstDeletedAt).toEqual(NOW);
    expect([...fake.objects]).toEqual([STRANGER]);
    const whole = JSON.stringify(keys).length;
    expect(largest).toBeGreaterThan(whole / 5);
    expect(largest).toBeLessThan(whole / 2);
  });

  test("a delete with no answer in 30 seconds is cancelled at the bucket and tried again", async () => {
    const keys = keysNamed(3);
    const id = await erased(keys);
    const release = fake.hold(keys[1] as string);
    await ticks(1, NOW);
    for (let i = 0; i < 200 && fake.aborted.length === 0; i++)
      await Bun.sleep(10);
    expect(fake.aborted).toEqual([keys[1] as string]);
    expect((await read(id)).objectsDone).toBe(2);
    await expectNoneLost(id);
    release();
    await ticks(1, new Date(NOW.getTime() + HOUR));
    expect((await read(id)).objectsFirstDeletedAt).not.toBeNull();
    expect([...fake.objects]).toEqual([STRANGER]);
  }, 120_000);

  test("a run that stalled writes nothing over keys another run moved, or in the other pass", async () => {
    const keys = keysNamed(50);
    const order = [...keys.slice(BATCH), ...keys.slice(0, BATCH)];
    for (const moved of [
      { objectKeys: order },
      { objectsFirstDeletedAt: NOW },
    ]) {
      const id = await erased(keys);
      fake.deletes.length = 0;
      const release = keys.slice(0, BATCH).map((key) => fake.hold(key));
      const stalled = deleteAccountObjects(id, NOW);
      while (fake.deletes.length < BATCH) await Bun.sleep(5);
      await prisma.deletionRequest.update({ where: { id }, data: moved });
      for (const go of release) go();
      expect(await stalled).toEqual({ done: false, runAt: NOW });
      expect((await read(id)).objectsDone).toBe(0);
      expect(await deleteAccountObjects(id, SECOND)).toMatchObject({
        done: "objectsFirstDeletedAt" in moved,
      });
      expect([...fake.objects]).toEqual([STRANGER]);
    }
  });

  test("a pass ends only with every key on the list gone", async () => {
    for (const second of [false, true]) {
      const id = await erased(keysNamed(3), second);
      const at = second ? SECOND : NOW;
      fake.deletes.length = 0;
      const release = fake.hold("attachments/k0");
      const running = deleteAccountObjects(id, at);
      while (fake.deletes.length < 3) await Bun.sleep(5);
      fake.objects.add("attachments/late");
      await prisma.$executeRaw`
        UPDATE deletion_requests SET object_keys = object_keys || ARRAY['attachments/late']
        WHERE id = ${id}`;
      release();
      expect(await running).toEqual({ done: false, runAt: at });
      const held = await read(id);
      expect(held.objectsDeletedAt).toBeNull();
      expect(held.objectsFirstDeletedAt).toEqual(second ? NOW : null);
      expect(held.objectKeys).toContain("attachments/late");
      await deleteAccountObjects(id, at);
      expect([...fake.objects]).toEqual([STRANGER]);
    }
  });
});
