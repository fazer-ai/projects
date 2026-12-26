import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { deleteObject } from "@/api/features/attachments/attachments.storage";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import {
  claimBatch,
  retryJob,
  runJob,
} from "@/api/features/core/jobs/jobs.service";
import { removePrefix } from "@/api/features/portability/exports.storage";
import { runInOrganization } from "@/api/lib/org-context";
import systemPrisma from "@/api/lib/system-prisma";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { startFakeBucket } from "./helpers/fake-bucket";
import { dropOtherOrganizations } from "./helpers/organizations";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: fazer-ai/projects#900 (docs/deletion.md, sections 3 and 4). What a scheduled deletion does when
// something refuses: a file the bucket never lets go, a bucket that is down or hangs, a statement the
// database always refuses. Two things hold through all of it: a file still in the bucket is never
// counted as deleted, and a deletion with one left is never recorded as finished.

const { registerAppJobs } = await import("@/api/jobs");
const {
  abortedAfter,
  deleteDeletedObjects,
  deleteKeysFrom,
  DELETION_OBJECTS_BATCH,
  DELETION_OBJECTS_KIND,
  DELETION_OBJECTS_RETRY_MS,
  DELETION_REFUSED_BATCHES,
} = await import("@/api/features/deletion/organization-deletion.jobs");
const { deletionJobKey, ORGANIZATION_DELETION_KIND } = await import(
  "@/api/features/deletion/organization-deletion.service"
);

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const NOW = new Date("2027-03-10T12:00:00.000Z");
const mode = config.organizationsMode;
let fake: ReturnType<typeof startFakeBucket>;

const keysNamed = (count: number, name = "k") =>
  Array.from({ length: count }, (_, i) => `attachments/${name}${i}`);

async function organization(slug = "time-b") {
  const user = await createGoogleUser({
    googleId: `google-${slug}`,
    email: `${slug}@example.com`,
    name: slug,
  });
  const { orgId } = await prisma.organizationMember.findFirstOrThrow({
    where: { userId: user.id },
    select: { orgId: true },
  });
  await prisma.organization.update({ where: { id: orgId }, data: { slug } });
  return { user, orgId };
}

// NOTE: a due request, with its job, of an organization whose files are `keys` (one attachment each).
async function dueDeletion(keys: string[]) {
  const { user, orgId } = await organization();
  for (const key of keys) fake.objects.add(key);
  const status = await prisma.taskStatus.findFirstOrThrow({
    where: { orgId },
    select: { id: true },
  });
  // NOTE: a finished job of the organization, in the first table the purge empties: what `refuseRows`
  // refuses, so a run that meets it costs one batch and not one per table.
  await systemPrisma.job.create({
    data: {
      kind: "test_900",
      dedupeKey: "row",
      payload: {},
      runAt: NOW,
      status: "DONE",
      orgId,
    },
  });
  await prisma.$executeRaw`
    INSERT INTO attachments (org_id, task_id, uploaded_by_id, uploaded_via, file_name, content_type, size, storage_key, status, updated_at)
    SELECT ${orgId}, ${status.id}, ${user.id}, 'WEB', 'x.txt', 'text/plain', 1, k, 'PENDING', now()
    FROM unnest(${keys}::text[]) AS k`;
  const request = await prisma.deletionRequest.create({
    data: {
      subject: "organization",
      orgId,
      subjectName: "Time B",
      subjectSlug: "time-b",
      requestedById: user.id,
      requestedVia: "web",
      dueAt: new Date(NOW.getTime() - HOUR),
    },
  });
  await systemPrisma.job.create({
    data: {
      kind: ORGANIZATION_DELETION_KIND,
      dedupeKey: deletionJobKey(request.id),
      payload: {
        requestId: request.id.toString(),
        orgId: orgId.toString(),
      },
      runAt: NOW,
    },
  });
  return { user, orgId, requestId: request.id };
}

// NOTE: a request whose keys are listed already, for a pass on its own.
async function listed(keys: string[]) {
  const { orgId } = await organization();
  for (const key of keys) fake.objects.add(key);
  const { id } = await prisma.deletionRequest.create({
    data: {
      subject: "organization",
      orgId,
      subjectName: "Time B",
      subjectSlug: "time-b",
      requestedVia: "web",
      dueAt: NOW,
      objectKeys: keys,
    },
  });
  return {
    id,
    pass: (
      which: "first" | "second" = "first",
      options: Parameters<typeof deleteKeysFrom>[2] = {},
    ) =>
      runInOrganization(orgId, null, () => deleteKeysFrom(id, which, options)),
  };
}

const read = (id: bigint) =>
  prisma.deletionRequest.findUniqueOrThrow({ where: { id } });
const jobOf = (requestId: bigint, kind = ORGANIZATION_DELETION_KIND) =>
  systemPrisma.job.findFirstOrThrow({
    where: { kind, dedupeKey: deletionJobKey(requestId) },
  });

// NOTE: the invariant of the list: nothing before `objects_done` is still in the bucket, and every
// file still there is named after it.
async function expectNoneLost(id: bigint) {
  const { objectKeys, objectsDone } = await read(id);
  expect(
    objectKeys.slice(0, objectsDone).filter((k) => fake.objects.has(k)),
  ).toEqual([]);
  const ahead = new Set(objectKeys.slice(objectsDone));
  expect([...fake.objects].filter((k) => !ahead.has(k))).toEqual([]);
}

// NOTE: rounds of the queue for the deletion's own two jobs, without the planners and the sweeps a whole
// tick also runs.
async function ticks(count: number, from: Date, stepMs = 0) {
  const kinds = [ORGANIZATION_DELETION_KIND, DELETION_OBJECTS_KIND];
  for (let i = 0; i < count; i++) {
    const now = new Date(from.getTime() + i * stepMs);
    for (const job of await claimBatch(5, { now, kinds }))
      await runJob(job, { now });
  }
}

async function failingTrigger(
  table: string,
  event: "DELETE" | "UPDATE",
  code: string,
  when = "true",
) {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_900_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'refused by the test' USING ERRCODE = '${code}'; END $$`);
  await prisma.$executeRawUnsafe(`
    CREATE TRIGGER test_900_refuse BEFORE ${event} ON "${table}"
    FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION test_900_refuse()`);
}
const refuseRows = (code: string) =>
  failingTrigger("jobs", "DELETE", code, "OLD.org_id IS NOT NULL");
async function dropFailingTrigger() {
  await prisma.$executeRawUnsafe(
    `DROP FUNCTION IF EXISTS test_900_refuse() CASCADE`,
  );
}

describeIntegration("an organization deletion that meets a refusal", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
  });
  beforeEach(async () => {
    config.organizationsMode = "multi";
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    fake = startFakeBucket();
  });
  afterEach(async () => {
    fake.stop();
    await dropFailingTrigger();
    config.organizationsMode = mode;
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    await prisma.deletionRequest.deleteMany({});
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });
  afterAll(() => {
    config.organizationsMode = mode;
  });

  test("a refused key does not stop the others, and the pass is complete only once it went too", async () => {
    const keys = keysNamed(60);
    const { id, pass } = await listed(keys);
    const kept = [keys[3], keys[40], keys[59]] as string[];
    for (const key of kept) fake.refused.add(key);
    expect(await pass()).toBe("failed");
    expect([...fake.objects].sort()).toEqual([...kept].sort());
    const after = await read(id);
    expect(after.objectsDone).toBe(57);
    expect(after.objectKeys.slice(57)).toEqual(kept);
    expect([...after.objectKeys].sort()).toEqual([...keys].sort());
    // NOTE: each key was asked for once.
    expect(fake.deletes.length).toBe(60);
    expect(await pass()).toBe("failed");
    expect(fake.deletes.length).toBe(63);
    await expectNoneLost(id);
    fake.refused.clear();
    expect(await pass()).toBe("complete");
    expect(fake.objects.size).toBe(0);
    expect((await read(id)).objectsDone).toBe(60);
  });

  test("a bucket that is down is asked for a few batches only, and the next pass starts past them", async () => {
    const keys = keysNamed(300);
    const { id, pass } = await listed(keys);
    fake.state.down = true;
    expect(await pass()).toBe("failed");
    const asked = DELETION_REFUSED_BATCHES * DELETION_OBJECTS_BATCH;
    expect(fake.deletes.length).toBe(asked);
    const after = await read(id);
    expect(after.objectsDone).toBe(0);
    expect(after.objectKeys[0]).toBe(keys[asked] as string);
    expect([...after.objectKeys].sort()).toEqual([...keys].sort());
    fake.state.down = false;
    expect(await pass()).toBe("complete");
    expect(fake.objects.size).toBe(0);
  });

  test("a run of refused keys longer than what ends a pass does not hold the ones after it for good", async () => {
    const keys = keysNamed(150);
    const { id, pass } = await listed(keys);
    for (const key of keys.slice(0, 120)) fake.refused.add(key);
    expect(await pass()).toBe("failed");
    expect(await pass()).toBe("failed");
    expect([...fake.objects].sort()).toEqual(keys.slice(0, 120).sort());
    await expectNoneLost(id);
  });

  test("a pass out of its turn asks the bucket for nothing", async () => {
    const { id, pass } = await listed(keysNamed(3));
    expect(await pass("second")).toBe("paused");
    await prisma.deletionRequest.update({
      where: { id },
      data: { executedAt: NOW, settledAt: NOW },
    });
    expect(await pass("first")).toBe("paused");
    expect(fake.deletes).toEqual([]);
    expect(await pass("second")).toBe("complete");
  });

  test("a bad key in every batch is not a bucket down: the pass goes to the end", async () => {
    const keys = keysNamed(150);
    const { id, pass } = await listed(keys);
    const bad = keys.filter((_, i) => i % DELETION_OBJECTS_BATCH === 0);
    expect(bad.length).toBeGreaterThan(DELETION_REFUSED_BATCHES);
    for (const key of bad) fake.refused.add(key);
    expect(await pass()).toBe("failed");
    expect([...fake.objects].sort()).toEqual([...bad].sort());
    await expectNoneLost(id);
  });

  test("the job: a file that appears after the bucket pass is deleted before anything is settled, and each file is listed once", async () => {
    const keys = keysNamed(3);
    const { user, orgId, requestId } = await dueDeletion(keys);
    // NOTE: an attempt naming a file an attachment names too.
    await prisma.$executeRaw`
      INSERT INTO attachment_attempts (org_id, attachment_id, key, writable_until)
      SELECT org_id, id, storage_key, ${NOW} FROM attachments WHERE org_id = ${orgId}`;
    while ((await read(requestId)).objectsDone < 3) await ticks(1, NOW);
    expect((await read(requestId)).objectKeys.length).toBe(3);
    fake.objects.add("attachments/late");
    await prisma.$executeRaw`
      INSERT INTO attachments (org_id, task_id, uploaded_by_id, uploaded_via, file_name, content_type, size, storage_key, status, updated_at)
      VALUES (${orgId}, 1, ${user.id}, 'WEB', 'x.txt', 'text/plain', 1, 'attachments/late', 'PENDING', now())`;
    await ticks(1, NOW);
    let request = await read(requestId);
    expect(request.executedAt).toBeNull();
    expect(request.objectKeys.toSorted()).toEqual(
      [...keys, "attachments/late"].sort(),
    );
    await ticks(3, NOW);
    request = await read(requestId);
    expect(request.executedAt).not.toBeNull();
    expect(fake.objects.size).toBe(0);
  });

  test("out of time with keys gone goes on at once, with none gone waits", async () => {
    const keys = keysNamed(60);
    const { id, pass } = await listed(keys);
    fake.refused.add(keys[0] as string);
    expect(await pass("first", { budgetMs: 0 })).toBe("paused");
    expect((await read(id)).objectsDone).toBe(24);
    for (const key of keys) fake.refused.add(key);
    expect(await pass("first", { budgetMs: 0 })).toBe("failed");
    expect((await read(id)).objectsDone).toBe(24);
    await expectNoneLost(id);
  });

  test("a list longer than a page goes to its end", async () => {
    const keys = keysNamed(1040);
    const { id, pass } = await listed(keys);
    fake.refused.add(keys[7] as string);
    expect(await pass()).toBe("failed");
    expect([...fake.objects]).toEqual([keys[7] as string]);
    expect((await read(id)).objectsDone).toBe(1039);
    await expectNoneLost(id);
  });

  test("a run that stalled over keys another run then moved never counts the ones now in their place", async () => {
    const keys = keysNamed(50);
    const first = keys.slice(0, DELETION_OBJECTS_BATCH);
    const { id, pass } = await listed(keys);
    // NOTE: the stalled run asks for the first batch and its answers are held.
    const release = first.map((key) => fake.hold(key));
    const stalled = pass("first", { budgetMs: 0 });
    while (fake.deletes.length < first.length) await Bun.sleep(5);
    // NOTE: the other run finds them refused: the position stays at 0, with other keys there.
    const order = [...keys.slice(first.length), ...first];
    await prisma.deletionRequest.update({
      where: { id },
      data: { objectKeys: order },
    });
    for (const go of release) go();
    expect(await stalled).toBe("paused");
    const after = await read(id);
    expect(after.objectsDone).toBe(0);
    expect(after.objectKeys).toEqual(order);
    expect(await pass()).toBe("complete");
    expect(fake.objects.size).toBe(0);
  });

  for (const [what, moved] of [
    ["went past", { objectsDone: 50 }],
    ["finished the first pass", { executedAt: NOW, settledAt: NOW }],
  ] as const)
    test(`a run that stalled writes nothing once another ${what}`, async () => {
      const keys = keysNamed(50);
      const { id, pass } = await listed(keys);
      const release = keys.slice(0, 25).map((key) => fake.hold(key));
      const stalled = pass("first", { budgetMs: 0 });
      while (fake.deletes.length < 25) await Bun.sleep(5);
      await prisma.deletionRequest.update({ where: { id }, data: moved });
      for (const go of release) go();
      expect(await stalled).toBe("paused");
      const after = await read(id);
      expect(after.objectsDone).toBe("objectsDone" in moved ? 50 : 0);
      expect(after.objectKeys).toEqual(keys);
    });

  test("the second pass clears the list only when every key on it went", async () => {
    const { requestId, orgId } = await dueDeletion(keysNamed(3));
    await ticks(6, NOW);
    const at = new Date(NOW.getTime() + 2 * DAY);
    const release = fake.hold("attachments/k0");
    fake.deletes.length = 0;
    const running = deleteDeletedObjects(requestId, orgId, at);
    while (fake.deletes.length < 3) await Bun.sleep(5);
    fake.objects.add("attachments/late");
    await prisma.$executeRaw`
      UPDATE deletion_requests SET object_keys = object_keys || ARRAY['attachments/late']
      WHERE id = ${requestId}`;
    release();
    expect(await running).toEqual({ done: false, runAt: at });
    const held = await read(requestId);
    expect(held.objectsDeletedAt).toBeNull();
    expect(held.objectKeys).toContain("attachments/late");
    expect(await deleteDeletedObjects(requestId, orgId, at)).toEqual({
      done: true,
    });
    expect(fake.objects.size).toBe(0);
  });

  test("a key listed while a batch is under way stays on the list when a refusal reorders it", async () => {
    const keys = keysNamed(5);
    const { id, pass } = await listed(keys);
    fake.refused.add(keys[1] as string);
    const release = fake.hold(keys[0] as string);
    const running = pass();
    while (fake.deletes.length < 5) await Bun.sleep(5);
    fake.objects.add("attachments/late");
    await prisma.$executeRaw`
      UPDATE deletion_requests SET object_keys = object_keys || ARRAY['attachments/late']
      WHERE id = ${id}`;
    release();
    expect(await running).toBe("failed");
    const after = await read(id);
    expect(after.objectsDone).toBe(4);
    expect(after.objectKeys.slice(4)).toEqual([
      "attachments/late",
      keys[1] as string,
    ]);
    await expectNoneLost(id);
  });

  test("a delete with no answer in time is cancelled at the bucket and counts as refused", async () => {
    const keys = keysNamed(3);
    const { id, pass } = await listed(keys);
    const release = fake.hold(keys[1] as string);
    expect(await pass("first", { timeoutMs: 200 })).toBe("failed");
    for (let i = 0; i < 200 && fake.aborted.length === 0; i++)
      await Bun.sleep(10);
    expect(fake.aborted).toEqual([keys[1] as string]);
    expect((await read(id)).objectsDone).toBe(2);
    await expectNoneLost(id);
    release();
  });

  test("a prefix whose list came too late deletes nothing after its deadline", async () => {
    const prefix = "exports/x/";
    fake.objects.add(`${prefix}a`);
    const release = fake.hold(prefix);
    const work = Promise.withResolvers<unknown>();
    await expect(
      abortedAfter(100, (signal) => {
        const run = removePrefix("bucket", prefix, signal);
        run.then(work.resolve, work.resolve);
        return run;
      }),
    ).rejects.toThrow("took longer");
    release();
    // NOTE: it ends there, instead of going through what is left as if each were refused.
    expect(String(await work.promise)).not.toContain("refused");
    expect(fake.lists).toEqual([prefix]);
    expect(fake.deletes).toEqual([]);
    expect(fake.objects.size).toBe(1);
    await removePrefix("bucket", prefix, AbortSignal.timeout(60_000));
    expect(fake.objects.size).toBe(0);
  });

  test("an object refused inside a prefix does not stop the others under it, and the prefix is not done until it went", async () => {
    const prefix = "exports/x/";
    const inside = ["a", "b", "c"].map((name) => prefix + name);
    const { id, pass } = await listed([prefix]);
    fake.objects.clear();
    for (const key of inside) fake.objects.add(key);
    fake.refused.add(inside[0] as string);
    expect(await pass()).toBe("failed");
    expect([...fake.objects]).toEqual([inside[0] as string]);
    expect((await read(id)).objectsDone).toBe(0);
    await expect(
      removePrefix("bucket", prefix, AbortSignal.timeout(60_000)),
    ).rejects.toThrow(inside[0] as string);
    fake.refused.clear();
    expect(await pass()).toBe("complete");
    expect(fake.objects.size).toBe(0);
    // NOTE: one that hangs costs its own deadline, not the whole prefix's.
    for (const key of inside) fake.objects.add(key);
    const release = fake.hold(inside[0] as string);
    await expect(
      removePrefix("bucket", prefix, AbortSignal.timeout(60_000), 200),
    ).rejects.toThrow("refused 1 object");
    expect(fake.objects.has(inside[1] as string)).toBe(false);
    expect(fake.objects.has(inside[2] as string)).toBe(false);
    release();
    // NOTE: with no signal, whoever else empties a prefix keeps stopping at the first refusal.
    for (const key of inside) fake.objects.add(key);
    fake.refused.add(inside[0] as string);
    await expect(removePrefix("bucket", prefix)).rejects.toThrow();
    expect(fake.objects.size).toBe(3);
  });

  test("only an answer that says the object is gone counts as deleted", async () => {
    const answers: Array<[number, string, boolean]> = [
      [200, "", true],
      [204, "", true],
      [404, "", true],
      [404, "<Error><Code>NoSuchKey</Code></Error>", true],
      [404, "<Error><Code>NoSuchBucket</Code></Error>", false],
      [404, "<html>not here</html>", false],
      [202, "", false],
      [303, "", false],
      [403, "<Error><Code>AccessDenied</Code></Error>", false],
      [500, "", false],
    ];
    fake.state.headers = { location: "/fake/elsewhere" };
    for (const [status, body, gone] of answers) {
      Object.assign(fake.state, { status, body });
      const outcome = await deleteObject(
        "attachments/a b+ç",
        AbortSignal.timeout(60_000),
      ).then(
        () => true,
        () => false,
      );
      expect({ status, body, gone: outcome }).toEqual({ status, body, gone });
    }
    expect(new Set(fake.deletes)).toEqual(new Set(["attachments/a b+ç"]));
  });

  test("the job: with a file refused the rows stay and nothing is settled, in both passes, until the bucket lets it go", async () => {
    const keys = keysNamed(30);
    const { orgId, requestId } = await dueDeletion(keys);
    const other = await organization("outra");
    fake.objects.add("attachments/outra");
    const stuck = keys[2] as string;
    fake.refused.add(stuck);
    await ticks(6, NOW);
    expect([...fake.objects].sort()).toEqual(
      ["attachments/outra", stuck].sort(),
    );
    let request = await read(requestId);
    expect(request.executedAt).toBeNull();
    expect(await prisma.attachment.count({ where: { orgId } })).toBe(30);
    const job = await jobOf(requestId);
    expect(job.status).toBe("PENDING");
    expect(job.attempts).toBe(0);
    expect(job.runAt).toEqual(
      new Date(NOW.getTime() + DELETION_OBJECTS_RETRY_MS),
    );
    // NOTE: many refusals later it is still tried.
    await ticks(8, new Date(NOW.getTime() + HOUR), HOUR);
    expect((await jobOf(requestId)).status).toBe("PENDING");

    fake.refused.clear();
    const later = new Date(NOW.getTime() + DAY);
    await ticks(6, later);
    request = await read(requestId);
    expect(request.executedAt).toEqual(later);
    expect(await prisma.organization.count({ where: { id: orgId } })).toBe(0);

    // NOTE: a PUT that was still streaming left one of them again, and the bucket holds it.
    fake.objects.add(stuck);
    fake.refused.add(stuck);
    const second = new Date(later.getTime() + 2 * DAY);
    await ticks(3, second);
    request = await read(requestId);
    expect(request.objectsDeletedAt).toBeNull();
    expect(request.objectKeys.length).toBe(30);
    expect(request.objectKeys.at(-1)).toBe(stuck);
    expect((await jobOf(requestId, DELETION_OBJECTS_KIND)).status).toBe(
      "PENDING",
    );
    fake.refused.clear();
    await ticks(3, new Date(second.getTime() + HOUR));
    request = await read(requestId);
    expect(request.objectsDeletedAt).not.toBeNull();
    expect(request.objectKeys).toEqual([]);
    expect([...fake.objects]).toEqual(["attachments/outra"]);
    expect(
      await prisma.organization.count({ where: { id: other.orgId } }),
    ).toBe(1);
  });

  test("the job: a statement the database always refuses ends DEAD with its error, and a retry carries the deletion on", async () => {
    const { user, orgId, requestId } = await dueDeletion(keysNamed(2));
    await refuseRows("42501");
    await ticks(4, NOW);
    let job = await jobOf(requestId);
    expect(job.status).toBe("PENDING");
    expect(job.attempts).toBe(1);
    expect(job.lastError).toContain("refused by the test");
    await ticks(8, new Date(NOW.getTime() + HOUR), HOUR);
    job = await jobOf(requestId);
    expect(job.status).toBe("DEAD");
    expect(job.attempts).toBe(job.maxAttempts);
    expect(job.lastError).toContain("refused by the test");
    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
    });
    expect(org.deletedAt).not.toBeNull();
    expect((await read(requestId)).executedAt).toBeNull();
    expect(await systemPrisma.job.count({ where: { orgId } })).toBe(1);

    await dropFailingTrigger();
    const fixed = new Date(NOW.getTime() + DAY);
    await retryJob(job.id, { id: null, via: "WEB", orgId: 1n }, { now: fixed });
    await ticks(3, fixed);
    expect((await jobOf(requestId)).status).toBe("DONE");
    expect((await read(requestId)).executedAt).toEqual(fixed);
    expect(await prisma.organization.count({ where: { id: orgId } })).toBe(0);
    expect(await prisma.user.count({ where: { id: user.id } })).toBe(1);
  });

  for (const code of ["40P01", "40001", "55P03", "57P01"])
    test(`the job: a passing trouble of the database (${code}) never spends the attempts`, async () => {
      const { requestId } = await dueDeletion(keysNamed(2));
      await refuseRows(code);
      await ticks(4, NOW);
      let job = await jobOf(requestId);
      expect(job.status).toBe("PENDING");
      expect(job.attempts).toBe(0);
      expect(job.runAt).toEqual(
        new Date(NOW.getTime() + DELETION_OBJECTS_RETRY_MS),
      );
      await ticks(8, new Date(NOW.getTime() + HOUR), HOUR);
      job = await jobOf(requestId);
      expect(job.status).toBe("PENDING");
      expect(job.attempts).toBe(0);
      await dropFailingTrigger();
      await ticks(2, new Date(NOW.getTime() + DAY));
      expect((await read(requestId)).executedAt).not.toBeNull();
    });

  test("the job: the database going away at the COMMIT of a batch never spends the attempts", async () => {
    const { requestId } = await dueDeletion(keysNamed(2));
    // NOTE: a deferred trigger runs inside the COMMIT, and this one ends its own connection there.
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION test_900_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); PERFORM pg_sleep(5); RETURN NULL; END $$`);
    await prisma.$executeRawUnsafe(`
      CREATE CONSTRAINT TRIGGER test_900_refuse AFTER DELETE ON "jobs"
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (OLD.org_id IS NOT NULL) EXECUTE FUNCTION test_900_refuse()`);
    await ticks(8, NOW, HOUR);
    const job = await jobOf(requestId);
    expect(job.status).toBe("PENDING");
    expect(job.attempts).toBe(0);
    expect((await read(requestId)).executedAt).toBeNull();
    await dropFailingTrigger();
    // NOTE: the pool can still hand the first run a connection that was ended above, and the job then asks for five
    // more minutes: the clock moves between runs.
    await ticks(4, new Date(NOW.getTime() + DAY), HOUR);
    expect((await read(requestId)).executedAt).not.toBeNull();
  });

  test("the job: the second pass over the files fails for good the same way, with the files still on the request", async () => {
    const { requestId } = await dueDeletion(keysNamed(2));
    await ticks(6, NOW);
    expect((await read(requestId)).executedAt).toEqual(NOW);
    await failingTrigger("deletion_requests", "UPDATE", "42501");
    await ticks(8, new Date(NOW.getTime() + 2 * DAY), HOUR);
    const job = await jobOf(requestId, DELETION_OBJECTS_KIND);
    expect(job.status).toBe("DEAD");
    expect(job.lastError).toContain("refused by the test");
    const held = await read(requestId);
    expect(held.objectKeys.length).toBe(2);
    expect(held.objectsDeletedAt).toBeNull();
    await dropFailingTrigger();
    const fixed = new Date(NOW.getTime() + 5 * DAY);
    await retryJob(job.id, { id: null, via: "WEB", orgId: 1n }, { now: fixed });
    await ticks(2, fixed);
    expect((await read(requestId)).objectsDeletedAt).toEqual(fixed);
  });

  test("the job: a bucket that refuses to abort an export's upload is waited for, its row kept", async () => {
    const { user, orgId, requestId } = await dueDeletion([]);
    const [row] = await prisma.$queryRaw<Array<{ uuid: string }>>`
      INSERT INTO exports (org_id, scope, requested_by_id, person_id, status, staging, checkpoint, updated_at)
      VALUES (${orgId}, 'organization', ${user.id}, null, 'FAILED', '{"backend":"bucket"}'::jsonb,
        '{"multipart":{"uploadId":"u1","parts":[]}}'::jsonb, now())
      RETURNING uuid::text AS uuid`;
    fake.objects.add(`exports/${row?.uuid}/staging/a/tasks.jsonl`);
    // NOTE: the listing and the first pass go through; the bucket goes down before the rows.
    while ((await read(requestId)).objectsDone < 2) await ticks(1, NOW);
    expect(fake.objects.size).toBe(0);
    fake.state.down = true;
    await ticks(8, new Date(NOW.getTime() + HOUR), HOUR);
    const job = await jobOf(requestId);
    expect(job.status).toBe("PENDING");
    expect(job.attempts).toBe(0);
    expect(await systemPrisma.export.count({ where: { orgId } })).toBe(1);
    fake.state.down = false;
    await ticks(4, new Date(NOW.getTime() + DAY));
    expect((await read(requestId)).executedAt).not.toBeNull();
  });

  test("the job: an export's file this server cannot remove shows as a failed job, even with the bucket refusing too", async () => {
    const { user, orgId, requestId } = await dueDeletion([]);
    await prisma.$executeRaw`
      INSERT INTO exports (org_id, scope, requested_by_id, person_id, status, staging, checkpoint, updated_at)
      VALUES (${orgId}, 'organization', ${user.id}, null, 'FAILED', '{"backend":"bucket"}'::jsonb,
        '{"multipart":{"uploadId":"u1","parts":[]}}'::jsonb, now())`;
    while ((await read(requestId)).objectsDone < 2) await ticks(1, NOW);
    fake.state.down = true;
    const dir = config.exports.dir;
    // NOTE: a file where the directory should be: removing anything under it is refused (ENOTDIR).
    config.exports.dir = import.meta.path;
    try {
      await ticks(8, new Date(NOW.getTime() + HOUR), HOUR);
    } finally {
      config.exports.dir = dir;
    }
    const job = await jobOf(requestId);
    expect(job.status).toBe("DEAD");
    expect(job.lastError).toContain("ENOTDIR");
    expect(await systemPrisma.export.count({ where: { orgId } })).toBe(1);
    expect((await read(requestId)).executedAt).toBeNull();
  });
});
