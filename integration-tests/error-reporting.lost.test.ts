import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noteStorageRefusal } from "@/api/features/attachments/storage-notices";
import { claimBatch, runJob } from "@/api/features/core/jobs/jobs.service";
import { notifyPerson } from "@/api/features/deletion/account-deletion.service";
import { backgroundSettled } from "@/api/lib/background";
import * as mail from "@/api/lib/mail";
import config from "@/config";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { cleanJobsBetweenTests } from "./helpers/jobs";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";

// NOTE: docs/error-reporting.md. What ends here with no retry and no DEAD job is one event, and what is
// tried again or refused to the person is none.

const { registerAppJobs } = await import("@/api/jobs");

const DAY = 24 * 60 * 60_000;
const soon = (ms = 1000) => new Date(Date.now() + ms);
const ADDRESS = "dona@example.com";

const undo: Array<() => unknown> = [];
function mailFails(retryable: boolean) {
  const spy = spyOn(mail, "sendMail").mockRejectedValue(
    new mail.MailDeliveryError(`refused: ${ADDRESS}`, "resend", retryable),
  );
  undo.push(() => spy.mockRestore());
  return () => spy.mockRestore();
}

const dona = () =>
  createHuman({ email: ADDRESS, handle: "dona", orgRole: "owner" });

async function run(
  kind: string,
  payload: Record<string, string>,
  { orgId = 1n as bigint | null, attempts = 0 } = {},
) {
  await prisma.job.deleteMany({});
  const { id } = await prisma.job.create({
    data: {
      kind,
      dedupeKey: "one",
      payload,
      orgId,
      attempts,
      maxAttempts: 5,
      runAt: soon(-1000),
    },
  });
  const events = await eventsOf(async () => {
    const [job] = await claimBatch(1, { now: soon(), kinds: [kind] });
    if (!job) throw new Error("nothing claimed");
    await runJob(job, { now: soon() });
  });
  expect(JSON.stringify(events)).not.toContain(ADDRESS);
  const after = await prisma.job.findUnique({ where: { id } });
  return { tags: events.map((event) => event.tags), status: after?.status };
}

async function trigger(table: string, body: string) {
  await prisma.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION test_1680() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN ${body} RETURN NEW; END $$`);
  await prisma.$executeRawUnsafe(
    `CREATE OR REPLACE TRIGGER test_1680 BEFORE UPDATE ON ${table}
     FOR EACH ROW EXECUTE FUNCTION test_1680()`,
  );
  undo.push(() =>
    prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS test_1680() CASCADE"),
  );
}
const refuse = "RAISE EXCEPTION 'refused by the test' USING ERRCODE = '22000';";

describeIntegration("error reporting: work that is lost", () => {
  cleanJobsBetweenTests();
  registerAppJobs();
  afterEach(async () => {
    for (const each of undo.splice(0).reverse()) await each();
    await prisma.$executeRaw`DELETE FROM imports`;
    await prisma.$executeRaw`DELETE FROM exports`;
    await prisma.$executeRaw`DELETE FROM personal_export_requests`;
    await prisma.$executeRaw`DELETE FROM deletion_requests`;
  });

  test("an export's ready e-mail and the request for a personal export are one event when refused for good", async () => {
    const person = await dona();
    const row = await prisma.export.create({
      data: {
        orgId: 1n,
        scope: "personal",
        requestedById: person.id,
        personId: person.id,
        status: "READY",
        storageKey: "exports/one.zip",
        size: 10n,
        expiresAt: soon(DAY),
      },
    });
    const request = await prisma.personalExportRequest.create({
      data: { orgId: 1n, requestedById: person.id },
    });
    const jobs = [
      ["export_ready_mail", { exportId: row.id.toString() }],
      [
        "personal_export_request_mail",
        { requestId: request.id.toString(), userId: person.id.toString() },
      ],
    ] as const;
    for (const [kind, payload] of jobs) {
      const works = mailFails(false);
      expect(await run(kind, payload)).toEqual({
        tags: [{ path: kind }],
        status: "DONE",
      });
      works();
      const later = mailFails(true);
      expect(await run(kind, payload)).toEqual({ tags: [], status: "PENDING" });
      later();
    }
  });

  test("an owner's notice refused for good is one event, and one to try again is none", async () => {
    const person = await dona();
    const row = await prisma.deletionRequest.create({
      data: {
        subject: "organization",
        orgId: 1n,
        subjectName: "Org",
        subjectSlug: "org",
        requestedById: person.id,
        requestedVia: "web",
        dueAt: soon(20 * DAY),
      },
    });
    const payload = {
      requestId: row.id.toString(),
      orgId: "1",
      ownerId: person.id.toString(),
      notice: "scheduled",
    };
    const kind = "organization_deletion_notice";
    mailFails(false);
    expect(await run(kind, payload, { orgId: null })).toEqual({
      tags: [{ path: kind }],
      status: "DONE",
    });
    mailFails(true);
    expect(await run(kind, payload, { orgId: null })).toEqual({
      tags: [],
      status: "PENDING",
    });
  });

  test("the e-mail of an account's deletion is one event when nothing sends it again", async () => {
    const person = await dona();
    const row = {
      id: 1n,
      userId: person.id,
      dueAt: soon(20 * DAY),
      locale: "pt-BR",
    };
    const tags = async (notice: "scheduled" | "canceled" | "warning") =>
      (await eventsOf(() => notifyPerson(row, notice))).map((e) => e.tags);
    const one = [{ path: "account deletion email" }];
    mailFails(true);
    expect(await tags("scheduled")).toEqual(one);
    expect(await tags("canceled")).toEqual(one);
    // NOTE: the warning's own job sends it again.
    expect(await tags("warning")).toEqual([]);
    mailFails(false);
    expect(await tags("warning")).toEqual(one);
  });

  test("a deletion's warning that cannot be prepared is one event each time it runs", async () => {
    // NOTE: an id no column holds: the read breaks, and the database is there.
    const broken = (10n ** 30n).toString();
    for (const [kind, payload] of [
      ["organization_deletion_warning", { requestId: broken, orgId: "1" }],
      ["account_deletion_warning", { requestId: broken, userId: "1" }],
    ] as const)
      expect(await run(kind, payload, { orgId: null })).toEqual({
        tags: [{ path: kind }],
        status: "PENDING",
      });
  });

  test("a storage notice that could not be queued is one event", async () => {
    const events = await eventsOf(async () => {
      noteStorageRefusal(10n ** 30n, { told: 0, used: 10n, allowed: 10n });
      await backgroundSettled();
    });
    expect(events.map((event) => event.tags)).toEqual([
      { path: "storage notice" },
    ]);
  });

  test("an import that breaks while the person waits for its plan is one event, and a refused archive is none", async () => {
    const dir = await mkdtemp(join(tmpdir(), "error-reporting-"));
    const before = { dir: config.exports.dir, attachments: config.attachments };
    config.exports.dir = dir;
    config.attachments = null;
    undo.push(async () => {
      config.exports.dir = before.dir;
      config.attachments = before.attachments;
      await rm(dir, { recursive: true, force: true });
    });
    const person = await dona();
    const headers = withCookie(await sessionCookieFor(person));
    const upload = async () => {
      const post = async (path: string, body: object) => {
        const res = await json(`/api/v1/imports${path}`, "POST", body, headers);
        expect(res.status).toBeLessThan(300);
        return (await res.json()) as { id: string; status: string };
      };
      const { id } = await post("", {
        source: "projects",
        input: { upload: true },
      });
      await post(`/${id}/upload/begin`, { size: 5 });
      const put = await api(`/api/v1/imports/${id}/upload`, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/zip" },
        body: "abcde",
      });
      expect(put.status).toBeLessThan(300);
      const run = await post(`/${id}/upload/complete`, {});
      expect(run.status).toBe("FAILED");
      await prisma.import.deleteMany({});
    };
    await Bun.write(join(dir, "exports/one.zip"), "abcde");
    const fromExport = async () => {
      const row = await prisma.export.create({
        data: {
          orgId: 1n,
          scope: "personal",
          requestedById: person.id,
          personId: person.id,
          status: "READY",
          storageKey: "exports/one.zip",
          size: 5n,
          expiresAt: soon(DAY),
        },
      });
      const res = await json(
        "/api/v1/imports",
        "POST",
        { source: "projects", input: { exportId: row.id.toString() } },
        headers,
      );
      expect(await res.json()).toMatchObject({ status: "FAILED" });
      await prisma.import.deleteMany({});
    };
    for (const start of [upload, fromExport])
      expect(await eventsOf(start)).toEqual([]);
    const service = await import("@/api/features/portability/imports.service");
    const spy = spyOn(service, "parseImport").mockImplementation(
      async (_org, id) => {
        await prisma.import.update({
          where: { id },
          data: { status: "FAILED" },
        });
        throw new Error("the plan broke: private-row");
      },
    );
    undo.push(() => spy.mockRestore());
    for (const start of [upload, fromExport]) {
      const events = await eventsOf(start);
      expect(events.map((event) => event.tags)).toEqual([
        { path: "import_parse" },
      ]);
    }
  });

  test("an export that fails for good is one event once it is written, and none when someone else ended it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "error-reporting-"));
    const before = { dir: config.exports.dir, attachments: config.attachments };
    // NOTE: a file where the folder should be, so the snapshot cannot be written.
    config.exports.dir = join(dir, "file");
    config.attachments = null;
    await Bun.write(config.exports.dir, "x");
    undo.push(async () => {
      config.exports.dir = before.dir;
      config.attachments = before.attachments;
      await rm(dir, { recursive: true, force: true });
    });
    const person = await dona();
    const build = async (attempts: number) => {
      await prisma.export.deleteMany({});
      const row = await prisma.export.create({
        data: {
          orgId: 1n,
          scope: "personal",
          requestedById: person.id,
          personId: person.id,
        },
      });
      const ended = await run(
        "export_build",
        { exportId: row.id.toString() },
        { attempts },
      );
      const after = await prisma.export.findUnique({ where: { id: row.id } });
      return { ...ended, export: after?.status };
    };
    expect(await build(0)).toMatchObject({ tags: [], status: "PENDING" });
    const job = { job: "export_build", jobId: expect.any(String) };
    expect(await build(4)).toEqual({
      tags: [job],
      status: "DONE",
      export: "FAILED",
    });
    // NOTE: the failure cannot be written either: the queue gives the job up and is who reports it.
    await trigger("exports", `IF NEW.status = 'FAILED' THEN ${refuse} END IF;`);
    expect(await build(4)).toMatchObject({ tags: [job], status: "DEAD" });
    // NOTE: cancelled as the snapshot starts, before it breaks.
    await trigger(
      "exports",
      "IF NEW.staging IS NOT NULL THEN NEW.status = 'CANCELED'; END IF;",
    );
    expect(await build(4)).toMatchObject({ tags: [], export: "CANCELED" });
  });
});
