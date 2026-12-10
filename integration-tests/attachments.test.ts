import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { AttachmentNotFoundError } from "@/api/features/attachments/attachments.model";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { viewerOf } from "@/api/features/tasks/projects/projects.service";
import config from "@/config";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import {
  type Attachment,
  attachmentContent,
  attachmentPreview,
  beginUpload,
  bucket,
  bytesOf,
  completeUpload,
  deleteAttachment,
  describeWithBucket,
  listAttachments,
  objectExists,
  putTo,
  relayBucket,
  restoreAttachment,
  sha256Hex,
  storageKeyOf,
  type Upload,
  uploadFile,
  uploadKeyOf,
} from "./helpers/attachments";
import { ageChanges } from "./helpers/changes";
import { changesFor, people } from "./helpers/collaboration";
import { api } from "./helpers/principals";
import {
  createProject,
  createTask,
  deleteTask,
  okJson,
  readTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: decimal, like the default limits (fazer-ai/projects#800).
const MB = 1_000_000;

async function privateTaskOf(headers: Record<string, string>) {
  const project = await createProject(headers, {
    title: "Cliente sigiloso",
    isPrivate: true,
  });
  return createTask(headers, {
    title: "Manual da marca",
    projectId: project.id,
  });
}

async function publicTaskOf(headers: Record<string, string>) {
  const project = await createProject(headers, { title: "Operação" });
  return createTask(headers, { title: "Relatório", projectId: project.id });
}

// NOTE: The redirect the app answers, and what the bucket then serves at its Location.
async function followContent(
  headers: Record<string, string>,
  id: string,
  query = "",
) {
  const res = await attachmentContent(headers, id, query);
  expect(res.status).toBe(302);
  const location = res.headers.get("location") ?? "";
  const served = await Bun.fetch(location);
  return { location, served };
}

describeIntegration("attachments without a bucket configured", () => {
  let saved: typeof config.attachments;
  beforeAll(snapshotSeedStatuses);
  beforeEach(async () => {
    await resetTaskFixtures();
    saved = config.attachments;
    config.attachments = null;
  });
  afterEach(() => {
    config.attachments = saved;
  });
  afterAll(resetTaskFixtures);

  test("criterion 1: every attachment route answers 503 with a message that says the feature is off, and the limits say not configured", async () => {
    const { asGabriel } = await people();
    const task = await publicTaskOf(asGabriel);

    const limits = await okJson<{
      configured: boolean;
      maxBytes: number;
      inlineMaxBytes: number;
    }>(await api("/api/v1/attachments/limits", { headers: asGabriel }));
    expect(limits.configured).toBe(false);

    const responses = [
      await listAttachments(asGabriel, task.id),
      await beginUpload(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        size: 3,
      }),
      await completeUpload(asGabriel, "1"),
      await attachmentContent(asGabriel, "1"),
      await deleteAttachment(asGabriel, "1"),
    ];
    for (const res of responses) {
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/not configured/i);
    }
    expect(
      await prisma.$queryRaw<unknown[]>`SELECT 1 FROM attachments`,
    ).toEqual([]);
  });
});

describeWithBucket("attachments through the real app and a real bucket", () => {
  describeIntegration("REST", () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    test("the limits are stated up front", async () => {
      const { asGabriel } = await people();
      const limits = await okJson<{
        configured: boolean;
        maxBytes: number;
        inlineMaxBytes: number;
        urlTtlSeconds: number;
      }>(await api("/api/v1/attachments/limits", { headers: asGabriel }));
      expect(limits).toEqual({
        configured: true,
        maxBytes: 100 * MB,
        inlineMaxBytes: 5 * MB,
        urlTtlSeconds: config.attachments?.urlTtlSeconds ?? -1,
      });
    });

    test("criterion 2: a 20 MB file goes up straight to the bucket, completes, lists and downloads with the same bytes; the task counts it", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const bytes = bytesOf(20 * MB);

      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "relatório final.pdf",
          contentType: "application/pdf",
          size: bytes.byteLength,
          sha256: sha256Hex(bytes),
        }),
        201,
      );
      expect(begun.attachment.status).toBe("PENDING");
      expect(begun.upload.method).toBe("PUT");
      const endpoint = new URL(config.attachments?.endpoint ?? "").origin;
      expect(new URL(begun.upload.url).origin).toBe(endpoint);
      // NOTE: the key is opaque: nothing in the URL names the file.
      expect(begun.upload.url).not.toContain("relat");
      const placeholder = await storageKeyOf(begun.attachment.id);
      expect(placeholder).toMatch(/^attachments\/[0-9a-f-]{36}$/);
      expect(await uploadKeyOf(begun.attachment.id)).toMatch(
        /^uploads\/[0-9a-f-]{36}$/,
      );
      // NOTE: listed only once it is complete.
      expect(
        (
          await okJson<{ data: Attachment[] }>(
            await listAttachments(asGabriel, task.id),
          )
        ).data,
      ).toEqual([]);

      expect((await putTo(begun.upload, bytes)).status).toBe(200);
      const done = await okJson<{ attachment: Attachment }>(
        await completeUpload(asGabriel, begun.attachment.id),
      );
      // NOTE: the published key is flat, `attachments/<uuid>`, and not the placeholder begin wrote.
      const published = await storageKeyOf(begun.attachment.id);
      expect(published).toMatch(/^attachments\/[0-9a-f-]{36}$/);
      expect(published).not.toBe(placeholder);
      expect(done.attachment).toMatchObject({
        id: begun.attachment.id,
        taskId: task.id,
        fileName: "relatório final.pdf",
        contentType: "application/pdf",
        size: 20 * MB,
        sha256: sha256Hex(bytes),
        status: "READY",
        url: `/api/v1/attachments/${begun.attachment.id}/content`,
        preview: false,
      });

      const listed = await okJson<{ data: Attachment[] }>(
        await listAttachments(asGabriel, task.id),
      );
      expect(listed.data.map((a) => a.id)).toEqual([begun.attachment.id]);
      expect((await readTask(asGabriel, task.id)).attachmentsCount).toBe(1);

      const { served } = await followContent(asGabriel, begun.attachment.id);
      expect(served.status).toBe(200);
      const downloaded = new Uint8Array(await served.arrayBuffer());
      expect(downloaded.byteLength).toBe(20 * MB);
      expect(sha256Hex(downloaded)).toBe(sha256Hex(bytes));
    });

    test("criterion 2: a file past the 100 MB default is refused before any byte is sent: 413, no row, no URL", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const res = await beginUpload(asGabriel, task.id, {
        fileName: "grande.zip",
        contentType: "application/zip",
        size: 100 * MB + 1,
      });
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: string }).error).toContain("100");
      expect(
        await prisma.$queryRaw<unknown[]>`SELECT 1 FROM attachments`,
      ).toEqual([]);
    });

    test("the presigned PUT is bound to the declared length, type and hash", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const body = "conteúdo declarado";
      const bytes = new TextEncoder().encode(body);
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "nota.txt",
          contentType: "text/plain",
          size: bytes.byteLength,
          sha256: sha256Hex(bytes),
        }),
        201,
      );
      const otherType = await Bun.fetch(begun.upload.url, {
        method: "PUT",
        headers: { ...begun.upload.headers, "content-type": "text/html" },
        body: bytes,
      });
      expect(otherType.status).toBeGreaterThanOrEqual(400);
      const longer = await putTo(begun.upload, `${body}!`);
      expect(longer.status).toBeGreaterThanOrEqual(400);
      const sameLength = new TextEncoder().encode(body);
      sameLength[0] = (sameLength[0] ?? 0) ^ 1;
      expect(
        (await putTo(begun.upload, sameLength)).status,
      ).toBeGreaterThanOrEqual(400);
      // NOTE: nothing reached the bucket, so completing is refused and the row stays PENDING.
      const early = await completeUpload(asGabriel, begun.attachment.id);
      expect(early.status).toBe(422);
      expect((await putTo(begun.upload, bytes)).status).toBe(200);
      expect(
        (await completeUpload(asGabriel, begun.attachment.id)).status,
      ).toBe(200);
      // NOTE: completing again is a no-op, not an error.
      expect(
        (await completeUpload(asGabriel, begun.attachment.id)).status,
      ).toBe(200);
    });

    test("the PUT is bound to its length even without a declared hash, and complete compares the object with the row", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "nota.txt",
          contentType: "text/plain",
          size: 10,
        }),
        201,
      );
      // NOTE: a shorter body with its own honest content-length: only the signed length refuses it.
      expect(
        (await putTo(begun.upload, "curto")).status,
      ).toBeGreaterThanOrEqual(400);
      // NOTE: an object that reached the key some other way (here, the test's own client) and does not
      // match the declared size or type is not completed.
      const key = await uploadKeyOf(begun.attachment.id);
      await bucket.write(key, "abcdefghijklmno", { type: "text/plain" });
      expect(
        (await completeUpload(asGabriel, begun.attachment.id)).status,
      ).toBe(422);
      await bucket.write(key, "abcdefghij", { type: "text/html" });
      expect(
        (await completeUpload(asGabriel, begun.attachment.id)).status,
      ).toBe(422);
      await bucket.write(key, "abcdefghij", { type: "text/plain" });
      const done = await okJson<{ attachment: Attachment }>(
        await completeUpload(asGabriel, begun.attachment.id),
      );
      // NOTE: no hash was declared, so the one recorded is computed from the stored bytes.
      expect(done.attachment.sha256).toBe(sha256Hex("abcdefghij"));
      expect(
        await prisma.attachment.findUniqueOrThrow({
          where: { id: BigInt(begun.attachment.id) },
          select: { sha256: true, status: true },
        }),
      ).toEqual({ sha256: sha256Hex("abcdefghij"), status: "READY" });
    });

    test("a declared hash is checked against the stored bytes: other bytes of the same size and type are a 422, the declared ones complete with that hash", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "nota.txt",
          contentType: "text/plain",
          size: 10,
          sha256: sha256Hex("abcdefghij"),
        }),
        201,
      );
      // NOTE: bytes that reached the key without the signed checksum (the test's own client).
      const key = await uploadKeyOf(begun.attachment.id);
      await bucket.write(key, "ABCDEFGHIJ", { type: "text/plain" });
      expect(
        (await completeUpload(asGabriel, begun.attachment.id)).status,
      ).toBe(422);
      expect(
        (
          await prisma.attachment.findUniqueOrThrow({
            where: { id: BigInt(begun.attachment.id) },
            select: { status: true },
          })
        ).status,
      ).toBe("PENDING");
      expect((await putTo(begun.upload, "abcdefghij")).status).toBe(200);
      const done = await okJson<{ attachment: Attachment }>(
        await completeUpload(asGabriel, begun.attachment.id),
      );
      expect(done.attachment.sha256).toBe(sha256Hex("abcdefghij"));
    });

    test("a reader who loses sight of the task gets 404 even when replaying their own Idempotency-Key or completing their own upload", async () => {
      const { asGabriel, asLucas } = await people();
      const task = await publicTaskOf(asGabriel);
      const body = { fileName: "a.txt", contentType: "text/plain", size: 3 };
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asLucas, task.id, body, {
          "Idempotency-Key": "anexo-perdido",
        }),
        201,
      );
      expect((await putTo(begun.upload, "abc")).status).toBe(200);
      await prisma.project.update({
        where: { id: BigInt(task.projectId) },
        data: { isPrivate: true },
      });
      const replay = await beginUpload(asLucas, task.id, body, {
        "Idempotency-Key": "anexo-perdido",
      });
      expect(replay.status).toBe(404);
      expect((await completeUpload(asLucas, begun.attachment.id)).status).toBe(
        404,
      );
    });

    test("access follows the task through an inherited branch (#204): a member of the private parent sees the file of a sub-project's task, anyone else gets 404", async () => {
      const { asGabriel, asLucas, asAna, lucas } = await people();
      const parent = await createProject(asGabriel, {
        title: "Cliente",
        isPrivate: true,
        memberIds: [lucas.id.toString()],
      });
      const child = await createProject(asGabriel, {
        title: "Entregas",
        parentId: parent.id,
      });
      const task = await createTask(asGabriel, {
        title: "Manual da marca",
        projectId: child.id,
      });
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "manual.pdf",
        contentType: "application/pdf",
        bytes: "pdf",
      });
      const pending = await okJson<{ attachment: Attachment }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "outro.pdf",
          contentType: "application/pdf",
          size: 3,
        }),
        201,
      );

      // NOTE: Lucas is a member of the parent only; the child inherits him.
      expect((await listAttachments(asLucas, task.id)).status).toBe(200);
      expect((await attachmentContent(asLucas, ready.id)).status).toBe(302);
      // NOTE: Ana sees neither the parent nor, by inheritance, the child.
      expect((await listAttachments(asAna, task.id)).status).toBe(404);
      expect((await attachmentContent(asAna, ready.id)).status).toBe(404);
      expect((await completeUpload(asAna, pending.attachment.id)).status).toBe(
        404,
      );
      expect(
        (
          await beginUpload(asAna, task.id, {
            fileName: "x.txt",
            contentType: "text/plain",
            size: 1,
          })
        ).status,
      ).toBe(404);
      expect((await deleteAttachment(asAna, ready.id)).status).toBe(404);
    });

    test("criterion 3: a person who cannot see the task gets 404 on the list, the content, complete, begin and delete", async () => {
      const { asGabriel, asLucas } = await people();
      const task = await privateTaskOf(asGabriel);
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "contrato.pdf",
        contentType: "application/pdf",
        bytes: "pdf",
      });
      const pending = await okJson<{ attachment: Attachment }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "outro.pdf",
          contentType: "application/pdf",
          size: 3,
        }),
        201,
      );

      expect((await listAttachments(asLucas, task.id)).status).toBe(404);
      expect((await attachmentContent(asLucas, ready.id)).status).toBe(404);
      expect(
        (await completeUpload(asLucas, pending.attachment.id)).status,
      ).toBe(404);
      expect(
        (
          await beginUpload(asLucas, task.id, {
            fileName: "x.txt",
            contentType: "text/plain",
            size: 1,
          })
        ).status,
      ).toBe(404);
      expect((await deleteAttachment(asLucas, ready.id)).status).toBe(404);
      // NOTE: the same 404 as an attachment that never existed.
      expect((await attachmentContent(asLucas, "999999")).status).toBe(404);
      // NOTE: the owner still sees it.
      expect((await attachmentContent(asGabriel, ready.id)).status).toBe(302);
    });

    test("a file removed before its task was shared is never handed to the reader who only gained access after (Codex r20 on #234)", async () => {
      const { asGabriel, lucas } = await people();
      const { contentLink, getAttachment } = await import(
        "@/api/features/attachments/attachments.service"
      );
      const reader = viewerOf({
        user: lucas,
        scopes: ["read"],
        orgId: 1n,
      } as never);
      const reads: Array<(id: bigint) => Promise<unknown>> = [
        (id) => inOrganization(1n, () => contentLink(reader, id, false)),
        (id) => inOrganization(1n, () => getAttachment(reader, id)),
      ];
      for (const read of reads) {
        const task = await privateTaskOf(asGabriel);
        const ready = await uploadFile(asGabriel, task.id, {
          fileName: "contrato.pdf",
          contentType: "application/pdf",
          bytes: "pdf",
        });
        const projectId = (
          await prisma.task.findUniqueOrThrow({
            where: { id: BigInt(task.id) },
            select: { projectId: true },
          })
        ).projectId;
        // NOTE: the owner's two writes commit in one transaction that holds the tasks table, so the
        // reader's look at the attachment lands before them and its look at the task waits for them:
        // the interleaving of the finding, made deterministic.
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let locked!: () => void;
        const isLocked = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const owner = prisma.$transaction(
          async (tx) => {
            await tx.$executeRaw`LOCK TABLE tasks IN ACCESS EXCLUSIVE MODE`;
            locked();
            await released;
            await tx.$executeRaw`UPDATE attachments SET deleted_at = now() WHERE id = ${BigInt(ready.id)}`;
            await tx.$executeRaw`INSERT INTO project_members (org_id, project_id, user_id) VALUES (1, ${projectId}, ${lucas.id})`;
          },
          { timeout: 20_000 },
        );
        await isLocked;
        const outcome = read(BigInt(ready.id)).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        // NOTE: the reader is parked on the tasks table once a session of this database waits on a lock.
        let parked = false;
        for (let poll = 0; poll < 2000 && !parked; poll++) {
          const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
          `;
          parked = (row?.n ?? 0) > 0;
          if (!parked) await Bun.sleep(5);
        }
        expect(parked).toBe(true);
        release();
        await owner;
        const result = await outcome;
        // NOTE: the file was removed while the reader could not see the task, and once the reader can
        // see the task the file is gone: there was no moment when both held.
        if ("value" in result) {
          expect(result.value).toBeNull();
        } else {
          expect(result.error).toBeInstanceOf(AttachmentNotFoundError);
        }
        await prisma.projectMember.deleteMany({ where: { projectId } });
      }
    });

    // NOTE: fazer-ai/projects#288. A file added, removed or restored is announced as `attachments`,
    // which a client answers by rereading the task's files and activity alone; `updated` sent every
    // viewer of the task to reread every view, once per file of a batch.
    test("every attachment write tells the task's audience `attachments`, once, after its commit", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const events: Array<{ type: string; taskId: string; action: string }> =
        [];
      setPublisher((_topic, data) => {
        events.push(JSON.parse(data));
      });
      try {
        const ready = await uploadFile(asGabriel, task.id, {
          fileName: "a.txt",
          contentType: "text/plain",
          bytes: "abc",
        });
        expect((await deleteAttachment(asGabriel, ready.id)).status).toBe(200);
        expect((await restoreAttachment(asGabriel, ready.id)).status).toBe(200);
      } finally {
        setPublisher(() => undefined);
      }
      const about = events.filter(
        (e) => e.type === "tasks.changed" && e.taskId === task.id,
      );
      expect(about.map((e) => e.action)).toEqual([
        "attachments",
        "attachments",
        "attachments",
      ]);
    });

    test("a task in the trash keeps its files, and they answer 404 like the task", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        bytes: "abc",
      });
      expect((await deleteTask(asGabriel, task.id)).status).toBe(200);
      expect((await attachmentContent(asGabriel, ready.id)).status).toBe(404);
      expect((await listAttachments(asGabriel, task.id)).status).toBe(404);
      expect(await objectExists(await storageKeyOf(ready.id))).toBe(true);
    });

    test("criterion 5: raster images may preview inline; html, svg, pdf and anything else always download as attachments with the original name", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const files = [
        { fileName: "foto.png", contentType: "image/png", inline: true },
        { fileName: "foto.jpg", contentType: "image/jpeg", inline: true },
        { fileName: "gif.gif", contentType: "image/gif", inline: true },
        { fileName: "w.webp", contentType: "image/webp", inline: true },
        { fileName: "página.html", contentType: "text/html", inline: false },
        { fileName: "logo.svg", contentType: "image/svg+xml", inline: false },
        { fileName: "doc.pdf", contentType: "application/pdf", inline: false },
        {
          fileName: "x.bin",
          contentType: "application/octet-stream",
          inline: false,
        },
      ];
      for (const file of files) {
        const attachment = await uploadFile(asGabriel, task.id, {
          ...file,
          bytes: "<script>alert(1)</script>",
        });
        expect(attachment.preview).toBe(file.inline);
        const { served } = await followContent(asGabriel, attachment.id);
        expect(served.status).toBe(200);
        const disposition = served.headers.get("content-disposition") ?? "";
        if (file.inline) {
          expect(disposition.startsWith("inline")).toBe(true);
          expect(served.headers.get("content-type")).toBe(file.contentType);
        } else {
          expect(disposition.startsWith("attachment")).toBe(true);
        }
        expect(disposition).toContain("filename");
        expect(decodeURIComponent(disposition)).toContain(file.fileName);
        // NOTE: `?download=1` makes even an image an attachment.
        const forced = await followContent(
          asGabriel,
          attachment.id,
          "?download=1",
        );
        expect(
          (forced.served.headers.get("content-disposition") ?? "").startsWith(
            "attachment",
          ),
        ).toBe(true);
      }
    });

    test("#268: a PDF opens in the viewer from the bucket's own origin, inline as application/pdf, while the app's content route keeps it an attachment", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const pdf = await uploadFile(asGabriel, task.id, {
        fileName: "contrato assinado.pdf",
        contentType: "application/pdf",
        bytes: "%PDF-1.4 <script>alert(1)</script>",
      });
      expect(pdf.previewKind).toBe("pdf");
      expect(pdf.preview).toBe(false);

      const res = await attachmentPreview(asGabriel, pdf.id);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("location")).toBeNull();
      const link = (await res.json()) as { url: string; expiresAt: string };
      const bucketOrigin = new URL(config.attachments?.endpoint ?? "").origin;
      expect(new URL(link.url).origin).toBe(bucketOrigin);
      expect(new URL(link.url).origin).not.toBe(
        new URL(config.publicUrl).origin,
      );
      expect(Date.parse(link.expiresAt)).toBeGreaterThan(Date.now());
      const served = await Bun.fetch(link.url);
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe("application/pdf");
      const disposition = served.headers.get("content-disposition") ?? "";
      expect(disposition.startsWith("inline")).toBe(true);
      expect(decodeURIComponent(disposition)).toContain(
        "contrato assinado.pdf",
      );

      // NOTE: the app's own URL never serves the PDF inline, with or without ?download=1.
      for (const query of ["", "?download=1"]) {
        const { served: viaApp } = await followContent(
          asGabriel,
          pdf.id,
          query,
        );
        expect(
          (viaApp.headers.get("content-disposition") ?? "").startsWith(
            "attachment",
          ),
        ).toBe(true);
      }
    });

    test("#268: the preview route refuses every type that is not a PDF, html, svg and raster images included, without signing anything", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      for (const file of [
        { fileName: "p.html", contentType: "text/html", previewKind: null },
        { fileName: "l.svg", contentType: "image/svg+xml", previewKind: null },
        {
          fileName: "x.bin",
          contentType: "application/octet-stream",
          previewKind: null,
        },
        { fileName: "f.png", contentType: "image/png", previewKind: "image" },
      ]) {
        const ready = await uploadFile(asGabriel, task.id, {
          fileName: file.fileName,
          contentType: file.contentType,
          bytes: "<script>alert(1)</script>",
        });
        expect(ready.previewKind).toBe(file.previewKind as never);
        const res = await attachmentPreview(asGabriel, ready.id);
        expect(res.status).toBe(422);
        const body = (await res.json()) as { error?: string; url?: string };
        expect(body.url).toBeUndefined();
        expect(body.error).toBeTruthy();
      }
    });

    test("#268 criterion 5: the viewer follows the task's visibility, the same 404 as the content route for a reader who cannot see it, a task in the trash and a removed file", async () => {
      const { asGabriel, asLucas } = await people();
      const task = await privateTaskOf(asGabriel);
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "contrato.pdf",
        contentType: "application/pdf",
        bytes: "%PDF",
      });
      expect((await attachmentPreview(asGabriel, ready.id)).status).toBe(200);
      const hidden = await attachmentPreview(asLucas, ready.id);
      expect(hidden.status).toBe(404);
      const hiddenContent = await attachmentContent(asLucas, ready.id);
      expect(hiddenContent.status).toBe(404);
      expect(await hidden.json()).toEqual(await hiddenContent.json());
      expect((await attachmentPreview(asLucas, "999999")).status).toBe(404);

      const removed = await uploadFile(asGabriel, task.id, {
        fileName: "outro.pdf",
        contentType: "application/pdf",
        bytes: "%PDF",
      });
      expect((await deleteAttachment(asGabriel, removed.id)).status).toBe(200);
      expect((await attachmentPreview(asGabriel, removed.id)).status).toBe(404);

      expect((await deleteTask(asGabriel, task.id)).status).toBe(200);
      expect((await attachmentPreview(asGabriel, ready.id)).status).toBe(404);
    });

    test("criterion 4: the presigned URL dies after its TTL while the app URL keeps redirecting for a reader who sees the task", async () => {
      const { asGabriel, asLucas } = await people();
      const task = await publicTaskOf(asGabriel);
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        bytes: "abc",
      });
      const saved = config.attachments;
      if (!saved) throw new Error("attachments not configured");
      config.attachments = { ...saved, urlTtlSeconds: 1 };
      try {
        const first = await followContent(asLucas, ready.id);
        expect(first.served.status).toBe(200);
        expect(new URL(first.location).searchParams.get("X-Amz-Expires")).toBe(
          "1",
        );
        const deadline = Date.now() + 15_000;
        let status = 200;
        while (status === 200 && Date.now() < deadline) {
          await Bun.sleep(250);
          status = (await Bun.fetch(first.location)).status;
        }
        expect(status).toBe(403);
        const again = await followContent(asLucas, ready.id);
        expect(again.served.status).toBe(200);
        expect(await again.served.text()).toBe("abc");
      } finally {
        config.attachments = saved;
      }
    });

    test("the default TTL is a few minutes", () => {
      const ttl = config.attachments?.urlTtlSeconds ?? 0;
      expect(ttl).toBeGreaterThanOrEqual(60);
      expect(ttl).toBeLessThanOrEqual(900);
    });

    test("adding and removing record task.attachment_added and task.attachment_removed, visible in /changes only to who sees the task", async () => {
      const { asGabriel, asLucas } = await people();
      const task = await privateTaskOf(asGabriel);
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        bytes: "abc",
      });
      expect((await deleteAttachment(asGabriel, ready.id)).status).toBe(200);
      await ageChanges();
      const mine = (await changesFor(asGabriel)).filter((c) =>
        c.action.startsWith("task.attachment_"),
      );
      expect(mine.map((c) => c.action)).toEqual([
        "task.attachment_added",
        "task.attachment_removed",
      ]);
      expect(mine[0]?.entityType).toBe("TASK");
      expect(mine[0]?.entityId).toBe(task.id);
      expect(mine[0]?.meta).toMatchObject({
        attachmentId: ready.id,
        fileName: "a.txt",
        size: 3,
      });
      const theirs = (await changesFor(asLucas)).filter((c) =>
        c.action.startsWith("task.attachment_"),
      );
      expect(theirs).toEqual([]);
    });

    test("a removed attachment leaves the list and answers 404, its object stays for the retention window, and restore brings it back", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "a.txt",
        contentType: "text/plain",
        bytes: "abc",
      });
      expect((await deleteAttachment(asGabriel, ready.id)).status).toBe(200);
      expect((await attachmentContent(asGabriel, ready.id)).status).toBe(404);
      expect(
        (
          await okJson<{ data: Attachment[] }>(
            await listAttachments(asGabriel, task.id),
          )
        ).data,
      ).toEqual([]);
      expect(await objectExists(await storageKeyOf(ready.id))).toBe(true);
      expect((await restoreAttachment(asGabriel, ready.id)).status).toBe(200);
      expect((await attachmentContent(asGabriel, ready.id)).status).toBe(302);
    });

    test("Idempotency-Key on begin replays the same attachment with a fresh upload URL and creates no second row", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const body = { fileName: "a.txt", contentType: "text/plain", size: 3 };
      const first = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, body, {
          "Idempotency-Key": "anexo-1",
        }),
        201,
      );
      const res = await beginUpload(asGabriel, task.id, body, {
        "Idempotency-Key": "anexo-1",
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("idempotent-replayed")).toBe("true");
      const second = (await res.json()) as {
        attachment: Attachment;
        upload: Upload;
      };
      expect(second.attachment.id).toBe(first.attachment.id);
      expect(second.upload.url).toContain(
        await uploadKeyOf(first.attachment.id),
      );
      const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM attachments
      `;
      expect(row?.n).toBe(1);
    });

    test("a replayed begin signs no URL once the task is in the trash or its project deleted, and does not push the sweep back", async () => {
      const { asGabriel } = await people();
      const body = { fileName: "a.txt", contentType: "text/plain", size: 3 };
      const writableUntil = async (id: string) =>
        (
          await prisma.attachment.findUniqueOrThrow({
            where: { id: BigInt(id) },
            select: { writableUntil: true },
          })
        ).writableUntil?.getTime();

      const trashed = await publicTaskOf(asGabriel);
      const first = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, trashed.id, body, {
          "Idempotency-Key": "lixeira",
        }),
        201,
      );
      expect(first.upload).not.toBeNull();
      const before = await writableUntil(first.attachment.id);
      expect((await deleteTask(asGabriel, trashed.id)).status).toBe(200);
      const replay = await beginUpload(asGabriel, trashed.id, body, {
        "Idempotency-Key": "lixeira",
      });
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(((await replay.json()) as { upload: Upload | null }).upload).toBe(
        null,
      );
      expect(await writableUntil(first.attachment.id)).toBe(before);

      const project = await createProject(asGabriel, { title: "Cliente X" });
      const task = await createTask(asGabriel, {
        title: "t",
        projectId: project.id,
      });
      const second = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, body, {
          "Idempotency-Key": "projeto-apagado",
        }),
        201,
      );
      const until = await writableUntil(second.attachment.id);
      const removed = await api(`/api/v1/projects/${project.id}`, {
        method: "DELETE",
        headers: asGabriel,
      });
      expect(removed.status).toBe(200);
      const again = await beginUpload(asGabriel, task.id, body, {
        "Idempotency-Key": "projeto-apagado",
      });
      if (again.status === 201) {
        expect(((await again.json()) as { upload: Upload | null }).upload).toBe(
          null,
        );
      } else {
        expect(again.status).toBe(404);
      }
      expect(await writableUntil(second.attachment.id)).toBe(until);
    });

    test("a READY file cannot change: the PUT URL, still alive after complete, reaches only the upload key", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "nota.txt",
          contentType: "text/plain",
          size: 10,
        }),
        201,
      );
      expect((await putTo(begun.upload, "abcdefghij")).status).toBe(200);
      const done = await okJson<{ attachment: Attachment }>(
        await completeUpload(asGabriel, begun.attachment.id),
      );
      expect(done.attachment.sha256).toBe(sha256Hex("abcdefghij"));
      // NOTE: the same URL, before it expires, with other bytes of the same length and type.
      expect((await putTo(begun.upload, "ABCDEFGHIJ")).status).toBe(200);
      const { served } = await followContent(asGabriel, begun.attachment.id);
      expect(await served.text()).toBe("abcdefghij");
      const stored = await bucket
        .file(await storageKeyOf(begun.attachment.id))
        .text();
      expect(sha256Hex(stored)).toBe(done.attachment.sha256 as string);
    });

    test("a slow complete whose write lands after another one published never changes the published file", async () => {
      const { asGabriel, gabriel } = await people();
      const { freezeUpload, completeUpload: publish } = await import(
        "@/api/features/attachments/attachments.service"
      );
      const viewer = viewerOf({
        user: gabriel,
        scopes: ["read", "write"],
        orgId: 1n,
      } as never);
      const task = await publicTaskOf(asGabriel);
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(asGabriel, task.id, {
          fileName: "nota.txt",
          contentType: "text/plain",
          size: 10,
        }),
        201,
      );
      const id = BigInt(begun.attachment.id);
      expect((await putTo(begun.upload, "aaaaaaaaaa")).status).toBe(200);
      // NOTE: the first complete reads "aaaaaaaaaa" and its write to the bucket stalls.
      const relay = await relayBucket((key) => key.startsWith("attachments/"));
      let done: { attachment: Attachment };
      let slow: Awaited<ReturnType<typeof freezeUpload>>;
      try {
        const stalled = inOrganization(1n, () => freezeUpload(id, viewer));
        await relay.putSeen;
        // NOTE: meanwhile the upload is sent again and a second complete wins.
        expect((await putTo(begun.upload, "bbbbbbbbbb")).status).toBe(200);
        done = await okJson<{ attachment: Attachment }>(
          await completeUpload(asGabriel, begun.attachment.id),
        );
        expect(done.attachment.sha256).toBe(sha256Hex("bbbbbbbbbb"));
        // NOTE: the stalled write lands now, and its transaction runs.
        relay.release();
        slow = await stalled;
      } finally {
        await relay.stop();
      }
      const late = await inOrganization(1n, () =>
        prisma.$transaction((tx) =>
          publish(id, slow, { viewer, via: "WEB" } as never, tx),
        ),
      );
      expect(late.sha256).toBe(sha256Hex("bbbbbbbbbb"));
      const stored = await bucket
        .file(await storageKeyOf(begun.attachment.id))
        .text();
      expect(stored).toBe("bbbbbbbbbb");
      expect(sha256Hex(stored)).toBe(done.attachment.sha256 as string);
    });

    test("an Idempotency-Key the ledger refuses copies nothing, and the next complete works at once", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const begun = await okJson<{ attachment: Attachment; upload: Upload }>(
        await beginUpload(
          asGabriel,
          task.id,
          {
            fileName: "nota.txt",
            contentType: "text/plain",
            size: 3,
          },
          { "Idempotency-Key": "comeco" },
        ),
        201,
      );
      expect((await putTo(begun.upload, "abc")).status).toBe(200);
      const id = BigInt(begun.attachment.id);
      const complete = (key: string) =>
        api(`/api/v1/attachments/${begun.attachment.id}/complete`, {
          method: "POST",
          headers: { ...asGabriel, "Idempotency-Key": key },
        });
      // NOTE: a key too long, and the begin's own key for another request.
      expect((await complete("x".repeat(1000))).status).toBe(422);
      expect((await complete("comeco")).status).toBe(422);
      expect(
        await prisma.attachmentAttempt.count({ where: { attachmentId: id } }),
      ).toBe(0);
      const done = await complete("fim");
      expect(done.status).toBe(200);
      expect(
        ((await done.json()) as { attachment: Attachment }).attachment.sha256,
      ).toBe(sha256Hex("abc"));
      // NOTE: a replay of the same key copies nothing either.
      expect((await complete("fim")).status).toBe(200);
      expect(
        await prisma.attachmentAttempt.count({ where: { attachmentId: id } }),
      ).toBe(0);
    });

    test("a file name is kept as written but never becomes a path, and a bad size or type is a 422", async () => {
      const { asGabriel } = await people();
      const task = await publicTaskOf(asGabriel);
      const ready = await uploadFile(asGabriel, task.id, {
        fileName: "../../etc/passwd",
        contentType: "text/plain",
        bytes: "x",
      });
      expect(ready.fileName).not.toContain("/");
      expect(
        (
          await beginUpload(asGabriel, task.id, {
            fileName: "a.txt",
            contentType: "text/plain",
            size: 0,
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await beginUpload(asGabriel, task.id, {
            fileName: "a.txt",
            contentType: "not a type",
            size: 3,
          })
        ).status,
      ).toBe(422);
    });
  });
});

describe("attachments test setup", () => {
  test("the bucket the tests use is a test bucket, never the development one", () => {
    const name = process.env.ATTACHMENTS_S3_BUCKET ?? "";
    if (name === "") return;
    expect(name).toContain("test");
  });
});
