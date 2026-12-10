import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  type Attachment,
  bucket,
  bytesOf,
  describeWithBucket,
  holdingBucket,
  objectExists,
  openTransactions,
  sha256Hex,
  storageKeyOf,
} from "./helpers/attachments";
import { callTool, rpc, toolData, toolError } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  deleteTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

const MB = 1024 * 1024;

// NOTE: gabriel owns a private project; ana is a plain user who cannot see it.
async function team() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  const ana = await createHuman({
    email: "ana@example.com",
    handle: "ana",
    name: "Ana",
  });
  const gabrielCookie = await sessionCookieFor(gabriel);
  const anaCookie = await sessionCookieFor(ana);
  const token = (
    await createKeyByCookie(gabrielCookie, {
      name: "claude",
      scopes: ["read", "write"],
    })
  ).token;
  const anaToken = (
    await createKeyByCookie(anaCookie, {
      name: "claude",
      scopes: ["read", "write"],
    })
  ).token;
  const asGabriel = withCookie(gabrielCookie);
  const project = await createProject(asGabriel, {
    title: "Cliente",
    isPrivate: true,
  });
  const task = await createTask(asGabriel, {
    title: "Relatório",
    projectId: project.id,
  });
  return { token, anaToken, asGabriel, task };
}

async function attachmentRows(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM attachments
  `;
  return row?.n ?? 0;
}

interface Begun {
  created: Attachment;
  upload: {
    method: "PUT";
    url: string;
    headers: Record<string, string>;
    expiresAt: string;
    curl: string;
  };
}

describeIntegration("attachment tools without a bucket", () => {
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

  test("criterion 1: every attachment tool answers unavailable, saying the feature is off", async () => {
    const { token, task } = await team();
    for (const [name, args] of [
      ["task_attachments_list", { taskId: task.id }],
      [
        "attachment_upload_begin",
        { taskId: task.id, fileName: "a.txt", size: 3 },
      ],
      [
        "attachment_upload",
        { taskId: task.id, fileName: "a.txt", contentBase64: "YWJj" },
      ],
      ["attachment_upload_complete", { attachmentId: "1" }],
      ["attachment_url", { attachmentId: "1" }],
      ["attachment_delete", { attachmentId: "1", confirm: true }],
    ] as const) {
      const refused = await toolError(token, name, args);
      expect(refused.code).toBe("unavailable");
      expect(refused.message).toMatch(/not configured/i);
    }
  });

  // NOTE: fazer-ai/projects#594. The one attachment tool that answers with the feature off: it is how
  // an agent learns that it is off, the same answer as GET /api/v1/attachments/limits.
  test("attachment_limits says the feature is off instead of refusing, with the default limits", async () => {
    const { token } = await team();
    const limits = await toolData(token, "attachment_limits");
    const rest = await (
      await api("/api/v1/attachments/limits", { headers: withBearer(token) })
    ).json();
    expect(limits).toEqual(rest);
    expect(limits).toEqual({
      configured: false,
      maxBytes: 100_000_000,
      inlineMaxBytes: 5_000_000,
      urlTtlSeconds: 300,
    });
  });
});

describeWithBucket("attachment tools against a real bucket", () => {
  describeIntegration("MCP", () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    test("the six attachment tools are listed with their schemas", async () => {
      const { token } = await team();
      const listed = (await rpc(token, "tools/list")).body.result as {
        tools: Array<{ name: string; description: string }>;
      };
      const names = listed.tools.map((tool) => tool.name);
      for (const name of [
        "task_attachments_list",
        "attachment_upload_begin",
        "attachment_upload_complete",
        "attachment_upload",
        "attachment_url",
        "attachment_delete",
      ]) {
        expect(names).toContain(name);
      }
      expect(names).toContain("attachment_limits");
      const begin = listed.tools.find(
        (tool) => tool.name === "attachment_upload_begin",
      );
      expect(begin?.description).toMatch(/curl/);
      expect(begin?.description).toMatch(/shell/i);
    });

    // NOTE: fazer-ai/projects#594. The limits configured on this server, not the defaults the other
    // tools' descriptions name; the same answer as the REST route.
    test("attachment_limits answers the configured limits, the same as GET /api/v1/attachments/limits", async () => {
      const { token } = await team();
      const saved = config.attachments;
      if (!saved) throw new Error("the bucket suite runs with attachments on");
      config.attachments = {
        ...saved,
        maxBytes: 7 * MB,
        inlineMaxBytes: 2 * MB,
        urlTtlSeconds: 120,
      };
      try {
        const limits = await toolData(token, "attachment_limits");
        const rest = await (
          await api("/api/v1/attachments/limits", {
            headers: withBearer(token),
          })
        ).json();
        expect(limits).toEqual(rest);
        expect(limits).toEqual({
          configured: true,
          maxBytes: 7 * MB,
          inlineMaxBytes: 2 * MB,
          urlTtlSeconds: 120,
        });
      } finally {
        config.attachments = saved;
      }
    });

    test("criterion 7: an agent with a shell attaches a 20 MB file with begin, the curl line as given, and complete; a retry with the same idempotencyKey creates nothing", async () => {
      const { token, task } = await team();
      const dir = await mkdtemp(join(tmpdir(), "attachments-mcp-"));
      try {
        const bytes = bytesOf(20 * MB, 11);
        await Bun.write(join(dir, "transcricao.bin"), bytes);
        const args = {
          taskId: task.id,
          fileName: "transcricao.bin",
          contentType: "application/octet-stream",
          size: bytes.byteLength,
          idempotencyKey: "begin-1",
        };
        const begun = await toolData<Begun>(
          token,
          "attachment_upload_begin",
          args,
        );
        expect(begun.created.status).toBe("PENDING");
        expect(begun.upload.curl).toStartWith("curl ");
        expect(begun.upload.curl).toContain("-T ");
        expect(begun.upload.curl).toContain("transcricao.bin");

        const replayed = await callTool(token, "attachment_upload_begin", args);
        expect(replayed._meta?.idempotentReplayed).toBe(true);
        expect(
          (replayed.structuredContent as unknown as Begun).created.id,
        ).toBe(begun.created.id);
        expect(await attachmentRows()).toBe(1);

        const curl = Bun.spawn(["sh", "-c", begun.upload.curl], {
          cwd: dir,
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(await curl.exited).toBe(0);

        const done = await toolData<{ attachment: Attachment }>(
          token,
          "attachment_upload_complete",
          { attachmentId: begun.created.id },
        );
        expect(done.attachment.status).toBe("READY");
        expect(done.attachment.size).toBe(20 * MB);
        // NOTE: begin declared no hash, so the one recorded is what the server read from the bucket.
        expect(done.attachment.sha256).toBe(sha256Hex(bytes));
        expect(
          (
            await prisma.attachment.findUniqueOrThrow({
              where: { id: BigInt(begun.created.id) },
              select: { sha256: true },
            })
          ).sha256,
        ).toBe(sha256Hex(bytes));

        const got = await toolData<{
          url: string;
          expiresAt: string;
          disposition: string;
        }>(token, "attachment_url", { attachmentId: begun.created.id });
        const served = await Bun.fetch(got.url);
        expect(served.status).toBe(200);
        expect(sha256Hex(new Uint8Array(await served.arrayBuffer()))).toBe(
          sha256Hex(bytes),
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("the curl line uploads a file whose name has brackets or braces, as is", async () => {
      const { token, task } = await team();
      const dir = await mkdtemp(join(tmpdir(), "attachments-glob-"));
      try {
        for (const fileName of ["report[1].pdf", "report{a,b}.pdf"]) {
          const bytes = bytesOf(1024, fileName.length);
          await Bun.write(join(dir, fileName), bytes);
          const begun = await toolData<Begun>(
            token,
            "attachment_upload_begin",
            {
              taskId: task.id,
              fileName,
              contentType: "application/pdf",
              size: bytes.byteLength,
            },
          );
          const curl = Bun.spawn(["sh", "-c", begun.upload.curl], {
            cwd: dir,
            stdout: "pipe",
            stderr: "pipe",
          });
          expect(
            `${await curl.exited}: ${await new BunResponse(curl.stderr).text()}`,
          ).toBe("0: ");
          const done = await toolData<{ attachment: Attachment }>(
            token,
            "attachment_upload_complete",
            { attachmentId: begun.created.id },
          );
          expect(done.attachment.fileName).toBe(fileName);
          expect(done.attachment.status).toBe("READY");
          expect(done.attachment.sha256).toBe(sha256Hex(bytes));
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("a replayed attachment_upload_begin signs no URL once the task is in the trash", async () => {
      const { token, task, asGabriel } = await team();
      const args = {
        taskId: task.id,
        fileName: "a.txt",
        contentType: "text/plain",
        size: 3,
        idempotencyKey: "begin-lixeira",
      };
      const begun = await toolData<Begun>(
        token,
        "attachment_upload_begin",
        args,
      );
      expect(begun.upload).not.toBeNull();
      const id = BigInt(begun.created.id);
      const before = (
        await prisma.attachment.findUniqueOrThrow({
          where: { id },
          select: { writableUntil: true },
        })
      ).writableUntil?.getTime();
      expect((await deleteTask(asGabriel, task.id)).status).toBe(200);
      const replayed = await callTool(token, "attachment_upload_begin", args);
      expect(replayed._meta?.idempotentReplayed).toBe(true);
      expect(
        (replayed.structuredContent as unknown as { upload: unknown }).upload,
      ).toBe(null);
      expect(
        (
          await prisma.attachment.findUniqueOrThrow({
            where: { id },
            select: { writableUntil: true },
          })
        ).writableUntil?.getTime(),
      ).toBe(before);
    });

    test("attachment_upload_complete with an idempotencyKey the ledger refuses copies nothing, and the next call completes", async () => {
      const { token, task } = await team();
      const begun = await toolData<Begun>(token, "attachment_upload_begin", {
        taskId: task.id,
        fileName: "a.txt",
        contentType: "text/plain",
        size: 3,
        idempotencyKey: "comeco-mcp",
      });
      expect(
        (
          await Bun.fetch(begun.upload.url, {
            method: "PUT",
            headers: begun.upload.headers,
            body: "abc",
          })
        ).status,
      ).toBe(200);
      const id = BigInt(begun.created.id);
      const refused = await toolError(token, "attachment_upload_complete", {
        attachmentId: begun.created.id,
        idempotencyKey: "comeco-mcp",
      });
      expect(refused.code).toBe("unprocessable");
      expect(
        await prisma.attachmentAttempt.count({ where: { attachmentId: id } }),
      ).toBe(0);
      const done = await toolData<{ attachment: Attachment }>(
        token,
        "attachment_upload_complete",
        { attachmentId: begun.created.id, idempotencyKey: "fim-mcp" },
      );
      expect(done.attachment.sha256).toBe(sha256Hex("abc"));
    });

    test("criterion 7: an agent without a shell attaches 1 MB in one call; a retry with the same idempotencyKey creates nothing", async () => {
      const { token, task } = await team();
      const bytes = bytesOf(MB, 5);
      const args = {
        taskId: task.id,
        fileName: "print.png",
        contentType: "image/png",
        contentBase64: Buffer.from(bytes).toString("base64"),
        idempotencyKey: "inline-1",
      };
      const created = await toolData<{ created: Attachment }>(
        token,
        "attachment_upload",
        args,
      );
      expect(created.created).toMatchObject({
        status: "READY",
        size: MB,
        sha256: sha256Hex(bytes),
        preview: true,
      });
      const replayed = await callTool(token, "attachment_upload", args);
      expect(replayed.isError).toBeFalsy();
      expect(replayed._meta?.idempotentReplayed).toBe(true);
      expect(await attachmentRows()).toBe(1);
      expect(await objectExists(await storageKeyOf(created.created.id))).toBe(
        true,
      );
    });

    // NOTE: Every object in the bucket, so a test can tell that a refused call wrote none.
    async function objectCount(): Promise<number> {
      let count = 0;
      let token: string | undefined;
      do {
        const page = await bucket.list({ continuationToken: token });
        count += page.contents?.length ?? 0;
        token = page.isTruncated ? page.nextContinuationToken : undefined;
      } while (token);
      return count;
    }

    for (const [label, hide] of [
      [
        "a task in the trash",
        (asGabriel: Record<string, string>, task: { id: string }) =>
          deleteTask(asGabriel, task.id),
      ],
      [
        "a task under a deleted project",
        (
          asGabriel: Record<string, string>,
          task: { id: string; projectId: string },
        ) =>
          api(`/api/v1/projects/${task.projectId}`, {
            method: "DELETE",
            headers: asGabriel,
          }),
      ],
    ] as const) {
      test(`attachment_upload on ${label} is not_found, with no staging row and no object written`, async () => {
        const { token, task, asGabriel } = await team();
        expect((await hide(asGabriel, task)).status).toBe(200);
        const before = await objectCount();
        const refused = await toolError(token, "attachment_upload", {
          taskId: task.id,
          fileName: "print.png",
          contentType: "image/png",
          contentBase64: Buffer.from(bytesOf(1024, 3)).toString("base64"),
        });
        expect(refused.code).toBe("not_found");
        expect(await attachmentRows()).toBe(0);
        expect(await objectCount()).toBe(before);
      });
    }

    test("criterion 7: a 6 MB base64 call is refused and points at the two-step path, writing nothing", async () => {
      const { token, task } = await team();
      const refused = await toolError(token, "attachment_upload", {
        taskId: task.id,
        fileName: "grande.bin",
        contentBase64: Buffer.from(bytesOf(6 * MB)).toString("base64"),
      });
      expect(refused.code).toBe("unprocessable");
      expect(refused.message).toContain("attachment_upload_begin");
      expect(await attachmentRows()).toBe(0);
    });

    test("begin refuses a file over the full limit before any URL exists", async () => {
      const { token, task } = await team();
      const refused = await toolError(token, "attachment_upload_begin", {
        taskId: task.id,
        fileName: "grande.zip",
        size: 100 * MB + 1,
      });
      expect(refused.code).toBe("unprocessable");
      expect(await attachmentRows()).toBe(0);
    });

    test("criterion 3: a key that cannot see the task gets not_found from every attachment tool", async () => {
      const { token, anaToken, task } = await team();
      const created = await toolData<{ created: Attachment }>(
        token,
        "attachment_upload",
        { taskId: task.id, fileName: "a.txt", contentBase64: "YWJj" },
      );
      const pending = await toolData<Begun>(token, "attachment_upload_begin", {
        taskId: task.id,
        fileName: "b.txt",
        size: 3,
      });
      for (const [name, args] of [
        ["task_attachments_list", { taskId: task.id }],
        ["attachment_url", { attachmentId: created.created.id }],
        ["attachment_upload_complete", { attachmentId: pending.created.id }],
        [
          "attachment_delete",
          { attachmentId: created.created.id, confirm: true },
        ],
        [
          "attachment_upload",
          { taskId: task.id, fileName: "c.txt", contentBase64: "YWJj" },
        ],
        [
          "attachment_upload_begin",
          { taskId: task.id, fileName: "c.txt", size: 3 },
        ],
      ] as const) {
        const refused = await toolError(anaToken, name, args);
        expect(refused.code).toBe("not_found");
      }
      expect(
        await toolError(anaToken, "task_get", { taskId: task.id }),
      ).toEqual(expect.objectContaining({ code: "not_found" }));
    });

    test("task_get carries the attachment count and list; delete needs confirm and leaves the list", async () => {
      const { token, task } = await team();
      const created = await toolData<{ created: Attachment }>(
        token,
        "attachment_upload",
        { taskId: task.id, fileName: "a.txt", contentBase64: "YWJj" },
      );
      const read = await toolData<{
        attachmentsCount: number;
        attachments: Attachment[];
      }>(token, "task_get", { taskId: task.id });
      expect(read.attachmentsCount).toBe(1);
      expect(read.attachments.map((a) => a.id)).toEqual([created.created.id]);

      const listed = await toolData<{ data: Attachment[] }>(
        token,
        "task_attachments_list",
        { taskId: task.id },
      );
      expect(listed.data.map((a) => a.fileName)).toEqual(["a.txt"]);

      const unconfirmed = await toolError(token, "attachment_delete", {
        attachmentId: created.created.id,
      });
      expect(unconfirmed.code).toBe("confirmation_required");
      const deleted = await toolData<{ before: Attachment; after: null }>(
        token,
        "attachment_delete",
        { attachmentId: created.created.id, confirm: true },
      );
      expect(deleted.before.id).toBe(created.created.id);
      expect(deleted.after).toBeNull();
      const after = await toolData<{ attachmentsCount: number }>(
        token,
        "task_get",
        { taskId: task.id },
      );
      expect(after.attachmentsCount).toBe(0);
    });

    test("task_get lists the attachments in the snapshot that checked the task, so nothing added after it leaks", async () => {
      const { token, task } = await team();
      const owner = await prisma.task.findUniqueOrThrow({
        where: { id: BigInt(task.id) },
        select: { createdById: true },
      });
      // NOTE: the table is held so task_get stops inside its read; meanwhile the task goes to the trash
      // (the reader loses it) and a file is added. The answer must be the task as it was when it was
      // checked, without that file.
      let reading: Promise<{ attachments: Attachment[] }> | undefined;
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE attachments IN ACCESS EXCLUSIVE MODE`;
          reading = toolData<{ attachments: Attachment[] }>(token, "task_get", {
            taskId: task.id,
          });
          for (;;) {
            const [waiting] = await prisma.$queryRaw<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM pg_locks
              WHERE NOT granted AND relation = 'attachments'::regclass
            `;
            if ((waiting?.n ?? 0) > 0) break;
            await Bun.sleep(10);
          }
          await tx.attachment.create({
            data: {
              orgId: 1n,
              taskId: BigInt(task.id),
              uploadedById: owner.createdById,
              uploadedVia: "WEB",
              storageKey: "attachments/depois-da-checagem",
              fileName: "secreto.pdf",
              contentType: "application/pdf",
              size: 3,
              status: "READY",
              completedAt: new Date(),
            },
          });
          await tx.task.update({
            where: { id: BigInt(task.id) },
            data: { deletedAt: new Date() },
          });
        },
        { timeout: 20_000 },
      );
      const read = await (reading as Promise<{ attachments: Attachment[] }>);
      expect(read.attachments.map((a) => a.fileName)).toEqual([]);
    });

    test("attachment_upload holds no transaction while the bytes go to the bucket", async () => {
      const { token, task } = await team();
      const held = await holdingBucket();
      try {
        const call = toolData<{ created: Attachment }>(
          token,
          "attachment_upload",
          { taskId: task.id, fileName: "a.txt", contentBase64: "YWJj" },
        );
        await held.putSeen;
        expect(await openTransactions()).toBe(0);
        held.release();
        expect((await call).created.status).toBe("READY");
      } finally {
        await held.stop();
      }
    });
  });
});
