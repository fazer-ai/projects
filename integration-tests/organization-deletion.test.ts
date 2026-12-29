import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { createGoogleUser } from "@/api/features/auth/auth.service";
import { bucketOf } from "@/api/features/deletion/deletion.rules";
import { backgroundSettled } from "@/api/lib/background";
import { clearMailOutbox, mailOutbox } from "@/api/lib/mail";
import systemPrisma from "@/api/lib/system-prisma";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { installNativeAbortSignal } from "@/tests/utils/native-abort-signal";
import {
  bucket,
  bucketUp,
  failingBucket,
  objectExists,
  uploadFile,
} from "./helpers/attachments";
import { postTaskComment } from "./helpers/collaboration";
import { callTool } from "./helpers/mcp";
import { dropOtherOrganizations } from "./helpers/organizations";
import {
  api,
  json,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  createLabel,
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#885 (docs/deletion.md). The scheduled deletion of an organization: asked by
// an owner, refused to an admin and a member, cancelled by a button, carried out by the job at the due
// date with the clock driven by hand (`runTickOnce({ now })`), and after it nothing of the
// organization is left in any table that names it, nor in the bucket, while what the law keeps (the
// access records) and the other organizations stay as they were.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const {
  PURGED_TABLES,
  KEPT_TABLES,
  purgeOrganization,
  deleteDeletedObjects,
  deleteKeysFrom,
  deleteRowBatches,
  DELETION_WARNING_RETRY_MS,
} = await import("@/api/features/deletion/organization-deletion.jobs");
const { ORGANIZATION_DELETION_NOTICE_KIND, runOwnerNotice } = await import(
  "@/api/features/deletion/organization-deletion.notices"
);
const { liveAgent } = await import("@/api/features/mcp/oauth/tokens");
const { deliverPush } = await import(
  "@/api/features/notifications/push/push.service"
);
const { executeAccountDeletion } = await import(
  "@/api/features/deletion/account-deletion.jobs"
);
const { listDeletionRequests } = await import(
  "@/api/features/deletion/organization-deletion.service"
);
const { runInOrganization } = await import("@/api/lib/org-context");
const runInOrg = <T>(orgId: bigint, fn: () => Promise<T>) =>
  runInOrganization(orgId, null, fn);
const { dispatchBatch } = await import(
  "@/api/features/notifications/notifications.dispatcher"
);

const DAY = 24 * 60 * 60_000;
// NOTE: a purge is a transaction or more per table: on a busy machine the whole of it, run a few times
// over, outlives the 30 s every test of the suite gets.
const PURGE_TEST_TIMEOUT_MS = 120_000;

// NOTE: the owners' e-mails are a job each (`organization-deletion.notices.test.ts`): what was sent once
// the pending ones ran, apart from the rest of the queue, whose clock each test drives.
async function sent() {
  await backgroundSettled();
  for (const job of await prisma.job.findMany({
    where: { kind: ORGANIZATION_DELETION_NOTICE_KIND, status: "PENDING" },
  })) {
    await runOwnerNotice(job as never, { now: new Date() });
    await prisma.job.delete({ where: { id: job.id } });
  }
  return mailOutbox;
}
const original = { organizationsMode: config.organizationsMode };

type Person = Awaited<ReturnType<typeof createGoogleUser>>;

async function signUp(email: string, slug: string) {
  const user = await createGoogleUser({
    googleId: `google-${email}`,
    email,
    name: email.split("@")[0] as string,
  });
  const membership = await prisma.organizationMember.findFirstOrThrow({
    where: { userId: user.id },
    select: { orgId: true },
  });
  await prisma.organization.update({
    where: { id: membership.orgId },
    data: { slug, name: `Org ${slug}` },
  });
  return { user, orgId: membership.orgId };
}

async function headersFor(user: Person, slug: string) {
  return withCookie(await sessionCookieFor(user, "google"), {
    "X-Organization": slug,
    "X-Organization-Id": `${slug}:`,
  });
}

async function join(orgId: bigint, user: Person, role: "admin" | "member") {
  await prisma.organizationMember.create({
    data: { orgId, userId: user.id, role },
  });
}

async function mintKey(headers: Record<string, string>, scopes: string[]) {
  const agents = await okJson<{
    data: Array<{ id: string; isDefault: boolean }>;
  }>(await api("/api/v1/agents", { headers }));
  const agentId = agents.data.find((a) => a.isDefault)?.id as string;
  return okJson<{ token: string }>(
    await json(
      `/api/v1/agents/${agentId}/api-keys`,
      "POST",
      {
        name: scopes.join("-"),
        scopes,
        expiresAt: new Date(Date.now() + 2 * DAY).toISOString(),
      },
      headers,
    ),
    201,
  );
}

// NOTE: the wire carries a task's number in its organization; a raw insert needs the row's id.
async function taskRowId(orgId: bigint, number: string): Promise<bigint> {
  const row = await prisma.task.findFirstOrThrow({
    where: { orgId, number: BigInt(number) },
    select: { id: true },
  });
  return row.id;
}

const deletion = (headers: Record<string, string>) =>
  api("/api/v1/organization/deletion", { headers });
const schedule = (headers: Record<string, string>, confirm: string) =>
  json("/api/v1/organization/deletion", "POST", { confirm }, headers);
const cancel = (headers: Record<string, string>) =>
  api("/api/v1/organization/deletion", { method: "DELETE", headers });

async function rowsOf(orgId: bigint): Promise<Record<string, number>> {
  const tables = await prisma.$queryRaw<Array<{ relname: string }>>`
    SELECT c.relname FROM pg_class c
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    ORDER BY c.relname`;
  const counts: Record<string, number> = {};
  for (const { relname } of tables) {
    const [row] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM "${relname}" WHERE org_id = $1`,
      orgId,
    );
    counts[relname] = row?.n ?? 0;
  }
  return counts;
}

// NOTE: an organization with one of nearly everything, written through the app by its owner.
async function fill(headers: Record<string, string>, other: Person) {
  const project = await createProject(headers, { title: "Projeto B" });
  const label = await createLabel(headers, { title: "urgente" });
  const task = await createTask(headers, {
    title: "Tarefa B",
    projectId: project.id,
    labelIds: [label.id],
    assigneeIds: [other.id.toString()],
    dueAt: "2026-12-20",
  });
  const second = await createTask(headers, {
    title: "Outra B",
    projectId: project.id,
  });
  await okJson(
    await json(
      `/api/v1/tasks/${task.id}/recurrence`,
      "PUT",
      { spec: "weekly:seg" },
      headers,
    ),
  );
  await okJson(
    await postTaskComment(headers, task.id, { body: "um comentário" }),
    201,
  );
  await okJson(
    await json(
      `/api/v1/tasks/${task.id}/links`,
      "POST",
      { kind: "BLOCKS", toTaskId: second.id },
      headers,
    ),
    201,
  );
  await okJson(
    await json(
      `/api/v1/tasks/${task.id}/reminders`,
      "POST",
      { remindAt: new Date(Date.now() + DAY).toISOString() },
      headers,
    ),
    201,
  );
  await okJson(
    await json("/api/v1/saved-views", "POST", { name: "Minha visão" }, headers),
    201,
  );
  const attachment = bucketUp
    ? await uploadFile(headers, task.id, {
        fileName: "nota.txt",
        contentType: "text/plain",
        bytes: "segredo da organização B",
      })
    : null;
  return { project, task, attachment };
}

describeIntegration("scheduled organization deletion", () => {
  let restoreAbortSignal: () => void;
  beforeAll(async () => {
    restoreAbortSignal = installNativeAbortSignal();
    await snapshotSeedStatuses();
    registerAppJobs();
  });
  beforeEach(async () => {
    config.organizationsMode = "multi";
    await backgroundSettled();
    clearMailOutbox();
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
  });
  afterEach(async () => {
    config.organizationsMode = original.organizationsMode;
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });
  afterAll(() => {
    restoreAbortSignal();
    config.organizationsMode = original.organizationsMode;
  });

  test("every table that names an organization is purged or kept on purpose", async () => {
    const tables = await prisma.$queryRaw<Array<{ relname: string }>>`
      SELECT c.relname FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`;
    const known = new Set<string>([...PURGED_TABLES, ...KEPT_TABLES]);
    expect(tables.map((t) => t.relname).filter((t) => !known.has(t))).toEqual(
      [],
    );
  });

  test("an owner schedules, every member sees the date, the owners are e-mailed; an admin and a member are refused", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const bia = await createGoogleUser({
      googleId: "google-bia",
      email: "bia@example.com",
      name: "Bia",
    });
    const caio = await createGoogleUser({
      googleId: "google-caio",
      email: "caio@example.com",
      name: "Caio",
    });
    await join(orgId, bia, "admin");
    await join(orgId, caio, "member");
    const asAna = await headersFor(ana, "time-b");
    const asBia = await headersFor(bia, "time-b");
    const asCaio = await headersFor(caio, "time-b");

    expect((await schedule(asBia, "time-b")).status).toBe(403);
    expect((await schedule(asCaio, "time-b")).status).toBe(403);
    expect((await schedule(asAna, "outra-coisa")).status).toBe(422);
    expect(await sent()).toHaveLength(0);

    const before = Date.now();
    const res = await schedule(asAna, " Time-B ");
    expect(res.status).toBe(201);
    const { deletion: created } = (await res.json()) as {
      deletion: { dueAt: string; requestedBy: { handle: string } };
    };
    const due = new Date(created.dueAt).getTime();
    expect(due - before).toBeGreaterThanOrEqual(30 * DAY - 1000);
    expect(due - before).toBeLessThan(30 * DAY + 60_000);
    expect(created.requestedBy.handle).toBe(ana.handle);

    const seen = (await (await deletion(asCaio)).json()) as {
      deletion: { dueAt: string } | null;
      canManage: boolean;
    };
    expect(seen.deletion?.dueAt).toBe(created.dueAt);
    expect(seen.canManage).toBe(false);

    expect((await sent()).map((m) => m.to)).toEqual(["ana@example.com"]);
    const duplicate = await schedule(asAna, "time-b");
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { code: string }).code).toBe(
      "organization_deletion_scheduled",
    );
    expect((await cancel(asBia)).status).toBe(403);
  });

  test("organization 1 cannot be deleted, even in multi mode by its owner", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-b");
    const first = await prisma.organization.findUniqueOrThrow({
      where: { id: 1n },
      select: { slug: true },
    });
    await prisma.organizationMember.upsert({
      where: { orgId_userId: { orgId: 1n, userId: ana.id } },
      create: { orgId: 1n, userId: ana.id, role: "owner" },
      update: { role: "owner" },
    });
    const asAnaInFirst = await headersFor(ana, first.slug);
    const res = await schedule(asAnaInFirst, first.slug);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe(
      "organization_deletion_unavailable",
    );
    expect(await prisma.deletionRequest.count({ where: { orgId: 1n } })).toBe(
      0,
    );
  });

  test("organization 1 and the single mode cannot be deleted here", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    config.organizationsMode = "single";
    expect((await schedule(asAna, "time-b")).status).toBe(409);
    const view = (await (await deletion(asAna)).json()) as {
      available: boolean;
    };
    expect(view.available).toBe(false);
  });

  test("a cancelled request runs nothing, even when its job is due", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    await createProject(asAna, { title: "fica" });
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const request = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });
    await sent();
    clearMailOutbox();
    expect((await cancel(asAna)).status).toBe(204);
    expect((await sent()).map((m) => m.to)).toEqual(["ana@example.com"]);
    expect(
      await prisma.job.count({
        where: { dedupeKey: `request:${request.id}`, status: "PENDING" },
      }),
    ).toBe(0);
    const later = new Date(request.dueAt.getTime() + DAY);
    expect(await purgeOrganization(request.id, orgId, later)).toEqual({
      kind: "skipped",
      reason: "settled",
    });
    await runTickOnce({ now: later, batch: 1 });
    expect(await prisma.organization.count({ where: { id: orgId } })).toBe(1);
    expect(await prisma.project.count({ where: { orgId } })).toBeGreaterThan(0);
    expect((await cancel(asAna)).status).toBe(404);
    expect((await (await deletion(asAna)).json()).deletion).toBeNull();
  });

  test(
    "the job waits for the due date, warns a week before, and then deletes every row and file of the organization",
    async () => {
      const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
      const { orgId: otherOrg, user: dora } = await signUp(
        "dora@example.com",
        "time-a",
      );
      const bia = await createGoogleUser({
        googleId: "google-bia",
        email: "bia@example.com",
        name: "Bia",
      });
      await join(orgId, bia, "member");
      const asAna = await headersFor(ana, "time-b");
      const { attachment } = await fill(asAna, bia);
      await createProject(await headersFor(dora, "time-a"), { title: "de A" });
      const files = attachment
        ? await prisma.attachment.findMany({
            where: { orgId },
            select: { storageKey: true, uploadKey: true },
          })
        : [];
      const keys = files.map((a) => a.storageKey);
      // NOTE: the key the browser was allowed to PUT to, which a late upload writes, apart from the
      // published copy.
      const uploadKeys = files.flatMap((a) =>
        a.uploadKey ? [a.uploadKey] : [],
      );
      expect(uploadKeys.length).toBe(keys.length);
      for (const key of keys) expect(await objectExists(key)).toBe(true);
      await prisma.accessRecord.create({
        data: {
          userId: ana.id,
          principal: "HUMAN",
          orgId,
          ip: "203.0.113.7",
          channel: "api",
        },
      });
      const otherBefore = await rowsOf(otherOrg);
      // NOTE: the world is what the assertion after the purge is worth: each of these held a row.
      const filled = await rowsOf(orgId);
      for (const table of [
        "projects",
        "tasks",
        "labels",
        "task_labels",
        "task_assignees",
        "task_recurrences",
        "comments",
        "entity_links",
        "entity_subscriptions",
        "reminders",
        "saved_views",
        "activities",
        "organization_members",
        "task_workflows",
        "task_statuses",
        ...(bucketUp ? ["attachments"] : []),
      ])
        expect({ table, rows: filled[table] ?? 0 }).not.toEqual({
          table,
          rows: 0,
        });

      expect((await schedule(asAna, "time-b")).status).toBe(201);
      const request = await prisma.deletionRequest.findFirstOrThrow({
        where: { orgId },
      });
      const due = request.dueAt.getTime();
      await backgroundSettled();
      clearMailOutbox();

      // NOTE: fazer-ai/projects#979. Scheduling asks every member, the owner who scheduled included, to
      // export their own Pessoal, sent at once by its jobs (the fan-out, then one e-mail per person); the
      // owners' warning still waits for the week before.
      for (let round = 0; round < 6; round++)
        await runTickOnce({ now: new Date(), batch: 1 });
      const asked = (await sent()).map((m) => m.to);
      expect(asked).toContain("ana@example.com");
      expect(asked).toContain("bia@example.com");
      clearMailOutbox();

      await runTickOnce({ now: new Date(due - 8 * DAY), batch: 1 });
      expect(await sent()).toHaveLength(0);
      await runTickOnce({ now: new Date(due - 7 * DAY + 1000), batch: 1 });
      expect((await sent()).map((m) => m.to)).toEqual(["ana@example.com"]);
      await runTickOnce({ now: new Date(due - 6 * DAY), batch: 1 });
      expect(await sent()).toHaveLength(1);

      await runTickOnce({ now: new Date(due - DAY), batch: 1 });
      // NOTE: the job itself reads the due date again, whatever claimed it early.
      expect(
        await purgeOrganization(request.id, orgId, new Date(due - 1000)),
      ).toEqual({
        kind: "skipped",
        reason: "not_due",
      });
      expect(await prisma.organization.count({ where: { id: orgId } })).toBe(1);
      expect((await rowsOf(orgId)).tasks).toBe(2);

      // NOTE: the first run hides the organization, the next deletes its files, the last its rows, each
      // handing the rest to the next run at once, so every run fits in one claim of the queue.
      await runTickOnce({ now: new Date(due + 1000), batch: 1 });
      const hiddenOrg = await prisma.organization.findUniqueOrThrow({
        where: { id: orgId },
        select: { deletedAt: true },
      });
      expect(hiddenOrg.deletedAt).not.toBeNull();
      expect((await rowsOf(orgId)).tasks).toBe(2);
      for (const key of keys) expect(await objectExists(key)).toBe(true);
      if (keys.length > 0) {
        await runTickOnce({ now: new Date(due + 1000), batch: 1 });
        expect(await prisma.organization.count({ where: { id: orgId } })).toBe(
          1,
        );
        for (const key of keys) expect(await objectExists(key)).toBe(false);
      }
      await runTickOnce({ now: new Date(due + 1000), batch: 1 });
      const after = await rowsOf(orgId);
      const left = Object.entries(after).filter(
        ([table, n]) =>
          n > 0 && !(KEPT_TABLES as readonly string[]).includes(table),
      );
      expect(left).toEqual([]);
      expect(after.access_records).toBe(1);
      expect(await prisma.organization.count({ where: { id: orgId } })).toBe(0);
      expect(await rowsOf(otherOrg)).toEqual(otherBefore);
      expect(
        await prisma.user.count({ where: { id: { in: [ana.id, bia.id] } } }),
      ).toBe(2);
      expect(
        await prisma.organizationMember.count({ where: { userId: ana.id } }),
      ).toBe(0);

      const executed = await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(executed.executedAt).not.toBeNull();
      expect(executed.subjectSlug).toBe("time-b");

      if (keys.length > 0) {
        expect(executed.objectKeys.sort()).toEqual(
          expect.arrayContaining([...keys, ...uploadKeys].sort()),
        );
        await runTickOnce({ now: new Date(due + 2000), batch: 1 });
        for (const key of [...keys, ...uploadKeys])
          expect(await objectExists(key)).toBe(false);
        const first = await prisma.deletionRequest.findUniqueOrThrow({
          where: { id: request.id },
        });
        expect(first.objectsFirstDeletedAt).not.toBeNull();
        expect(first.objectsDeletedAt).toBeNull();
        // NOTE: a PUT that was still streaming lands after the first delete; the second one, a day
        // later, takes it too.
        const late = uploadKeys[0] as string;
        await bucket.write(late, "chegou depois");
        await runTickOnce({ now: new Date(due + DAY / 2), batch: 1 });
        expect(
          await deleteDeletedObjects(
            request.id,
            orgId,
            new Date(due + DAY / 2),
          ),
        ).toEqual({ done: false, runAt: new Date(due + 1000 + DAY) });
        expect(await objectExists(late)).toBe(true);
        await runTickOnce({ now: new Date(due + DAY + 3000), batch: 1 });
        expect(await objectExists(late)).toBe(false);
        const done = await prisma.deletionRequest.findUniqueOrThrow({
          where: { id: request.id },
        });
        expect(done.objectsDeletedAt).not.toBeNull();
        expect(done.objectKeys).toEqual([]);
      }
    },
    PURGE_TEST_TIMEOUT_MS,
  );

  test.skipIf(!bucketUp)(
    "a bucket that refuses holds the deletion with the organization hidden and its rows intact, and the next try finishes it",
    async () => {
      const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
      const bia = await createGoogleUser({
        googleId: "google-bia",
        email: "bia@example.com",
        name: "Bia",
      });
      await join(orgId, bia, "member");
      const asAna = await headersFor(ana, "time-b");
      await fill(asAna, bia);
      const key = await mintKey(asAna, ["read", "write"]);
      expect(
        (await api("/api/v1/organization", { headers: withBearer(key.token) }))
          .status,
      ).toBe(200);
      const keys = (
        await prisma.attachment.findMany({
          where: { orgId },
          select: { storageKey: true },
        })
      ).map((a) => a.storageKey);
      expect((await schedule(asAna, "time-b")).status).toBe(201);
      const request = await prisma.deletionRequest.findFirstOrThrow({
        where: { orgId },
      });
      const due = request.dueAt.getTime();

      await prisma.notification.create({
        data: {
          orgId,
          userId: bia.id,
          channel: "PUSH",
          kind: "mention",
          dedupeKey: "exclusao:push:PUSH",
        },
      });
      // NOTE: the jobs due before the purge (the reminder, the warning, and since fazer-ai/projects#979
      // the members' export request with its e-mails) run first, so each tick below claims the purge
      // alone. The request's e-mail jobs are enqueued by its fan-out, so the ticks go on until one claims
      // nothing, whatever the batch size.
      let drained = false;
      for (let round = 0; round < 20 && !drained; round++)
        drained =
          (await runTickOnce({ now: new Date(due - 1000) })).claimed === 0;
      expect(drained).toBe(true);
      // NOTE: the outage is a stand-in at another endpoint, which the request would take for another
      // bucket (and stop on that, not on the refusal): the stand-in is the bucket the request is bound
      // to while it is down, and the real one again after.
      const down = await failingBucket();
      const bind = (bucket: string | null) =>
        prisma.deletionRequest.update({
          where: { id: request.id },
          data: { objectsBucket: bucket },
        });
      try {
        await bind(bucketOf(config.attachments));
        await runTickOnce({ now: new Date(due + 1000), batch: 1 });
        await runTickOnce({ now: new Date(due + 1000), batch: 1 });
      } finally {
        await down.stop();
      }
      await bind(bucketOf(config.attachments));
      const listed = await listDeletionRequests();
      expect(
        listed.data.find((r) => r.id === request.id.toString())?.status,
      ).toBe("deleting");
      const hidden = await prisma.organization.findUniqueOrThrow({
        where: { id: orgId },
        select: { deletedAt: true },
      });
      expect(hidden.deletedAt).not.toBeNull();
      expect((await rowsOf(orgId)).tasks).toBe(2);
      for (const key of keys) expect(await objectExists(key)).toBe(true);
      expect((await deletion(asAna)).status).toBe(404);
      expect((await cancel(asAna)).status).toBe(404);
      expect(
        (await api("/api/v1/organization", { headers: withBearer(key.token) }))
          .status,
      ).toBe(401);
      // NOTE: no OAuth grant reopens it either: the agent counts as outside a hidden organization,
      // which every exchange, refresh and token check reads.
      const agent = await prisma.user.findFirstOrThrow({
        where: { ownerId: ana.id, kind: "AGENT" },
        select: { id: true },
      });
      // NOTE: read as the token checks read it, through the system client (the app client outside
      // the organization sees no membership at all, which would prove nothing).
      expect(await liveAgent(agent.id, orgId, systemPrisma)).toBeNull();
      // NOTE: a push not handed out yet is closed, so a delivery claimed before the hide sends nothing.
      const push = await prisma.notification.findUniqueOrThrow({
        where: { dedupeKey: "exclusao:push:PUSH" },
      });
      expect(push.sentAt).not.toBeNull();
      expect(push.error).toBe("organization_deleted");
      // NOTE: a key whose mint committed past the hide's revocation authenticates nobody either.
      await prisma.apiKey.updateMany({
        where: { orgId },
        data: { revokedAt: null },
      });
      expect(
        (await api("/api/v1/organization", { headers: withBearer(key.token) }))
          .status,
      ).toBe(401);
      const job = await prisma.job.findFirstOrThrow({
        where: {
          dedupeKey: `request:${request.id}`,
          kind: "organization_deletion",
        },
      });
      expect(job.status).toBe("PENDING");
      expect(job.runAt.getTime()).toBeGreaterThan(due + 1000);

      const retryAt = new Date(job.runAt.getTime() + 1000);
      await runTickOnce({ now: retryAt, batch: 1 });
      for (const key of keys) expect(await objectExists(key)).toBe(false);
      await runTickOnce({ now: retryAt, batch: 1 });
      expect(await prisma.organization.count({ where: { id: orgId } })).toBe(0);
    },
  );

  // NOTE: fazer-ai/projects#1633. Between the erasure of an account and the purge of the organization
  // that goes with it, cancelling would leave the organization with nobody in it.
  test("the operator cannot cancel the deletion of an organization with no owner left", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const { orgId: other } = await signUp("bia@example.com", "time-c");
    const operator = await createGoogleUser({
      googleId: "google-op",
      email: "op@example.com",
      name: "Operador",
    });
    await prisma.user.update({
      where: { id: operator.id },
      data: { role: "ADMIN" },
    });
    const asOperator = withCookie(
      await sessionCookieFor({ ...operator, role: "ADMIN" }),
    );
    const now = new Date();
    const request = await prisma.deletionRequest.create({
      data: {
        subject: "account",
        userId: ana.id,
        requestedById: ana.id,
        requestedVia: "web",
        locale: "en",
        requestedAt: now,
        dueAt: now,
      },
    });
    const outcome = await executeAccountDeletion(request.id, now);
    expect(outcome.kind).toBe("executed");
    const open = await prisma.deletionRequest.findFirstOrThrow({
      where: { subject: "organization", orgId },
    });
    const kept = await prisma.deletionRequest.create({
      data: {
        subject: "organization",
        orgId: other,
        subjectName: "Org time-c",
        subjectSlug: "time-c",
        requestedVia: "operator",
        operatorId: operator.id,
        reason: "ticket 9",
        locale: "en",
        requestedAt: now,
        dueAt: new Date(now.getTime() + 30 * DAY),
      },
    });
    const statuses = async () =>
      new Map(
        (await listDeletionRequests({ subject: "organization" })).data.map(
          (row) => [row.id, row.status],
        ),
      );
    expect(await statuses()).toEqual(
      new Map([
        [open.id.toString(), "deleting"],
        [kept.id.toString(), "scheduled"],
      ]),
    );
    const refused = await json(
      `/api/admin/deletions/${open.id}`,
      "DELETE",
      {},
      asOperator,
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "organization_without_owner",
    });
    expect(
      await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: open.id },
        select: { canceledAt: true, settledAt: true },
      }),
    ).toEqual({ canceledAt: null, settledAt: null });
    expect(
      (await json(`/api/admin/deletions/${kept.id}`, "DELETE", {}, asOperator))
        .status,
    ).toBe(204);
  });

  test("the operator schedules on the owner's behalf with a reason, lists it and cancels it", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const operator = await createGoogleUser({
      googleId: "google-op",
      email: "op@example.com",
      name: "Operador",
    });
    await prisma.user.update({
      where: { id: operator.id },
      data: { role: "ADMIN" },
    });
    const asOperator = withCookie(
      await sessionCookieFor({ ...operator, role: "ADMIN" }),
    );
    const asAna = await headersFor(ana, "time-b");

    const found = await okJson<{
      id: string;
      name: string;
      slug: string;
      members: number;
      available: boolean;
    }>(
      await api("/api/admin/deletions/organizations/Time-B", {
        headers: asOperator,
      }),
    );
    expect(found).toEqual({
      id: orgId.toString(),
      name: "Org time-b",
      slug: "time-b",
      members: 1,
      available: true,
    });
    expect(
      (
        await api("/api/admin/deletions/organizations/nao-existe", {
          headers: asOperator,
        })
      ).status,
    ).toBe(404);
    // NOTE: the pair the operator confirmed: once the address names another organization (or the
    // organization another address), nothing is scheduled.
    await prisma.organization.update({
      where: { id: orgId },
      data: { slug: "time-z" },
    });
    expect(
      (
        await json(
          "/api/admin/deletions/organizations",
          "POST",
          { slug: "time-b", orgId: found.id, reason: "pedido" },
          asOperator,
        )
      ).status,
    ).toBe(404);
    await prisma.organization.update({
      where: { id: orgId },
      data: { slug: "time-b" },
    });
    expect(
      (
        await json(
          "/api/admin/deletions/organizations",
          "POST",
          { slug: "time-b", orgId: found.id, reason: "   " },
          asOperator,
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await json(
          "/api/admin/deletions/organizations",
          "POST",
          { slug: "time-b", orgId: found.id, reason: "x" },
          asAna,
        )
      ).status,
    ).toBe(403);
    const res = await json(
      "/api/admin/deletions/organizations",
      "POST",
      {
        slug: "time-b",
        orgId: found.id,
        reason: "Pedido da Ana por e-mail em 20/11",
      },
      asOperator,
    );
    expect(res.status).toBe(201);
    expect((await sent()).map((m) => m.to)).toEqual(["ana@example.com"]);

    const row = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });
    expect(row.requestedVia).toBe("operator");
    expect(row.operatorId).toBe(operator.id);
    expect(row.requestedById).toBeNull();

    const list = await okJson<{
      data: Array<{
        id: string;
        status: string;
        operator: { handle: string } | null;
        reason: string;
      }>;
    }>(await api("/api/admin/deletions", { headers: asOperator }));
    expect(list.data[0]?.status).toBe("scheduled");
    expect(list.data[0]?.operator?.handle).toBe(operator.handle);

    const seen = (await (await deletion(asAna)).json()) as {
      deletion: { via: string; requestedBy: unknown };
    };
    expect(seen.deletion.via).toBe("operator");
    expect(seen.deletion.requestedBy).toBeNull();

    expect(
      (
        await api(`/api/admin/deletions/${row.id}`, {
          method: "DELETE",
          headers: asOperator,
        })
      ).status,
    ).toBe(204);
    const canceled = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(canceled.canceledById).toBe(operator.id);
    expect(canceled.canceledVia).toBe("operator");
  });

  // NOTE: fazer-ai/projects#887. A suspension and a scheduled deletion of the same organization live side
  // by side: the owners lose the cancel with every other door, the operator sees and settles both, and
  // a suspension never holds back a deletion that is due.
  test("a suspended organization keeps its scheduled deletion: the owner cannot reach it, the operator sees both, and the job still runs", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const operator = await createGoogleUser({
      googleId: "google-op",
      email: "op@example.com",
      name: "Operador",
    });
    await prisma.user.update({
      where: { id: operator.id },
      data: { role: "ADMIN" },
    });
    const asOperator = withCookie(
      await sessionCookieFor({ ...operator, role: "ADMIN" }),
    );
    const asAna = await headersFor(ana, "time-b");
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const request = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });

    expect(
      (
        await json(
          `/api/admin/organizations/${orgId}/suspension`,
          "POST",
          { reason: "abuso" },
          asOperator,
        )
      ).status,
    ).toBe(200);

    for (const res of [await deletion(asAna), await cancel(asAna)]) {
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code?: string }).code).toBe(
        "organization_suspended",
      );
    }
    expect(
      await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: request.id },
        select: { canceledAt: true },
      }),
    ).toEqual({ canceledAt: null });

    const { organizations } = await okJson<{
      organizations: Array<{
        id: string;
        suspension: { reason: string } | null;
      }>;
    }>(
      await api("/api/admin/organizations?search=time-b", {
        headers: asOperator,
      }),
    );
    expect(
      organizations.find((o) => o.id === orgId.toString())?.suspension?.reason,
    ).toBe("abuso");
    const deletions = await okJson<{
      data: Array<{ id: string; status: string }>;
    }>(await api("/api/admin/deletions", { headers: asOperator }));
    expect(
      deletions.data.find((d) => d.id === request.id.toString())?.status,
    ).toBe("scheduled");

    await backgroundSettled();
    // NOTE: the warning a week before runs first, then the hide, the files and the rows.
    for (let run = 0; run < 6; run += 1)
      await runTickOnce({
        now: new Date(request.dueAt.getTime() + 1000),
        batch: 1,
      });
    expect(await prisma.organization.count({ where: { id: orgId } })).toBe(0);
    expect(
      (
        await prisma.deletionRequest.findUniqueOrThrow({
          where: { id: request.id },
          select: { executedAt: true },
        })
      ).executedAt,
    ).not.toBeNull();
    // NOTE: the operator's record of the suspension outlives the organization.
    expect(
      await prisma.$queryRaw<Array<{ action: string }>>`
        SELECT "action" FROM "operator_audit" WHERE "org_id" = ${orgId}`,
    ).toEqual([{ action: "organization.suspended" }]);
    // NOTE: gone, it leaves the operator's list of organizations, and a reactivation finds nothing.
    const after = await okJson<{ organizations: Array<{ id: string }> }>(
      await api("/api/admin/organizations?search=time-b", {
        headers: asOperator,
      }),
    );
    expect(after.organizations.some((o) => o.id === orgId.toString())).toBe(
      false,
    );
    expect(
      (
        await api(`/api/admin/organizations/${orgId}/suspension`, {
          method: "DELETE",
          headers: asOperator,
        })
      ).status,
    ).toBe(404);
  });

  test("MCP: no tool schedules; an admin key of an owner cancels and a key without admin cannot", async () => {
    const { user: ana } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    const agents = await okJson<{
      data: Array<{ id: string; isDefault: boolean }>;
    }>(await api("/api/v1/agents", { headers: asAna }));
    const agentId = agents.data.find((a) => a.isDefault)?.id as string;
    const mint = async (scopes: string[]) =>
      okJson<{ token: string }>(
        await json(
          `/api/v1/agents/${agentId}/api-keys`,
          "POST",
          {
            name: scopes.join("-"),
            scopes,
            expiresAt: new Date(Date.now() + 2 * DAY).toISOString(),
          },
          asAna,
        ),
        201,
      );
    const admin = await mint(["read", "write", "admin"]);
    const writer = await mint(["read", "write"]);

    const tried = await callTool(
      admin.token,
      "organization_deletion_schedule",
      { confirmSlug: "time-b", confirm: true },
    ).then(
      (result) => result.isError === true,
      () => true,
    );
    expect(tried).toBe(true);
    expect(await prisma.deletionRequest.count()).toBe(0);
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const read = await callTool(writer.token, "organization_deletion_get", {});
    expect(
      (read.structuredContent as { scheduleUrl: string }).scheduleUrl,
    ).toEndWith("/time-b/settings/organization");
    const refused = await callTool(
      writer.token,
      "organization_deletion_cancel",
      {},
    );
    expect(refused.isError).toBe(true);
    const shown = (read.structuredContent as { deletion: { id: string } })
      .deletion.id;
    const stale = await callTool(admin.token, "organization_deletion_cancel", {
      requestId: "999999",
    });
    expect(stale.isError).toBe(true);
    const canceled = await callTool(
      admin.token,
      "organization_deletion_cancel",
      { requestId: shown },
    );
    expect(canceled.isError ?? false).toBe(false);
  });
  test("with the bucket turned off the job keeps the keys and waits, instead of taking it for an empty one", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    await createProject(asAna, { title: "fica" });
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const request = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });
    // NOTE: an attachment row written while the bucket was on.
    const task = await createTask(asAna, { title: "com anexo" });
    await prisma.$executeRaw`
      INSERT INTO attachments (org_id, task_id, uploaded_by_id, uploaded_via, file_name, content_type, size, storage_key, status, updated_at)
      VALUES (${orgId}, ${await taskRowId(orgId, task.id)}, ${ana.id}, 'WEB', 'x.txt', 'text/plain', 1, 'orgs/x/ficou.txt', 'PENDING', now())`;
    const saved = config.attachments;
    config.attachments = null;
    try {
      const due = new Date(request.dueAt.getTime() + 1000);
      expect((await purgeOrganization(request.id, orgId, due)).kind).toBe(
        "retry",
      );
      const outcome = await purgeOrganization(request.id, orgId, due);
      expect(outcome).toEqual({
        kind: "retry",
        runAt: new Date(due.getTime() + 5 * 60_000),
      });
      const held = await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(held.objectKeys).toContain("orgs/x/ficou.txt");
      expect(held.executedAt).toBeNull();
      expect(held.objectsDone).toBe(0);
      expect(await prisma.attachment.count({ where: { orgId } })).toBe(1);
    } finally {
      config.attachments = saved;
    }
  });

  test("a pass over the bucket that runs out of time keeps how far it got and goes on from there", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const request = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });
    const keys = Array.from({ length: 30 }, (_, i) => `orgs/x/k${i}.txt`);
    await prisma.deletionRequest.update({
      where: { id: request.id },
      data: { objectKeys: keys },
    });
    if (!bucketUp) {
      expect(
        await runInOrg(orgId, () =>
          deleteKeysFrom(request.id, "first", { budgetMs: 0 }),
        ),
      ).toBe("failed");
      return;
    }
    expect(
      await runInOrg(orgId, () =>
        deleteKeysFrom(request.id, "first", { budgetMs: 0 }),
      ),
    ).toBe("paused");
    const first = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: request.id },
    });
    expect(first.objectsDone).toBe(25);
    expect(
      await runInOrg(orgId, () =>
        deleteKeysFrom(request.id, "first", { budgetMs: 0 }),
      ),
    ).toBe("complete");
    const second = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: request.id },
    });
    expect(second.objectsDone).toBe(30);
    // NOTE: a stalled run of the other pass writes nothing. One whose position was taken over is
    // `organization-deletion.bucket.test.ts`.
    await prisma.deletionRequest.update({
      where: { id: request.id },
      data: { objectsDone: 0 },
    });
    expect(
      await runInOrg(orgId, () =>
        deleteKeysFrom(request.id, "second", { budgetMs: 0 }),
      ),
    ).toBe("paused");
    const untouched = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: request.id },
    });
    expect(untouched.objectsDone).toBe(0);
  });

  test.skipIf(!bucketUp)(
    "the second delete waits past the last moment an upload URL of the organization could write",
    async () => {
      const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
      const asAna = await headersFor(ana, "time-b");
      expect((await schedule(asAna, "time-b")).status).toBe(201);
      const request = await prisma.deletionRequest.findFirstOrThrow({
        where: { orgId },
      });
      const due = new Date(request.dueAt.getTime() + 1000);
      const writableUntil = new Date(due.getTime() + 2 * DAY);
      const task = await createTask(asAna, { title: "com anexo" });
      await prisma.$executeRaw`
        INSERT INTO attachments (org_id, task_id, uploaded_by_id, uploaded_via, file_name, content_type, size, storage_key, status, updated_at, writable_until)
        VALUES (${orgId}, ${await taskRowId(orgId, task.id)}, ${ana.id}, 'WEB', 'x.txt', 'text/plain', 1, 'orgs/x/tarde.txt', 'PENDING', now(), ${writableUntil})`;
      for (let run = 0; run < 3; run++)
        await purgeOrganization(request.id, orgId, due);
      const executed = await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(executed.executedAt).not.toBeNull();
      const secondAt = writableUntil.getTime() + 5 * 60_000 + DAY;
      expect(executed.objectsSecondPassAt?.getTime()).toBe(secondAt);
      expect(
        await deleteDeletedObjects(
          request.id,
          orgId,
          new Date(due.getTime() + DAY + 1000),
        ),
      ).toEqual({ done: false, runAt: new Date(secondAt) });
    },
  );

  test.skipIf(!bucketUp)(
    "an export's zip and every object of its staging go with the organization, even one written before its row said so",
    async () => {
      const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
      const asAna = await headersFor(ana, "time-b");
      expect((await schedule(asAna, "time-b")).status).toBe(201);
      const request = await prisma.deletionRequest.findFirstOrThrow({
        where: { orgId },
      });
      // NOTE: a READY export with its zip, and a failed one whose staging was uploaded but never
      // published on the row (`staging` null), the run lost before its fenced write.
      const [ready] = await prisma.$queryRaw<Array<{ uuid: string }>>`
        INSERT INTO exports (org_id, scope, requested_by_id, person_id, status, storage_key, expires_at, staging, updated_at)
        VALUES (${orgId}, 'personal', ${ana.id}, ${ana.id}, 'READY', 'x', now() + interval '7 days',
          '{"backend":"bucket","prefix":"p"}'::jsonb, now())
        RETURNING uuid::text AS uuid`;
      const [lost] = await prisma.$queryRaw<Array<{ uuid: string }>>`
        INSERT INTO exports (org_id, scope, requested_by_id, person_id, status, updated_at)
        VALUES (${orgId}, 'organization', ${ana.id}, null, 'FAILED', now())
        RETURNING uuid::text AS uuid`;
      if (!ready || !lost) throw new Error("no export rows");
      const objects = [
        `exports/${ready.uuid}.zip`,
        `exports/${ready.uuid}/staging/a/tasks.jsonl`,
        `exports/${lost.uuid}/staging/b/tasks.jsonl`,
        `exports/${lost.uuid}/staging/b/carry-3-x`,
      ];
      for (const key of objects)
        await bucket.write(key, "dados da organização");
      const due = new Date(request.dueAt.getTime() + 1000);
      let finished = await purgeOrganization(request.id, orgId, due);
      for (let run = 0; finished.kind === "retry" && run < 10; run++)
        finished = await purgeOrganization(request.id, orgId, due);
      expect(finished.kind).toBe("executed");
      expect(await systemPrisma.export.count({ where: { orgId } })).toBe(0);
      const executed = await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(executed.objectKeys).toEqual(
        expect.arrayContaining([
          `exports/${ready.uuid}.zip`,
          `exports/${ready.uuid}/`,
          `exports/${lost.uuid}/`,
        ]),
      );
      for (const key of objects) expect(await objectExists(key)).toBe(false);
    },
  );

  test("nothing about a hidden organization is dispatched, however late it was recorded", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    const task = await createTask(asAna, { title: "lembrar" });
    await dispatchBatch(new Date());
    await prisma.organization.update({
      where: { id: orgId },
      data: { deletedAt: new Date() },
    });
    const [late] = await prisma.$queryRaw<Array<{ id: bigint }>>`
      INSERT INTO activities (entity_type, entity_id, org_id, actor_id, actor_via, action, meta)
      VALUES ('TASK', ${await taskRowId(orgId, task.id)}, ${orgId}, NULL, 'SYSTEM', 'review.reminded',
        ${JSON.stringify({ notifyUserIds: [ana.id.toString()] })}::jsonb)
      RETURNING id`;
    await dispatchBatch(new Date());
    const row = await prisma.activity.findUniqueOrThrow({
      where: { id: late?.id as bigint },
      select: { dispatchedAt: true },
    });
    expect(row.dispatchedAt).toBeNull();
  });

  test("Idempotency-Key: a retried schedule replays after a cancel instead of scheduling again, and e-mails once", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    const withKey = { ...asAna, "Idempotency-Key": "agendar-1" };
    const first = await schedule(withKey, "time-b");
    expect(first.status).toBe(201);
    expect((await cancel(asAna)).status).toBe(204);
    await sent();
    clearMailOutbox();
    const retry = await schedule(withKey, "time-b");
    expect(retry.status).toBe(201);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(
      await prisma.deletionRequest.count({
        where: { orgId, canceledAt: null, executedAt: null },
      }),
    ).toBe(0);
    expect(await sent()).toHaveLength(0);

    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const cancelKey = { ...asAna, "Idempotency-Key": "cancelar-1" };
    expect((await cancel(cancelKey)).status).toBe(204);
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const again = await cancel(cancelKey);
    expect(again.status).toBe(204);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(
      await prisma.deletionRequest.count({
        where: { orgId, canceledAt: null, executedAt: null },
      }),
    ).toBe(1);
  });

  test("an owner's cancel of the request on screen never reaches a newer one", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const old = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });
    expect((await cancel(asAna)).status).toBe(204);
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const stale = await api(`/api/v1/organization/deletion?id=${old.id}`, {
      method: "DELETE",
      headers: asAna,
    });
    expect(stale.status).toBe(404);
    expect(
      await prisma.deletionRequest.count({
        where: { orgId, canceledAt: null, executedAt: null },
      }),
    ).toBe(1);
  });

  test("the operator's cancel acts on the request it names, never on a newer one", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const operator = await createGoogleUser({
      googleId: "google-op",
      email: "op@example.com",
      name: "Operador",
    });
    await prisma.user.update({
      where: { id: operator.id },
      data: { role: "ADMIN" },
    });
    const asOperator = withCookie(
      await sessionCookieFor({ ...operator, role: "ADMIN" }),
    );
    const asAna = await headersFor(ana, "time-b");
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const old = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });
    expect((await cancel(asAna)).status).toBe(204);
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    expect(
      (
        await api(`/api/admin/deletions/${old.id}`, {
          method: "DELETE",
          headers: asOperator,
        })
      ).status,
    ).toBe(404);
    expect(
      await prisma.deletionRequest.count({
        where: { orgId, canceledAt: null, executedAt: null },
      }),
    ).toBe(1);
  });

  // NOTE: fazer-ai/projects#1612.
  test("an open request names the organization as it is now, with what it was called when requested, and a settled one stays as requested", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    const { name } = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
    });
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const listed = async () => {
      const row = (await listDeletionRequests()).data[0];
      return { name: row?.name, slug: row?.slug, as: row?.requestedAs };
    };
    const change = (data: { name?: string; slug?: string }) =>
      prisma.organization.update({ where: { id: orgId }, data });
    const asked = { name, slug: "time-b" };
    expect(await listed()).toEqual({ ...asked, as: null });
    await change({ name: "Padaria Nova" });
    expect(await listed()).toEqual({
      name: "Padaria Nova",
      slug: "time-b",
      as: asked,
    });
    await change({ name, slug: "padaria-nova" });
    // NOTE: another organization takes the address the request was made with.
    await signUp("bia@example.com", "time-b");
    expect(await listed()).toEqual({ name, slug: "padaria-nova", as: asked });
    // NOTE: hidden for its purge, it is still an open request.
    await prisma.organization.update({
      where: { id: orgId },
      data: { deletedAt: new Date() },
    });
    expect(await listed()).toEqual({ name, slug: "padaria-nova", as: asked });
    await prisma.deletionRequest.updateMany({
      where: { orgId },
      data: { canceledAt: new Date(), settledAt: new Date() },
    });
    expect(await listed()).toEqual({ ...asked, as: null });
    // NOTE: and still does with another request of the same organization open.
    await prisma.organization.update({
      where: { id: orgId },
      data: { deletedAt: null },
    });
    const again = await headersFor(ana, "padaria-nova");
    expect((await schedule(again, "padaria-nova")).status).toBe(201);
    expect(
      (await listDeletionRequests()).data.map((r) => [
        r.status,
        r.slug,
        r.requestedAs,
      ]),
    ).toEqual([
      ["scheduled", "padaria-nova", null],
      ["canceled", "time-b", null],
    ]);
  });

  test("the operator's list pages the settled requests by when they were settled", async () => {
    const { orgId } = await signUp("ana@example.com", "time-b");
    const operator = await createGoogleUser({
      googleId: "google-op",
      email: "op@example.com",
      name: "Operador",
    });
    await prisma.user.update({
      where: { id: operator.id },
      data: { role: "ADMIN" },
    });
    const asOperator = withCookie(
      await sessionCookieFor({ ...operator, role: "ADMIN" }),
    );
    const now = Date.now();
    for (let i = 0; i < 51; i++) {
      const at = new Date(now - (i + 1) * 60_000);
      await prisma.$executeRaw`
        INSERT INTO deletion_requests
          (subject, org_id, subject_name, subject_slug, requested_via, requested_at, due_at, canceled_at, settled_at)
        VALUES ('organization', ${orgId}, 'Org', 'time-b', 'web', ${new Date(now - DAY - i * 1000)},
          ${new Date(now + 29 * DAY)}, ${at}, ${at})`;
    }
    type Page = {
      data: Array<{ id: string; canceledAt: string }>;
      total: number;
      page: number;
      totalPages: number;
    };
    // NOTE: fazer-ai/projects#957 (docs/pagination.md). Paged by number, 20 a page by default.
    const first = await okJson<Page>(
      await api("/api/admin/deletions", { headers: asOperator }),
    );
    expect(first.data).toHaveLength(20);
    expect([first.total, first.page, first.totalPages]).toEqual([51, 1, 3]);
    const pages = [first];
    for (const page of [2, 3])
      pages.push(
        await okJson<Page>(
          await api(`/api/admin/deletions?page=${page}`, {
            headers: asOperator,
          }),
        ),
      );
    expect(pages.map((p) => p.data.length)).toEqual([20, 20, 11]);
    const all = pages.flatMap((p) => p.data.map((r) => r.canceledAt));
    expect(all).toEqual([...all].sort().reverse());
    // NOTE: a deletion whose files are still pending stays listed past the 90 days.
    const old = new Date(now - 200 * DAY);
    const [pending] = await prisma.$queryRaw<Array<{ id: bigint }>>`
      INSERT INTO deletion_requests
        (subject, org_id, subject_name, subject_slug, requested_via, requested_at, due_at, executed_at, settled_at, object_keys)
      VALUES ('organization', ${orgId + 1000n}, 'Antiga', 'antiga', 'web', ${old}, ${old}, ${old}, ${old}, ARRAY['orgs/x/pendente.txt'])
      RETURNING id`;
    const listed = await okJson<Page>(
      await api("/api/admin/deletions?pageSize=100", { headers: asOperator }),
    );
    expect(listed.data.some((r) => r.id === pending?.id.toString())).toBe(true);
  });

  test("a requester who left is not shown, and the e-mails link to the organization's current address", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const bia = await createGoogleUser({
      googleId: "google-bia",
      email: "bia@example.com",
      name: "Bia",
    });
    await prisma.organizationMember.create({
      data: { orgId, userId: bia.id, role: "owner" },
    });
    const asAna = await headersFor(ana, "time-b");
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    await prisma.organizationMember.deleteMany({
      where: { orgId, userId: ana.id },
    });
    await prisma.organization.update({
      where: { id: orgId },
      data: { slug: "time-c" },
    });
    const asBia = await headersFor(bia, "time-c");
    const seen = (await (await deletion(asBia)).json()) as {
      deletion: { via: string; requestedBy: unknown };
    };
    expect(seen.deletion.via).toBe("web");
    expect(seen.deletion.requestedBy).toBeNull();
    await sent();
    clearMailOutbox();
    const publicUrl = config.publicUrl;
    config.publicUrl = "https://projetos.example.com/";
    try {
      expect((await cancel(asBia)).status).toBe(204);
      await sent();
    } finally {
      config.publicUrl = publicUrl;
    }
    const mail = (await sent()).find((m) => m.to === "bia@example.com");
    expect(mail?.html).toContain(
      "https://projetos.example.com/time-c/settings/organization",
    );
    expect(mail?.html).toContain("/time-c/settings/organization");
    expect(mail?.html).not.toContain("/time-b/settings/organization");
  });
  test("a warning no owner received, because the relay was never reached, is tried again until it goes out", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const request = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });
    const due = request.dueAt.getTime();
    await backgroundSettled();
    // NOTE: fazer-ai/projects#979. The request to export her own Pessoal, which scheduling sends Ana
    // too, goes out first, so every tick below claims the warning alone.
    let drained = false;
    for (let round = 0; round < 20 && !drained; round++)
      drained = (await runTickOnce({ now: new Date() })).claimed === 0;
    expect(drained).toBe(true);
    clearMailOutbox();
    const mail = { provider: config.mail.provider, smtp: config.mail.smtp };
    // NOTE: a port nothing listens on: the connection is refused before any session, which the
    // SMTP transport reports as retryable, so nothing can have been delivered.
    config.mail.provider = "smtp";
    config.mail.smtp = {
      ...mail.smtp,
      host: "127.0.0.1",
      port: 1,
      secure: false,
    };
    // NOTE: more failed runs than the queue's attempts: an outage that long must not end the job.
    try {
      for (let run = 0; run < 7; run++)
        await runTickOnce({
          now: new Date(due - 7 * DAY + 1000 + run * DELETION_WARNING_RETRY_MS),
          batch: 1,
        });
    } finally {
      config.mail.provider = mail.provider;
      config.mail.smtp = mail.smtp;
    }
    expect(
      (
        await prisma.deletionRequest.findUniqueOrThrow({
          where: { id: request.id },
        })
      ).warnedAt,
    ).toBeNull();
    await runTickOnce({ now: new Date(due - 6 * DAY), batch: 1 });
    expect((await sent()).map((m) => m.to)).toEqual(["ana@example.com"]);
    expect(
      (
        await prisma.deletionRequest.findUniqueOrThrow({
          where: { id: request.id },
        })
      ).warnedAt,
    ).not.toBeNull();
  });

  // NOTE: fazer-ai/projects#1103. The operator links reports across organizations, and the purge acts in
  // the one that goes, which does not see the others.
  test(
    "a report of another organization that followed one of this goes back to Triaged, and its reporter is told",
    async () => {
      const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
      const { user: bia, orgId: orgC } = await signUp(
        "bia@example.com",
        "time-c",
      );
      const file = (org: bigint, reporterId: bigint, original?: bigint) =>
        prisma.bugReport.create({
          data: {
            orgId: org,
            reporterId,
            source: "WEB",
            description: "Trava ao exportar",
            context: {},
            contentHash: crypto.randomUUID(),
            ...(original
              ? { status: "DUPLICATE" as const, duplicateOfId: original }
              : {}),
          },
        });
      const original = await file(orgId, ana.id);
      const inside = await file(orgId, ana.id);
      await file(orgId, ana.id, inside.id);
      const outside = await file(orgC, bia.id, original.id);
      expect(
        (await schedule(await headersFor(ana, "time-b"), "time-b")).status,
      ).toBe(201);
      const request = await prisma.deletionRequest.findFirstOrThrow({
        where: { orgId },
      });
      const due = new Date(request.dueAt.getTime() + 1000);
      let finished = await purgeOrganization(request.id, orgId, due);
      for (let run = 0; finished.kind === "retry" && run < 10; run++)
        finished = await purgeOrganization(request.id, orgId, due);
      expect(finished.kind).toBe("executed");
      expect(
        await prisma.bugReport.findMany({
          select: { id: true, status: true, duplicateOfId: true },
        }),
      ).toEqual([{ id: outside.id, status: "TRIAGED", duplicateOfId: null }]);
      const told = await prisma.notification.findMany({
        where: { kind: "bug_report_update" },
        select: { userId: true, orgId: true },
      });
      expect(told).toEqual([{ userId: bia.id, orgId: orgC }]);
    },
    PURGE_TEST_TIMEOUT_MS,
  );

  test(
    "the rows go a batch at a time, a reply before its root and a subproject before its parent",
    async () => {
      const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
      const asAna = await headersFor(ana, "time-b");
      const parent = await createProject(asAna, { title: "pai" });
      await createProject(asAna, { title: "filho", parentId: parent.id });
      const task = await createTask(asAna, {
        title: "conversa",
        projectId: parent.id,
      });
      const root = await okJson<{ id: string }>(
        await postTaskComment(asAna, task.id, { body: "raiz" }),
        201,
      );
      await okJson(
        await json(
          `/api/v1/comments/${root.id}/replies`,
          "POST",
          { body: "resposta" },
          asAna,
        ),
        201,
      );
      expect((await schedule(asAna, "time-b")).status).toBe(201);
      const request = await prisma.deletionRequest.findFirstOrThrow({
        where: { orgId },
      });
      const due = new Date(request.dueAt.getTime() + 1000);
      expect((await purgeOrganization(request.id, orgId, due)).kind).toBe(
        "retry",
      );
      // NOTE: an icon staged after the hide listed the keys is kept by the batch that deletes it.
      const pai = await prisma.project.findFirstOrThrow({
        where: { orgId, title: "pai" },
        select: { id: true },
      });
      const lateIcon = "00000000-0000-4000-8000-000000000885";
      let staged = false;
      let runs = 0;
      let result: Awaited<ReturnType<typeof deleteRowBatches>>;
      do {
        result = await runInOrg(orgId, () =>
          deleteRowBatches(request.id, orgId, due, 0),
        );
        runs++;
        if (bucketUp && !staged) {
          // NOTE: an icon staged while the batches run, after the hide listed the keys: a batch keeps
          // its renditions (the photo batch here; the project batch when it lands between the two,
          // which a test cannot place).
          await prisma.profilePhoto.create({
            data: {
              id: lateIcon,
              orgId,
              projectId: pai.id,
              storage: "BUCKET",
            },
          });
          staged = true;
        }
      } while (result === "paused" && runs < 500);
      // NOTE: the late icon needs a bucket to be deleted from; without one only the row order is
      // checked.
      expect(staged).toBe(bucketUp);
      if (bucketUp) {
        const kept = await prisma.deletionRequest.findUniqueOrThrow({
          where: { id: request.id },
          select: { objectKeys: true },
        });
        expect(kept.objectKeys.some((k) => k.includes(lateIcon))).toBe(true);
      }
      expect(result).toBe("complete");
      expect(runs).toBeGreaterThan(3);
      const left = await rowsOf(orgId);
      expect(left.comments).toBe(0);
      expect(left.projects).toBe(0);
      expect(left.tasks).toBe(0);
      // NOTE: the memberships wait for the last transaction: a batch could take the last owner.
      expect(left.organization_members).toBe(1);
      expect(await prisma.organization.count({ where: { id: orgId } })).toBe(1);
      // NOTE: the late icon's keys were never deleted once: the last transaction hands back to the
      // bucket pass before it settles anything.
      let finished = await purgeOrganization(request.id, orgId, due);
      if (bucketUp) {
        expect(finished.kind).toBe("retry");
        expect(await prisma.organization.count({ where: { id: orgId } })).toBe(
          1,
        );
      }
      for (let run = 0; finished.kind === "retry" && run < 5; run++)
        finished = await purgeOrganization(request.id, orgId, due);
      expect(finished.kind).toBe("executed");
      expect(await prisma.organization.count({ where: { id: orgId } })).toBe(0);
    },
    PURGE_TEST_TIMEOUT_MS,
  );

  test("a push claimed after the hide sends nothing, whenever it was written", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    await prisma.organization.update({
      where: { id: orgId },
      data: { deletedAt: new Date() },
    });
    const row = await prisma.notification.create({
      data: {
        orgId,
        userId: ana.id,
        channel: "PUSH",
        kind: "reminder",
        dedupeKey: "exclusao:tarde:PUSH",
      },
    });
    const saved = config.push;
    config.push = saved ?? {
      publicKey: "x",
      privateKey: "y",
      subject: "mailto:ops@example.test",
      endpointHosts: ["push.example.test"],
    };
    try {
      expect(
        await runInOrg(orgId, () => deliverPush(row.id, new Date())),
      ).toEqual({ skipped: "organization_deleted" });
    } finally {
      config.push = saved;
    }
  });
  test.skipIf(!bucketUp)(
    "a key that appears after the bucket pass sends the run back to it before anything is settled",
    async () => {
      const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
      const asAna = await headersFor(ana, "time-b");
      const task = await createTask(asAna, { title: "anexo tardio" });
      expect((await schedule(asAna, "time-b")).status).toBe(201);
      const request = await prisma.deletionRequest.findFirstOrThrow({
        where: { orgId },
      });
      const due = new Date(request.dueAt.getTime() + 1000);
      expect((await purgeOrganization(request.id, orgId, due)).kind).toBe(
        "retry",
      );
      // NOTE: a server write that had passed its check before the hide lands now.
      await prisma.$executeRaw`
        INSERT INTO attachments (org_id, task_id, uploaded_by_id, uploaded_via, file_name, content_type, size, storage_key, status, updated_at)
        VALUES (${orgId}, ${await taskRowId(orgId, task.id)}, ${ana.id}, 'WEB', 'x.txt', 'text/plain', 1, 'orgs/x/depois.txt', 'PENDING', now())`;
      expect(await purgeOrganization(request.id, orgId, due)).toEqual({
        kind: "retry",
        runAt: due,
      });
      expect(await prisma.organization.count({ where: { id: orgId } })).toBe(1);
      const held = await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(held.executedAt).toBeNull();
      expect(held.objectKeys).toContain("orgs/x/depois.txt");
      let finished = await purgeOrganization(request.id, orgId, due);
      for (let run = 0; finished.kind === "retry" && run < 5; run++)
        finished = await purgeOrganization(request.id, orgId, due);
      expect(finished.kind).toBe("executed");
    },
  );

  test("the hide commits on its own and the keys are listed after it, a page at a time, from where the last page stopped", async () => {
    const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
    const asAna = await headersFor(ana, "time-b");
    const task = await createTask(asAna, { title: "muitos anexos" });
    const taskId = await taskRowId(orgId, task.id);
    // NOTE: ids across a digit boundary, so a page sorted as text instead of as numbers (1000000000
    // before 999999998) would skip rows.
    for (let i = 0; i < 5; i++)
      await prisma.$executeRaw`
        INSERT INTO attachments (id, org_id, task_id, uploaded_by_id, uploaded_via, file_name, content_type, size, storage_key, upload_key, status, updated_at)
        VALUES (${999_999_998n + BigInt(i)}, ${orgId}, ${taskId}, ${ana.id}, 'WEB', 'x.txt', 'text/plain', 1, ${`orgs/x/a${i}.txt`}, ${i === 0 ? "orgs/x/up0.txt" : null}, 'PENDING', now())`;
    expect((await schedule(asAna, "time-b")).status).toBe(201);
    const request = await prisma.deletionRequest.findFirstOrThrow({
      where: { orgId },
    });
    const due = new Date(request.dueAt.getTime() + 1000);
    const small = { inventoryPage: 2, inventoryBudgetMs: 0 };
    // NOTE: one page per run here: the run that hides the organization commits it first and lists
    // only the first page of its files, so a listing longer than a transaction never undoes the hide.
    expect((await purgeOrganization(request.id, orgId, due, small)).kind).toBe(
      "retry",
    );
    const org = await prisma.organization.findUniqueOrThrow({
      where: { id: orgId },
    });
    expect(org.deletedAt).not.toBeNull();
    const first = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: request.id },
    });
    expect(first.objectKeys).toEqual([
      "orgs/x/a0.txt",
      "orgs/x/up0.txt",
      "orgs/x/a1.txt",
    ]);
    expect(first.objectsInventory).not.toBeNull();
    expect(first.objectsDone).toBe(0);
    // NOTE: each later run goes on from the page the last one stopped at, before any bucket pass or
    // row batch, and appends, so a position in the list never moves.
    for (let run = 0; run < 5; run++) {
      const step = await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      if (step.objectsInventory === null) break;
      expect(step.objectsDone).toBe(0);
      expect(await prisma.attachment.count({ where: { orgId } })).toBe(5);
      await purgeOrganization(request.id, orgId, due, small);
    }
    const listed = await prisma.deletionRequest.findUniqueOrThrow({
      where: { id: request.id },
    });
    expect(listed.objectsInventory).toBeNull();
    expect(listed.objectKeys).toEqual([
      "orgs/x/a0.txt",
      "orgs/x/up0.txt",
      "orgs/x/a1.txt",
      "orgs/x/a2.txt",
      "orgs/x/a3.txt",
      "orgs/x/a4.txt",
    ]);
  });

  test.skipIf(!bucketUp)(
    "a bucket changed in the middle of the purge stops it, with the files and rows kept, and the operator's list says why",
    async () => {
      const { user: ana, orgId } = await signUp("ana@example.com", "time-b");
      const asAna = await headersFor(ana, "time-b");
      const { attachment } = await fill(asAna, ana);
      expect((await schedule(asAna, "time-b")).status).toBe(201);
      const request = await prisma.deletionRequest.findFirstOrThrow({
        where: { orgId },
      });
      const stored = await prisma.attachment.findFirstOrThrow({
        where: { orgId, id: BigInt(attachment?.id as string) },
        select: { storageKey: true },
      });
      const due = new Date(request.dueAt.getTime() + 1000);
      const saved = config.attachments;
      if (!saved) throw new Error("bucketUp without config.attachments");
      expect((await purgeOrganization(request.id, orgId, due)).kind).toBe(
        "retry",
      );
      const hidden = await prisma.deletionRequest.findUniqueOrThrow({
        where: { id: request.id },
      });
      expect(hidden.objectsBucket).toBe(bucketOf(saved));
      // NOTE: the configuration now names another endpoint (one that resolves nowhere: the guard
      // refuses before any request). Deleting there would count as gone files still in the old bucket.
      const moved = { ...saved, endpoint: "http://bucket-moved.invalid:9000" };
      expect(moved.endpoint).not.toBe(saved.endpoint);
      config.attachments = moved;
      try {
        for (let run = 0; run < 3; run++)
          expect(await purgeOrganization(request.id, orgId, due)).toEqual({
            kind: "retry",
            runAt: new Date(due.getTime() + 5 * 60_000),
          });
        const held = await prisma.deletionRequest.findUniqueOrThrow({
          where: { id: request.id },
        });
        expect(held.objectsDone).toBe(0);
        expect(held.executedAt).toBeNull();
        expect(held.objectsBucket).toBe(bucketOf(saved));
        expect(await objectExists(stored.storageKey)).toBe(true);
        expect(await prisma.attachment.count({ where: { orgId } })).toBe(1);
        const list = await listDeletionRequests();
        const row = list.data.find((r) => r.id === request.id.toString());
        expect(row?.status).toBe("deleting");
        expect(row?.objectsBucketChanged).toEqual({
          stored: bucketOf(saved) as string,
          current: bucketOf(moved) as string,
        });
      } finally {
        config.attachments = saved;
      }
      // NOTE: with the configuration back on the bucket the files are in, the purge goes on.
      let finished = await purgeOrganization(request.id, orgId, due);
      for (let run = 0; finished.kind === "retry" && run < 5; run++)
        finished = await purgeOrganization(request.id, orgId, due);
      expect(finished.kind).toBe("executed");
      expect(await objectExists(stored.storageKey)).toBe(false);
    },
  );
});
