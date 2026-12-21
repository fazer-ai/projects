import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import config from "@/config";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import { people, postTaskComment } from "./helpers/collaboration";
import { json } from "./helpers/principals";
import {
  createProject,
  createTask,
  type Headers,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
  TASKS,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1317. A file still uploading never changes task under a merge or its undo:
// both refuse while one is in flight on the task that would lose it, and publishing refuses a file
// that is on another task than the one its upload began on. The services are called directly where
// the route needs a bucket, since none of this reaches it.

const { beginUpload, completeUpload } = await import(
  "@/api/features/attachments/attachments.service"
);
const { finishStaged } = await import(
  "@/api/features/attachments/attachments.server-write"
);

const merge = (headers: Headers, id: string, body: Record<string, unknown>) =>
  json(`${TASKS}/${id}/merge`, "POST", body, headers);
const unmerge = (headers: Headers, id: string) =>
  json(`${TASKS}/${id}/unmerge`, "POST", {}, headers);

async function codeOf(res: Response) {
  const body = (await res.json()) as { code?: string };
  return `${res.status} ${body.code ?? ""}`;
}

function actorOf(userId: bigint) {
  return {
    viewer: { userId, visibleAs: userId, isAdmin: false, orgId: 1n },
    via: "WEB" as const,
    kind: "HUMAN" as const,
    timezone: "America/Sao_Paulo",
  };
}

const ruleOf = (work: Promise<unknown>) =>
  work.then(
    () => "published",
    (error: { rule?: string }) => error.rule ?? String(error),
  );

async function pendingOn(
  taskId: bigint,
  userId: bigint,
  extra: { commentId?: bigint; uploadTaskId?: bigint } = {},
) {
  return inOrganization(1n, () =>
    prisma.attachment.create({
      data: {
        orgId: 1n,
        taskId,
        uploadTaskId: extra.uploadTaskId ?? taskId,
        commentId: extra.commentId ?? null,
        uploadedById: userId,
        uploadedVia: "WEB",
        storageKey: `attachments/${crypto.randomUUID()}`,
        fileName: "a.txt",
        contentType: "text/plain",
        size: 3,
      },
      select: { id: true },
    }),
  );
}

describeIntegration("a merge and a file in flight (#1317)", () => {
  // NOTE: the declaration reads the attachment settings; no bucket is reached by anything here.
  const saved = config.attachments;
  beforeAll(async () => {
    await snapshotSeedStatuses();
    config.attachments ??= {
      endpoint: "http://127.0.0.1:1",
      bucket: "unset",
      accessKeyId: "unset",
      secretAccessKey: "unset",
      region: "auto",
      maxBytes: 100_000_000,
      inlineMaxBytes: 5_000_000,
      urlTtlSeconds: 900,
    };
  });
  beforeEach(resetTaskFixtures);
  afterAll(async () => {
    config.attachments = saved;
    await resetTaskFixtures();
  });

  test("a merge is refused with 409 uploads_pending while a file is uploading to the source, and its dry run says so (bug: a private file finishing on the public task)", async () => {
    const { asGabriel, gabriel } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const source = await createTask(asGabriel, {
      title: "Fonte",
      projectId: project.id,
    });
    const target = await createTask(asGabriel, {
      title: "Alvo",
      projectId: project.id,
    });
    const pending = await pendingOn(BigInt(source.id), gabriel.id);
    expect(
      await codeOf(await merge(asGabriel, source.id, { intoId: target.id })),
    ).toBe("409 uploads_pending");
    const preview = await okJson<{ refusal: string | null }>(
      await merge(asGabriel, source.id, { intoId: target.id, dryRun: true }),
    );
    expect(preview.refusal).toBe("uploads_pending");
    expect(
      (
        await prisma.task.findUniqueOrThrow({
          where: { id: BigInt(source.id) },
        })
      ).mergedIntoId,
    ).toBeNull();

    // NOTE: once the file is finished (or gone), the merge goes through.
    await prisma.attachment.update({
      where: { id: pending.id },
      data: { status: "READY", completedAt: new Date() },
    });
    await okJson(await merge(asGabriel, source.id, { intoId: target.id }));
  });

  test("an undo is refused with 409 uploads_pending while a file of a thread it would carry back is uploading (bug: a reply's file finishing on the task it went back to)", async () => {
    const { asGabriel, gabriel } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const source = await createTask(asGabriel, {
      title: "Fonte",
      projectId: project.id,
    });
    const target = await createTask(asGabriel, {
      title: "Alvo",
      projectId: project.id,
    });
    const root = await okJson<{ id: string }>(
      await postTaskComment(asGabriel, source.id, { body: "na fonte" }),
      201,
    );
    await okJson(await merge(asGabriel, source.id, { intoId: target.id }));
    const reply = await okJson<{ id: string }>(
      await json(
        `/api/v1/comments/${root.id}/replies`,
        "POST",
        { body: "com arquivo" },
        asGabriel,
      ),
      201,
    );
    // NOTE: a file of the target's own, outside the thread, does not hold the undo.
    const own = await pendingOn(BigInt(target.id), gabriel.id);
    await pendingOn(BigInt(target.id), gabriel.id, {
      commentId: BigInt(reply.id),
    });
    expect(await codeOf(await unmerge(asGabriel, source.id))).toBe(
      "409 uploads_pending",
    );
    expect(
      (
        await prisma.task.findUniqueOrThrow({
          where: { id: BigInt(source.id) },
        })
      ).mergedIntoId,
    ).toBe(BigInt(target.id));
    await prisma.attachment.updateMany({
      where: { commentId: BigInt(reply.id) },
      data: { deletedAt: new Date() },
    });
    await okJson(await unmerge(asGabriel, source.id));
    expect(
      (await prisma.attachment.findUniqueOrThrow({ where: { id: own.id } }))
        .taskId,
    ).toBe(BigInt(target.id));
  });

  // NOTE: fazer-ai/projects#1317. An upload that can never finish (past the hour, its URL dead) holds
  // nothing: the merge and the undo make it a tombstone, as the sweep would, keys kept for the sweep's
  // deletes. With attachments turned off no sweep runs, and the row used to hold the task for good.
  test("with attachments turned off, an abandoned upload no longer holds the merge or its undo: it becomes a tombstone with its keys, the dry run writes nothing, and a fresh one still holds (bug: a task that could never be merged again)", async () => {
    const { asGabriel, gabriel } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const source = await createTask(asGabriel, {
      title: "Fonte",
      projectId: project.id,
    });
    const target = await createTask(asGabriel, {
      title: "Alvo",
      projectId: project.id,
    });
    const hoursAgo = (hours: number) =>
      new Date(Date.now() - hours * 60 * 60_000);
    const abandon = (id: bigint) =>
      prisma.attachment.update({
        where: { id },
        data: {
          createdAt: hoursAgo(3),
          writableUntil: hoursAgo(2),
          uploadKey: `uploads/${crypto.randomUUID()}`,
        },
        select: { storageKey: true, uploadKey: true },
      });
    const row = (id: bigint) =>
      prisma.attachment.findUniqueOrThrow({
        where: { id },
        select: {
          taskId: true,
          status: true,
          sweptAt: true,
          deletedAt: true,
          objectDeletedAt: true,
          storageKey: true,
          uploadKey: true,
        },
      });
    const root = await okJson<{ id: string }>(
      await postTaskComment(asGabriel, source.id, { body: "na fonte" }),
      201,
    );
    const before = config.attachments;
    config.attachments = null;
    try {
      const stale = await pendingOn(BigInt(source.id), gabriel.id);
      const keys = await abandon(stale.id);
      const fresh = await pendingOn(BigInt(source.id), gabriel.id);
      // NOTE: one still inside its hour may yet finish, once attachments are back: it holds.
      expect(
        await codeOf(await merge(asGabriel, source.id, { intoId: target.id })),
      ).toBe("409 uploads_pending");
      await prisma.attachment.update({
        where: { id: fresh.id },
        data: { status: "READY", completedAt: new Date() },
      });
      const preview = await okJson<{ refusal: string | null }>(
        await merge(asGabriel, source.id, { intoId: target.id, dryRun: true }),
      );
      expect(preview.refusal).toBeNull();
      expect((await row(stale.id)).sweptAt).toBeNull();

      await okJson(await merge(asGabriel, source.id, { intoId: target.id }));
      const swept = await row(stale.id);
      expect(swept.sweptAt).not.toBeNull();
      expect(swept.deletedAt).not.toBeNull();
      expect(swept.objectDeletedAt).toBeNull();
      expect([swept.storageKey, swept.uploadKey]).toEqual([
        keys.storageKey,
        keys.uploadKey,
      ]);

      // NOTE: the undo, for a file of a thread it carries back.
      const reply = await okJson<{ id: string }>(
        await json(
          `/api/v1/comments/${root.id}/replies`,
          "POST",
          { body: "com arquivo" },
          asGabriel,
        ),
        201,
      );
      const onReply = await pendingOn(BigInt(target.id), gabriel.id, {
        commentId: BigInt(reply.id),
      });
      await abandon(onReply.id);
      await okJson(await unmerge(asGabriel, source.id));
      const back = await row(onReply.id);
      expect(back.sweptAt).not.toBeNull();
      expect(back.taskId).toBe(BigInt(source.id));
    } finally {
      config.attachments = before;
    }
  });

  test("an upload records the task it began on, and publishing a file that is on another task by then is refused, through complete and the server's own write (bug: a pending file finishing in front of another audience)", async () => {
    const { asGabriel, gabriel } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const began = await createTask(asGabriel, {
      title: "Começou aqui",
      projectId: project.id,
    });
    const other = await createTask(asGabriel, {
      title: "Outra",
      projectId: project.id,
    });
    const actor = actorOf(gabriel.id);
    const begun = await inOrganization(1n, () =>
      prisma.$transaction((tx) =>
        beginUpload(
          BigInt(began.id),
          { fileName: "a.txt", contentType: "text/plain", size: 3 },
          actor,
          tx,
        ),
      ),
    );
    const id = BigInt(begun.id);
    expect(
      (await prisma.attachment.findUniqueOrThrow({ where: { id } }))
        .uploadTaskId,
    ).toBe(BigInt(began.id));
    // NOTE: carried to another task as a release before this one could.
    await prisma.attachment.update({
      where: { id },
      data: { taskId: BigInt(other.id) },
    });
    expect(
      await inOrganization(1n, () =>
        ruleOf(
          prisma.$transaction((tx) =>
            completeUpload(
              id,
              { key: `attachments/${crypto.randomUUID()}`, sha256: "0" },
              actor,
              tx,
            ),
          ),
        ),
      ),
    ).toBe("task_changed");

    const staged = await pendingOn(BigInt(other.id), gabriel.id, {
      uploadTaskId: BigInt(began.id),
    });
    expect(
      await inOrganization(1n, () =>
        ruleOf(
          prisma.$transaction((tx) =>
            finishStaged(
              tx,
              { id: staged.id, taskId: BigInt(began.id) },
              { id: BigInt(began.id), projectId: BigInt(project.id) },
              {
                uploadedById: gabriel.id,
                via: "MCP",
                orgId: 1n,
                externalSource: null,
                externalId: null,
              },
            ),
          ),
        ),
      ),
    ).toBe("task_changed");
  });
});
