import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import {
  type Attachment,
  beginUpload,
  bucket,
  deleteAttachment,
  describeWithBucket,
  failingBucket,
  holdingBucket,
  objectExists,
  openTransactions,
  putTo,
  restoreAttachment,
  storageKeyOf,
  type Upload,
  uploadFile,
  uploadKeyOf,
} from "./helpers/attachments";
import { people } from "./helpers/collaboration";
import { api } from "./helpers/principals";
import {
  createProject,
  createTask,
  deleteTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

const { sweepAttachments, ATTACHMENTS_SWEEP_KIND, SWEEP_LIMIT } = await import(
  "@/api/features/attachments/attachments.jobs"
);
const { registerAppJobs } = await import("@/api/jobs");
const { finishInlineUpload, stageInlineUpload } = await import(
  "@/api/features/attachments/attachments.service"
);
const { runPlanner } = await import("@/api/features/core/jobs/jobs.service");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const later = (ms: number) => new Date(Date.now() + ms);

// NOTE: Rows that still count as attachments; a tombstone the sweep keeps for a day (Codex r2 on #234)
// does not.
async function rowCount(id: string): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM attachments
    WHERE id = ${BigInt(id)} AND swept_at IS NULL
  `;
  return row?.n ?? 0;
}

async function anyRow(id: string): Promise<boolean> {
  return (await prisma.attachment.count({ where: { id: BigInt(id) } })) > 0;
}

describeWithBucket("attachment cleanup jobs against a real bucket", () => {
  describeIntegration("sweep", () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(async () => {
      await resetTaskFixtures();
      await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    });
    afterAll(resetTaskFixtures);

    test("criterion 6: an abandoned PENDING upload is gone, row and object, after an hour and not before", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "a.txt",
          contentType: "text/plain",
          size: 3,
        }),
        201,
      );
      // NOTE: the bytes arrived but nobody completed.
      expect((await putTo(begun.upload, "abc")).status).toBe(200);
      const key = await uploadKeyOf(begun.attachment.id);
      expect(await objectExists(key)).toBe(true);

      await sweepAttachments({ now: later(55 * MINUTE) });
      expect(await rowCount(begun.attachment.id)).toBe(1);
      expect(await objectExists(key)).toBe(true);

      await sweepAttachments({ now: later(61 * MINUTE) });
      expect(await rowCount(begun.attachment.id)).toBe(0);
      expect(await objectExists(key)).toBe(false);
    });

    test("criterion 6: a removed attachment keeps its object for 7 days and loses it after", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        bytes: "abc",
      });
      const kept = await uploadFile(asGabriel, task.id, {
        fileName: "b.txt",
        contentType: "text/plain",
        bytes: "def",
      });
      const key = await storageKeyOf(ready.id);
      expect((await deleteAttachment(asGabriel, ready.id)).status).toBe(200);

      await sweepAttachments({ now: later(6 * DAY + 23 * HOUR) });
      expect(await objectExists(key)).toBe(true);

      await sweepAttachments({ now: later(7 * DAY + HOUR) });
      expect(await objectExists(key)).toBe(false);
      expect(await rowCount(ready.id)).toBe(0);
      // NOTE: the one that was not removed is untouched.
      expect(await objectExists(await storageKeyOf(kept.id))).toBe(true);
    });

    test("a deleted project's tasks keep their files while they can be restored, and lose them with the purge (fazer-ai/projects#387)", async () => {
      const { asGabriel } = await people();
      const doomed = await createProject(asGabriel, { title: "Cliente X" });
      const doomedTask = await createTask(asGabriel, {
        title: "t",
        projectId: doomed.id,
      });
      const lost = await uploadFile(asGabriel, doomedTask.id, {
        fileName: "mou.pdf",
        contentType: "application/pdf",
        bytes: "pdf",
      });
      const other = await createProject(asGabriel, { title: "Outro" });
      const trashed = await createTask(asGabriel, {
        title: "na lixeira",
        projectId: other.id,
      });
      const keptInTrash = await uploadFile(asGabriel, trashed.id, {
        fileName: "fica.pdf",
        contentType: "application/pdf",
        bytes: "pdf",
      });
      expect((await deleteTask(asGabriel, trashed.id)).status).toBe(200);
      const res = await api(`/api/v1/projects/${doomed.id}`, {
        method: "DELETE",
        headers: asGabriel,
      });
      expect(res.status).toBe(200);
      const lostKey = await storageKeyOf(lost.id);

      await sweepAttachments({ now: later(11 * MINUTE) });
      expect(await rowCount(lost.id)).toBe(1);
      expect(await objectExists(lostKey)).toBe(true);
      expect(await objectExists(await storageKeyOf(keptInTrash.id))).toBe(true);
      // NOTE: the purge removes the task's row, and the next pass takes its files.
      await prisma.$executeRaw`DELETE FROM tasks WHERE id = ${BigInt(doomedTask.id)}`;
      await sweepAttachments({ now: later(11 * MINUTE) });
      expect(await objectExists(lostKey)).toBe(false);
      expect(await rowCount(lost.id)).toBe(0);
    });

    test("criterion 6: a purged task (its row gone from the database) leaves no object behind", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        bytes: "abc",
      });
      const key = await storageKeyOf(ready.id);
      await prisma.$executeRaw`DELETE FROM tasks WHERE id = ${BigInt(task.id)}`;
      await sweepAttachments({ now: later(11 * MINUTE) });
      expect(await objectExists(key)).toBe(false);
      expect(await rowCount(ready.id)).toBe(0);
    });

    test("a pending upload of a deleted project is not swept while its PUT URL is alive, so a late PUT never leaves an orphan", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "Cliente X" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "a.txt",
          contentType: "text/plain",
          size: 3,
        }),
        201,
      );
      const key = await uploadKeyOf(begun.attachment.id);
      const res = await api(`/api/v1/projects/${project.id}`, {
        method: "DELETE",
        headers: asGabriel,
      });
      expect(res.status).toBe(200);
      await sweepAttachments({ now: later(MINUTE) });
      expect(await rowCount(begun.attachment.id)).toBe(1);
      // NOTE: the URL still works, and the row that leads the sweep to its object is still there.
      expect((await putTo(begun.upload, "abc")).status).toBe(200);
      // NOTE: its task is in the trash, so the upload can never complete: it goes as an abandoned
      // one, past the pending TTL (fazer-ai/projects#387).
      await sweepAttachments({ now: later(2 * HOUR) });
      expect(await rowCount(begun.attachment.id)).toBe(0);
      expect(await objectExists(key)).toBe(false);
    });

    test("a replayed begin hands out a fresh PUT URL and moves the cleanup deadline with it", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const body = { fileName: "a.txt", contentType: "text/plain", size: 3 };
      const first = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, body, {
          "Idempotency-Key": "velho",
        }),
        201,
      );
      // NOTE: as if the first begin were two hours old and its URL long dead.
      await prisma.$executeRaw`
        UPDATE attachments
        SET created_at = now() - interval '2 hours',
            writable_until = now() - interval '110 minutes'
        WHERE id = ${BigInt(first.attachment.id)}
      `;
      const replay = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, body, {
          "Idempotency-Key": "velho",
        }),
        201,
      );
      expect(replay.attachment.id).toBe(first.attachment.id);
      await sweepAttachments({ now: later(MINUTE) });
      expect(await rowCount(first.attachment.id)).toBe(1);
      const key = await uploadKeyOf(first.attachment.id);
      expect((await putTo(replay.upload, "abc")).status).toBe(200);
      await sweepAttachments({ now: later(11 * MINUTE) });
      expect(await rowCount(first.attachment.id)).toBe(0);
      expect(await objectExists(key)).toBe(false);
    });

    test("an inline upload whose transaction rolls back leaves a staging row that leads the sweep to its object", async () => {
      const { asGabriel, gabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const actor = {
        viewer: {
          userId: gabriel.id,
          visibleAs: gabriel.id,
          isAdmin: false,
          orgId: 1n,
        },
        via: "MCP" as const,
        kind: "HUMAN" as const,
        timezone: "America/Sao_Paulo",
      };
      const staged = await inOrganization(1n, () =>
        stageInlineUpload(actor, BigInt(task.id), {
          fileName: "a.txt",
          contentType: "text/plain",
          base64: Buffer.from("abc").toString("base64"),
        }),
      );
      await expect(
        prisma.$transaction(async (tx) => {
          await inOrganization(1n, () => finishInlineUpload(staged, actor, tx));
          // NOTE: what a failing idempotency ledger or commit does after the file was stored.
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      const rows = await prisma.attachment.findMany({
        select: { id: true, storageKey: true, status: true },
      });
      expect(rows.map((r) => r.status)).toEqual(["PENDING"]);
      const key = (rows[0] as (typeof rows)[number]).storageKey;
      expect(await objectExists(key)).toBe(true);
      await sweepAttachments({ now: later(2 * HOUR) });
      expect(await objectExists(key)).toBe(false);
      expect(await rowCount(staged.id.toString())).toBe(0);
    });

    test("a PUT that lands after the first delete is deleted again a day later, and only then is the row dropped", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "a.txt",
          contentType: "text/plain",
          size: 3,
        }),
        201,
      );
      const key = await uploadKeyOf(begun.attachment.id);
      await sweepAttachments({ now: later(2 * HOUR) });
      expect(await rowCount(begun.attachment.id)).toBe(0);
      // NOTE: the tombstone is hidden from every route, and no new URL is signed for it.
      expect(await anyRow(begun.attachment.id)).toBe(true);
      // NOTE: a slow PUT that started before its URL expired finishes now (the test's own client stands
      // in for it), after the first delete.
      await bucket.write(key, "abc", { type: "text/plain" });
      await sweepAttachments({ now: later(2 * HOUR + 23 * HOUR) });
      expect(await objectExists(key)).toBe(true);
      expect(await anyRow(begun.attachment.id)).toBe(true);
      await sweepAttachments({ now: later(2 * HOUR + 25 * HOUR) });
      expect(await objectExists(key)).toBe(false);
      expect(await anyRow(begun.attachment.id)).toBe(false);
    });

    test("a first delete the bucket refused is retried on the next pass, not a day later", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "a.txt",
          contentType: "text/plain",
          size: 3,
        }),
        201,
      );
      expect((await putTo(begun.upload, "abc")).status).toBe(200);
      const key = await uploadKeyOf(begun.attachment.id);
      const down = await failingBucket();
      try {
        const pass = await sweepAttachments({ now: later(2 * HOUR) });
        expect(pass.failed).toBe(1);
      } finally {
        await down.stop();
      }
      expect(await rowCount(begun.attachment.id)).toBe(0);
      expect(await objectExists(key)).toBe(true);
      await sweepAttachments({ now: later(2 * HOUR + 5 * MINUTE) });
      expect(await objectExists(key)).toBe(false);
      expect(await anyRow(begun.attachment.id)).toBe(true);
    });

    test("a READY file's upload key leaves the bucket once its URL is dead, twice a day apart, and the served key stays", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        bytes: "abc",
      });
      const upload = await uploadKeyOf(ready.id);
      const served = await storageKeyOf(ready.id);
      expect(upload).not.toBe(served);
      expect(await objectExists(upload)).toBe(true);

      // NOTE: not while the PUT URL could still land (five minutes, plus the margin).
      await sweepAttachments({ now: later(MINUTE) });
      expect(await objectExists(upload)).toBe(true);
      await sweepAttachments({ now: later(11 * MINUTE) });
      expect(await objectExists(upload)).toBe(false);
      // NOTE: a slow PUT that started before the URL expired lands after the first delete.
      await bucket.write(upload, "xyz", { type: "text/plain" });
      await sweepAttachments({ now: later(11 * MINUTE + 23 * HOUR) });
      expect(await objectExists(upload)).toBe(true);
      await sweepAttachments({ now: later(11 * MINUTE + 25 * HOUR) });
      expect(await objectExists(upload)).toBe(false);
      expect(
        await prisma.attachment.findUniqueOrThrow({
          where: { id: BigInt(ready.id) },
          select: { uploadKey: true, status: true },
        }),
      ).toEqual({ uploadKey: null, status: "READY" });
      expect(await objectExists(served)).toBe(true);
    });

    test("a complete's attempt that was not published is swept twice a day apart, and the published one stays", async () => {
      const { asGabriel, gabriel } = await people();
      const { freezeUpload } = await import(
        "@/api/features/attachments/attachments.service"
      );
      const viewer = viewerOf({
        user: gabriel,
        scopes: ["read", "write"],
        orgId: 1n,
      } as never);
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "a.txt",
          contentType: "text/plain",
          size: 3,
        }),
        201,
      );
      expect((await putTo(begun.upload, "abc")).status).toBe(200);
      const id = BigInt(begun.attachment.id);
      // NOTE: one attempt copies and never commits; another completes.
      const loser = await inOrganization(1n, () => freezeUpload(id, viewer));
      const loserKey = loser?.key as string;
      expect(await objectExists(loserKey)).toBe(true);
      const done = await okJson<{ attachment: Attachment }>(
        await api(`/api/v1/attachments/${begun.attachment.id}/complete`, {
          method: "POST",
          headers: asGabriel,
        }),
      );
      const published = await storageKeyOf(done.attachment.id);
      expect(published).not.toBe(loserKey);

      // NOTE: not while the attempt could still start its write (fifteen minutes, plus the margin).
      await sweepAttachments({ now: later(10 * MINUTE) });
      expect(await objectExists(loserKey)).toBe(true);
      await sweepAttachments({ now: later(21 * MINUTE) });
      expect(await objectExists(loserKey)).toBe(false);
      // NOTE: a write that started in time lands after the first delete.
      await bucket.write(loserKey, "abc", { type: "text/plain" });
      await sweepAttachments({ now: later(21 * MINUTE + 23 * HOUR) });
      expect(await objectExists(loserKey)).toBe(true);
      await sweepAttachments({ now: later(21 * MINUTE + 25 * HOUR) });
      expect(await objectExists(loserKey)).toBe(false);
      expect(
        await prisma.attachmentAttempt.count({ where: { attachmentId: id } }),
      ).toBe(0);
      expect(await objectExists(published)).toBe(true);
    });

    test("an attempt the sweep took can no longer be published: complete answers 409 and the next one works", async () => {
      const { asGabriel, gabriel } = await people();
      const { freezeUpload, completeUpload } = await import(
        "@/api/features/attachments/attachments.service"
      );
      const viewer = viewerOf({
        user: gabriel,
        scopes: ["read", "write"],
        orgId: 1n,
      } as never);
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "a.txt",
          contentType: "text/plain",
          size: 3,
        }),
        201,
      );
      expect((await putTo(begun.upload, "abc")).status).toBe(200);
      const id = BigInt(begun.attachment.id);
      const stale = await inOrganization(1n, () => freezeUpload(id, viewer));
      await sweepAttachments({ now: later(21 * MINUTE) });
      await expect(
        inOrganization(1n, () =>
          prisma.$transaction((tx) =>
            completeUpload(id, stale, { viewer, via: "WEB" } as never, tx),
          ),
        ),
      ).rejects.toThrow("stale_attempt");
      const done = await api(
        `/api/v1/attachments/${begun.attachment.id}/complete`,
        {
          method: "POST",
          headers: asGabriel,
        },
      );
      expect(done.status).toBe(200);
    });

    test("a removed attachment that was swept cannot be restored", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        bytes: "abc",
      });
      expect((await deleteAttachment(asGabriel, ready.id)).status).toBe(200);
      await sweepAttachments({ now: later(7 * DAY + HOUR) });
      expect((await restoreAttachment(asGabriel, ready.id)).status).toBe(404);
    });

    test("no transaction is open while the server writes a file to the bucket, for the MCP inline upload", async () => {
      const { asGabriel, gabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const actor = {
        viewer: {
          userId: gabriel.id,
          visibleAs: gabriel.id,
          isAdmin: false,
          orgId: 1n,
        },
        via: "MCP" as const,
        kind: "HUMAN" as const,
        timezone: "America/Sao_Paulo",
      };
      const held = await holdingBucket();
      try {
        // NOTE: the MCP tool's own two halves, as `attachment_upload` runs them: the write, then the
        // ledger's transaction.
        const inline = inOrganization(1n, async () => {
          const staged = await stageInlineUpload(actor, BigInt(task.id), {
            fileName: "a.txt",
            contentType: "text/plain",
            base64: Buffer.from("abc").toString("base64"),
          });
          return prisma.$transaction((tx) =>
            finishInlineUpload(staged, actor, tx),
          );
        });
        await held.putSeen;
        expect(await openTransactions()).toBe(0);
        held.release();
        expect((await inline).status).toBe("READY");
      } finally {
        await held.stop();
      }
    });

    test("the sweep is a registered job kind the planner schedules and a tick runs", async () => {
      const { asGabriel } = await people();
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const begun = await okJson<{ attachment: Attachment }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "a.txt",
          contentType: "text/plain",
          size: 3,
        }),
        201,
      );
      registerAppJobs();
      const now = later(2 * HOUR);
      await runPlanner({ now });
      const jobs = await prisma.job.findMany({
        where: { kind: ATTACHMENTS_SWEEP_KIND },
      });
      expect(jobs).toHaveLength(1);
      const summary = await runTickOnce({ now });
      expect(summary.ran).toBeGreaterThanOrEqual(1);
      // NOTE: it reschedules itself instead of finishing, like the notifications dispatcher.
      const [sweep] = await prisma.job.findMany({
        where: { kind: ATTACHMENTS_SWEEP_KIND },
      });
      expect(sweep?.status).toBe("PENDING");
      expect(sweep?.runAt.getTime()).toBeGreaterThan(now.getTime());
      expect(await rowCount(begun.attachment.id)).toBe(0);
    });

    // NOTE: One pass takes at most SWEEP_LIMIT rows of a larger backlog, for the attachments and for
    // the attempts. The selection is materialized before the UPDATE; as a semi-join the planner may
    // run the `LIMIT ... SKIP LOCKED` subquery once per outer row and take the whole backlog (Codex r14
    // on #234). The lint rule biome-plugins/no-locked-limit-subquery.grit covers the plans this cannot force.
    test("one sweep pass takes at most SWEEP_LIMIT rows of a larger backlog", async () => {
      const backlog = SWEEP_LIMIT * 2 + 37;
      const now = later(DAY);
      await prisma.$executeRaw`
        INSERT INTO attachments
          (org_id, task_id, uploaded_via, storage_key, file_name, content_type, size, status, created_at, updated_at)
        SELECT 1, 999999999, 'IMPORT', 'attachments/backlog-' || g, 'f.txt', 'text/plain', 1, 'PENDING',
               ${new Date(Date.now() - DAY)}, ${new Date(Date.now() - DAY)}
        FROM generate_series(1, ${backlog}) g
      `;
      await prisma.$executeRaw`
        INSERT INTO attachment_attempts (org_id, attachment_id, key, writable_until)
        SELECT 1, 999999999, 'attachments/attempt-' || g, ${new Date(Date.now() - DAY)}
        FROM generate_series(1, ${backlog}) g
      `;
      try {
        await sweepAttachments({ now });
        const [taken] = await prisma.$queryRaw<
          Array<{ attachments: number; attempts: number }>
        >`
          SELECT
            (SELECT count(*)::int FROM attachments WHERE swept_at IS NOT NULL) AS attachments,
            (SELECT count(*)::int FROM attachment_attempts WHERE swept_at IS NOT NULL) AS attempts
        `;
        expect(taken).toEqual({
          attachments: SWEEP_LIMIT,
          attempts: SWEEP_LIMIT,
        });
      } finally {
        await prisma.$executeRaw`DELETE FROM attachment_attempts WHERE attachment_id = 999999999`;
        await prisma.$executeRaw`DELETE FROM attachments WHERE task_id = 999999999`;
      }
    }, 120_000);
  });
});
