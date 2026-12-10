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
import { runInOrganization } from "@/api/lib/org-context";
import config from "@/config";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { bucket, bucketUp, uploadFile } from "./helpers/attachments";
import { postLink, postTaskComment } from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#949 (docs/portability.md 4.1, 4.6, 10.2 and 10.3). The archive uploaded by a
// presigned PUT, the run's objects deleted when it ends, the sweep of abandoned and failed runs, and the
// undo: every row of the run through its own soft removal, nothing purged, a row moved since left where
// it is, and what was added on top in the preview and in the trash with what holds it.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const { openStream, readAllStream } = await import(
  "@/api/features/portability/exports.storage"
);
const { eraseAccount } = await import(
  "@/api/features/deletion/account-erasure"
);
const { scanClient } = await import("@/api/lib/cross-org");
const { sweepImports } = await import(
  "@/api/features/portability/imports.sweep"
);

type Run = {
  id: string;
  status: string;
  scope: string | null;
  error: string | null;
  report: {
    undo?: { removed: Record<string, number>; left: Record<string, number> };
  } | null;
};
type Upload = {
  url: string;
  method: string;
  headers: Record<string, string>;
};

const originalExportsDir = config.exports.dir;
let dir = "";

const tick = () => runTickOnce({ now: new Date(Date.now() + 60 * 60_000) });

const inOrg = (cookie: string, slug: string) => ({
  ...withCookie(cookie),
  "X-Organization": slug,
  "X-Organization-Id": `${slug}:`,
});

async function archiveOf(headers: Record<string, string>) {
  const asked = await okJson<{ id: string }>(
    await json("/api/v1/exports", "POST", { scope: "organization" }, headers),
    202,
  );
  for (let i = 0; i < 40; i++) {
    const row = await prisma.export.findUnique({
      where: { id: BigInt(asked.id) },
    });
    if (row?.status === "READY" && row.storageKey) {
      const stream = await openStream("bucket", row.storageKey);
      if (!stream) throw new Error("the export has no object");
      return readAllStream(stream);
    }
    await tick();
  }
  throw new Error(`export ${asked.id} did not settle`);
}

async function uploaded(
  headers: Record<string, string>,
  bytes: Uint8Array,
): Promise<Run> {
  const run = await okJson<Run & { uploadKey?: string }>(
    await json(
      "/api/v1/imports",
      "POST",
      { source: "projects", input: { upload: true } },
      headers,
    ),
    201,
  );
  expect(run.status).toBe("UPLOADING");
  // NOTE: the run's object is named on its row before any address to write it exists.
  const row = await prisma.import.findUniqueOrThrow({
    where: { id: BigInt(run.id) },
  });
  expect(row.uploadKey).toMatch(/^imports\/[0-9a-f-]+\/archive\.zip$/);
  expect(keyOf(row)).toBe(row.uploadKey ?? "");
  const begun = await okJson<{ upload: Upload }>(
    await json(
      `/api/v1/imports/${run.id}/upload/begin`,
      "POST",
      { size: bytes.byteLength },
      headers,
    ),
  );
  const put = await Bun.fetch(begun.upload.url, {
    method: "PUT",
    headers: begun.upload.headers,
    body: bytes as BodyInit,
  });
  expect(put.status).toBe(200);
  return okJson<Run>(
    await json(
      `/api/v1/imports/${run.id}/upload/complete`,
      "POST",
      {},
      headers,
    ),
  );
}

async function applied(headers: Record<string, string>, id: string) {
  expect(
    (
      await json(
        `/api/v1/imports/${id}/apply`,
        "POST",
        {},
        { ...headers, "Idempotency-Key": `apply-${id}` },
      )
    ).status,
  ).toBe(202);
  return settle(headers, id, "APPLYING");
}

async function settle(
  headers: Record<string, string>,
  id: string,
  from: string,
) {
  for (let i = 0; i < 60; i++) {
    const run = await okJson<Run>(
      await api(`/api/v1/imports/${id}`, { headers }),
    );
    const undoing =
      from === "UNDOING" && (run.status === "DONE" || run.status === "FAILED");
    if (run.status !== "APPLYING" && !undoing) return run;
    await tick();
  }
  throw new Error(`import ${id} did not settle`);
}

const keyOf = (row: { options: unknown }) =>
  (row.options as { upload: { key: string } }).upload.key;

async function objectGone(key: string) {
  return !(await bucket.exists(key));
}

async function world() {
  const dona = await createHuman({
    email: "dona@example.com",
    handle: "dona",
    orgRole: "owner",
  });
  const bia = await createHuman({ email: "bia@example.com", handle: "bia" });
  const cookie = await sessionCookieFor(dona);
  const biaCookie = await sessionCookieFor(bia);
  await openOrganization(2n, "outra");
  await prisma.organizationMember.createMany({
    data: [
      { orgId: 2n, userId: dona.id, role: "owner" },
      { orgId: 2n, userId: bia.id, role: "member" },
    ],
  });
  return {
    dona,
    bia,
    cookie,
    h1: withCookie(cookie),
    h2: inOrg(cookie, "outra"),
    bia2: inOrg(biaCookie, "outra"),
  };
}

describeIntegration("the import's upload, sweep and undo (#949)", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
    dir = await mkdtemp(join(tmpdir(), "imports-upload-test-"));
    config.exports.dir = join(dir, "exports");
  });
  const clear = async () => {
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
    await prisma.$executeRaw`DELETE FROM "import_items"`;
    await prisma.$executeRaw`DELETE FROM "imports"`;
    await prisma.$executeRaw`DELETE FROM "exports"`;
    await prisma.$executeRaw`DELETE FROM "activities" WHERE org_id <> 1`;
    await dropOtherOrganizations();
    await resetTaskFixtures();
  };
  beforeEach(clear);
  afterEach(clear);
  afterAll(async () => {
    config.exports.dir = originalExportsDir;
    await rm(dir, { recursive: true, force: true });
  });

  test("an archive sent by a presigned PUT reaches review like an export, and its objects go when the run is done", async () => {
    if (!bucketUp) return;
    const w = await world();
    const p = await createProject(w.h1, { title: "Origem" });
    await createTask(w.h1, { title: "Uma", projectId: p.id });
    const bytes = await archiveOf(w.h1);
    const run = await uploaded(w.h2, bytes);
    expect(run.status).toBe("REVIEW");
    expect(run.scope).toBe("organization");
    const row = await prisma.import.findUniqueOrThrow({
      where: { id: BigInt(run.id) },
    });
    const key = keyOf(row);
    expect(await bucket.exists(key)).toBe(true);
    // NOTE: with a bucket, the app's own PUT takes nothing.
    expect(
      (
        await api(`/api/v1/imports/${run.id}/upload`, {
          method: "PUT",
          headers: { ...w.h2, "content-type": "application/zip" },
          body: bytes as BodyInit,
        })
      ).status,
    ).toBe(409);
    // NOTE: a second complete finds nothing waiting.
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/upload/complete`,
          "POST",
          {},
          w.h2,
        )
      ).status,
    ).toBe(409);
    // NOTE: another replica has no copy of its own: it takes the bucket's, checked against the completion.
    await rm(row.archivePath as string, { force: true });
    const done = await applied(w.h2, run.id);
    expect(done.status).toBe("DONE");
    expect(await objectGone(key)).toBe(true);
    expect(
      await prisma.task.count({ where: { orgId: 2n, title: "Uma" } }),
    ).toBe(1);
  });

  test("with no bucket, the archive is sent to the app's own PUT and kept under EXPORTS_DIR until the run ends", async () => {
    if (!bucketUp) return;
    const w = await world();
    const p = await createProject(w.h1, { title: "Sem bucket" });
    await createTask(w.h1, { title: "No disco", projectId: p.id });
    const bytes = await archiveOf(w.h1);
    const settings = config.attachments;
    config.attachments = null as never;
    try {
      const run = await okJson<Run>(
        await json(
          "/api/v1/imports",
          "POST",
          { source: "projects", input: { upload: true } },
          w.h2,
        ),
        201,
      );
      const begun = await okJson<{ upload: Upload }>(
        await json(
          `/api/v1/imports/${run.id}/upload/begin`,
          "POST",
          { size: bytes.byteLength },
          w.h2,
        ),
      );
      // NOTE: through this server, an archive is held to what its body limit takes.
      expect(
        (
          await json(
            `/api/v1/imports/${run.id}/upload/begin`,
            "POST",
            { size: 129 * 1024 ** 2 },
            w.h2,
          )
        ).status,
      ).toBe(422);
      const target = new URL(begun.upload.url);
      const path = `${target.pathname}${target.search}`;
      expect(path).toBe(`/api/v1/imports/${run.id}/upload?org=outra`);
      // NOTE: someone else may not write it.
      expect(
        (
          await api(path, {
            method: "PUT",
            headers: { ...w.bia2, "content-type": "application/zip" },
            body: bytes as BodyInit,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await api(path, {
            method: "PUT",
            headers: { ...withCookie(w.cookie), ...begun.upload.headers },
            body: bytes as BodyInit,
          })
        ).status,
      ).toBe(204);
      const row = await prisma.import.findUniqueOrThrow({
        where: { id: BigInt(run.id) },
      });
      const local = join(config.exports.dir, keyOf(row));
      expect(await Bun.file(local).exists()).toBe(true);
      const parsed = await okJson<Run>(
        await json(
          `/api/v1/imports/${run.id}/upload/complete`,
          "POST",
          {},
          w.h2,
        ),
      );
      expect(parsed.status).toBe("REVIEW");
      const canceled = await okJson<Run>(
        await api(`/api/v1/imports/${run.id}`, {
          method: "DELETE",
          headers: w.h2,
        }),
      );
      expect(canceled.status).toBe("CANCELED");
      expect(await Bun.file(local).exists()).toBe(false);
    } finally {
      config.attachments = settings;
    }
  });

  test("an upload of another size is refused, a cancelled run takes its objects, and a member's organization archive is refused and cancelled", async () => {
    if (!bucketUp) return;
    const w = await world();
    const bytes = await archiveOf(w.h1);
    const run = await okJson<Run>(
      await json(
        "/api/v1/imports",
        "POST",
        { source: "projects", input: { upload: true } },
        w.h2,
      ),
      201,
    );
    const begun = await okJson<{ upload: Upload }>(
      await json(
        `/api/v1/imports/${run.id}/upload/begin`,
        "POST",
        { size: bytes.byteLength + 10 },
        w.h2,
      ),
    );
    // NOTE: with a bucket, the app's own PUT takes nothing.
    expect(
      (
        await api(`/api/v1/imports/${run.id}/upload`, {
          method: "PUT",
          headers: { ...w.h2, "content-type": "application/zip" },
          body: new Uint8Array(bytes.byteLength + 10) as BodyInit,
        })
      ).status,
    ).toBe(409);
    // NOTE: the size is signed into the PUT, so the bucket takes no other length.
    const put = await Bun.fetch(begun.upload.url, {
      method: "PUT",
      headers: begun.upload.headers,
      body: bytes as BodyInit,
    });
    expect(put.status).not.toBe(200);
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/upload/complete`,
          "POST",
          {},
          w.h2,
        )
      ).status,
    ).toBe(422);
    const canceled = await okJson<Run>(
      await api(`/api/v1/imports/${run.id}`, {
        method: "DELETE",
        headers: w.h2,
      }),
    );
    expect(canceled.status).toBe("CANCELED");
    // NOTE: bia is a member, not an admin: the organization's archive is not hers to import.
    const hers = await okJson<Run>(
      await json(
        "/api/v1/imports",
        "POST",
        { source: "projects", input: { upload: true } },
        w.bia2,
      ),
      201,
    );
    const target = await okJson<{ upload: Upload }>(
      await json(
        `/api/v1/imports/${hers.id}/upload/begin`,
        "POST",
        { size: bytes.byteLength },
        w.bia2,
      ),
    );
    await Bun.fetch(target.upload.url, {
      method: "PUT",
      headers: target.upload.headers,
      body: bytes as BodyInit,
    });
    const refused = await json(
      `/api/v1/imports/${hers.id}/upload/complete`,
      "POST",
      {},
      w.bia2,
    );
    const row = await prisma.import.findUniqueOrThrow({
      where: { id: BigInt(hers.id) },
    });
    expect(row.status).toBe("CANCELED");
    expect(refused.status).toBe(403);
    expect(await objectGone(keyOf(row))).toBe(true);
  });

  test("a key without the admin scope that uploads an organization's archive is refused, and the run goes with its objects", async () => {
    if (!bucketUp) return;
    const w = await world();
    const bytes = await archiveOf(w.h1);
    const agents = await okJson<{
      data: Array<{ id: string; isDefault: boolean }>;
    }>(await api("/api/v1/agents", { headers: w.h2 }));
    const agent = agents.data.find((a) => a.isDefault)?.id;
    const { token } = await okJson<{ token: string }>(
      await json(
        `/api/v1/agents/${agent}/api-keys`,
        "POST",
        { name: "simples", scopes: ["read", "write"] },
        w.h2,
      ),
      201,
    );
    const byKey = { Authorization: `Bearer ${token}` };
    const run = await okJson<Run>(
      await json(
        "/api/v1/imports",
        "POST",
        { source: "projects", input: { upload: true } },
        byKey,
      ),
      201,
    );
    const begun = await okJson<{ upload: Upload }>(
      await json(
        `/api/v1/imports/${run.id}/upload/begin`,
        "POST",
        { size: bytes.byteLength },
        byKey,
      ),
    );
    expect(
      (
        await Bun.fetch(begun.upload.url, {
          method: "PUT",
          headers: begun.upload.headers,
          body: bytes as BodyInit,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/upload/complete`,
          "POST",
          {},
          byKey,
        )
      ).status,
    ).toBe(403);
    const row = await prisma.import.findUniqueOrThrow({
      where: { id: BigInt(run.id) },
    });
    expect(row.status).toBe("CANCELED");
    expect(await objectGone(keyOf(row))).toBe(true);
  });

  test("the sweep cancels a run left in review for 7 days with its objects, and drops the staging of a failed run after 30 days", async () => {
    if (!bucketUp) return;
    const w = await world();
    const bytes = await archiveOf(w.h1);
    const run = await uploaded(w.h2, bytes);
    const id = BigInt(run.id);
    const row = await prisma.import.findUniqueOrThrow({ where: { id } });
    const eightDays = new Date(Date.now() - 8 * 24 * 60 * 60_000);
    await prisma.$executeRaw`UPDATE imports SET updated_at = ${eightDays} WHERE id = ${id}`;
    await runInOrganization(2n, null, () => sweepImports());
    const swept = await prisma.import.findUniqueOrThrow({ where: { id } });
    expect(swept.status).toBe("CANCELED");
    // NOTE: the read says why (Codex r8 on #977).
    expect(
      (
        await okJson<{ error: string | null }>(
          await api(`/api/v1/imports/${run.id}`, { headers: w.h2 }),
        )
      ).error,
    ).toBe("abandoned");
    expect(await objectGone(keyOf(row))).toBe(true);
    expect(await Bun.file(row.archivePath as string).exists()).toBe(false);
    // NOTE: a run that failed after writing keeps its staging for 30 days, then only the undo remains.
    const again = await uploaded(w.h2, bytes);
    const againId = BigInt(again.id);
    await prisma.import.update({
      where: { id: againId },
      data: {
        status: "FAILED",
        appliedAt: new Date(),
        finishedAt: new Date(Date.now() - 29 * 24 * 60 * 60_000),
      },
    });
    const kept = await prisma.import.findUniqueOrThrow({
      where: { id: againId },
    });
    await runInOrganization(2n, null, () => sweepImports());
    expect(await bucket.exists(keyOf(kept))).toBe(true);
    expect(
      (
        await okJson<{ resumable: boolean }>(
          await api(`/api/v1/imports/${again.id}`, { headers: w.h2 }),
        )
      ).resumable,
    ).toBe(true);
    await prisma.import.update({
      where: { id: againId },
      data: { finishedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000) },
    });
    await runInOrganization(2n, null, () => sweepImports());
    const cleaned = await prisma.import.findUniqueOrThrow({
      where: { id: againId },
    });
    expect(cleaned.cleanedAt).not.toBeNull();
    expect(cleaned.status).toBe("FAILED");
    // NOTE: the run's read says it can no longer be resumed, only undone (Codex r6 on #977).
    const view = await okJson<{ resumable: boolean }>(
      await api(`/api/v1/imports/${again.id}`, { headers: w.h2 }),
    );
    expect(view.resumable).toBe(false);
    expect(await objectGone(keyOf(kept))).toBe(true);
    expect(
      (
        await json(
          `/api/v1/imports/${again.id}/apply`,
          "POST",
          {},
          { ...w.h2, "Idempotency-Key": `resume-${again.id}` },
        )
      ).status,
    ).toBe(409);
  });

  test("an account erasure cancels the person's waiting upload without reaching the bucket, and the sweep deletes its object after", async () => {
    if (!bucketUp) return;
    const w = await world();
    const bytes = await archiveOf(w.h1);
    const run = await okJson<Run>(
      await json(
        "/api/v1/imports",
        "POST",
        { source: "projects", input: { upload: true } },
        w.bia2,
      ),
      201,
    );
    const begun = await okJson<{ upload: Upload }>(
      await json(
        `/api/v1/imports/${run.id}/upload/begin`,
        "POST",
        { size: bytes.byteLength },
        w.bia2,
      ),
    );
    expect(
      (
        await Bun.fetch(begun.upload.url, {
          method: "PUT",
          headers: begun.upload.headers,
          body: bytes as BodyInit,
        })
      ).status,
    ).toBe(200);
    const id = BigInt(run.id);
    const key = keyOf(await prisma.import.findUniqueOrThrow({ where: { id } }));
    expect(await objectGone(key)).toBe(false);
    // NOTE: a bucket that is down never holds the erasure back: it reaches only the server's own files,
    // and the run's objects wait for the sweep, after the commit (Codex r4 on #977).
    await scanClient().$transaction((tx) =>
      eraseAccount(tx as never, w.bia.id, new Date()),
    );
    expect(
      (await prisma.import.findUniqueOrThrow({ where: { id } })).status,
    ).toBe("CANCELED");
    expect(await objectGone(key)).toBe(false);
    await runInOrganization(2n, null, () => sweepImports());
    expect(await objectGone(key)).toBe(true);
    // NOTE: a PUT only has to start before its address expires, so a large one can still land hours
    // later: the run is cleaned again on every pass for a day past the expiry before it is stamped
    // (Codex r5 on #977).
    const expiredAt = async (hoursAgo: number) => {
      const row = await prisma.import.findUniqueOrThrow({ where: { id } });
      const options = row.options as { upload: Record<string, unknown> };
      await prisma.import.update({
        where: { id },
        data: {
          options: {
            ...options,
            upload: {
              ...options.upload,
              writableUntil: new Date(
                Date.now() - hoursAgo * 60 * 60_000,
              ).toISOString(),
            },
          } as never,
        },
      });
      await runInOrganization(2n, null, () => sweepImports());
      return (await prisma.import.findUniqueOrThrow({ where: { id } }))
        .cleanedAt;
    };
    expect(await expiredAt(2)).toBeNull();
    expect(await expiredAt(25)).not.toBeNull();
  });

  test("the undo trashes every row of the run and what was added on top, purges nothing, and leaves a task moved into a Pessoal", async () => {
    if (!bucketUp) return;
    const w = await world();
    const p = await createProject(w.h1, { title: "Origem" });
    const a = await createTask(w.h1, { title: "Tarefa A", projectId: p.id });
    const b = await createTask(w.h1, { title: "Tarefa B", projectId: p.id });
    const c = await createTask(w.h1, { title: "Tarefa C", projectId: p.id });
    await okJson(
      await postTaskComment(w.h1, a.id, { body: "um comentário" }),
      201,
    );
    await okJson(await postTaskComment(w.h1, c.id, { body: "em C" }), 201);
    await okJson(
      await postLink(w.h1, a.id, { kind: "RELATED", toTaskId: b.id }),
      201,
    );
    await uploadFile(w.h1 as never, a.id, {
      fileName: "nota.txt",
      contentType: "text/plain",
      bytes: "nota",
    });
    await okJson(
      await json(
        "/api/v1/saved-views",
        "POST",
        {
          name: "Abertas",
          shared: true,
          filter: { field: "done", op: "eq", value: false },
        },
        w.h1,
      ),
      201,
    );
    // NOTE: a workflow nothing uses, which the undo removes unless the destination added a status.
    await okJson(
      await json("/api/v1/workflows", "POST", { name: "Extra" }, w.h1),
      201,
    );
    const bytes = await archiveOf(w.h1);
    const run = await uploaded(w.h2, bytes);
    expect((await applied(w.h2, run.id)).status).toBe("DONE");
    const extraFlow = await prisma.taskWorkflow.findFirstOrThrow({
      where: { orgId: 2n, name: "Extra" },
    });
    const added = await prisma.taskStatus.create({
      data: {
        orgId: 2n,
        workflowId: extraFlow.id,
        name: "Daqui",
        category: "TODO",
        sortOrder: 99,
      },
    });
    const [p2, a2, c2] = await Promise.all([
      prisma.project.findFirstOrThrow({
        where: { orgId: 2n, title: "Origem" },
      }),
      prisma.task.findFirstOrThrow({ where: { orgId: 2n, title: "Tarefa A" } }),
      prisma.task.findFirstOrThrow({ where: { orgId: 2n, title: "Tarefa C" } }),
    ]);
    // NOTE: added here on top: a task in the imported project and a comment on an imported task.
    const extra = await createTask(w.h2, {
      title: "Nova aqui",
      projectId: p2.number.toString(),
    });
    await okJson(
      await postTaskComment(w.h2, a2.number.toString(), { body: "daqui" }),
      201,
    );
    // NOTE: a reaction here on an imported comment, removed with it and listed (Codex r8 on #977).
    // NOTE: and one on C's comment, which the undo leaves with C once C moved into a Pessoal, so the
    // preview does not count it (Codex r9 on #977).
    for (const body of ["um comentário", "em C"]) {
      const imported = await prisma.comment.findFirstOrThrow({
        where: { orgId: 2n, body },
      });
      await okJson(
        await json(
          `/api/v1/comments/${imported.id}/reactions`,
          "POST",
          { emoji: "👍" },
          w.h2,
        ),
      );
    }
    // NOTE: and one on the imported project itself, which goes with it and never comes back (Codex r4).
    await okJson(
      await api(`/api/v1/projects/${p2.number}/comments`, {
        method: "POST",
        headers: { ...w.h2, "content-type": "application/json" },
        body: JSON.stringify({ body: "no projeto" }),
      }),
      201,
    );
    // NOTE: C moved into Dona's Pessoal since the import: the undo leaves it.
    const pessoal = await prisma.project
      .findFirstOrThrow({
        where: { orgId: 2n, kind: "PERSONAL", ownerId: w.dona.id },
      })
      .catch(async () => {
        await api("/api/v1/projects/tree", { headers: w.h2 });
        return prisma.project.findFirstOrThrow({
          where: { orgId: 2n, kind: "PERSONAL", ownerId: w.dona.id },
        });
      });
    await prisma.task.update({
      where: { id: c2.id },
      data: { projectId: pessoal.id },
    });
    const preview = await okJson<{
      run: { finishedAt: string | null };
      items: Record<string, number>;
      added: {
        tasks: Array<{ id: string; title: string }>;
        comments: number;
        reactions: number;
      };
    }>(await api(`/api/v1/imports/${run.id}/undo`, { headers: w.h2 }));
    expect(preview.items.task).toBe(3);
    expect(preview.added.tasks.map((t) => t.title)).toEqual(["Nova aqui"]);
    expect(preview.added.comments).toBe(2);
    expect(preview.added.reactions).toBe(1);
    // NOTE: bia, a member, cannot see the organization's run at all.
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/undo`,
          "POST",
          {},
          { ...w.bia2, "Idempotency-Key": "bia-undo" },
        )
      ).status,
    ).toBe(404);
    // NOTE: a preview of another finish (the run resumed and finished again since) is refused, and
    // nothing is undone (Codex r14 on #978).
    const stale = await json(
      `/api/v1/imports/${run.id}/undo`,
      "POST",
      { seenFinishedAt: "2000-01-01T00:00:00.000Z" },
      { ...w.h2, "Idempotency-Key": `undo-stale-${run.id}` },
    );
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { code: string }).code).toBe(
      "undo_preview_stale",
    );
    expect(
      (await prisma.import.findUniqueOrThrow({ where: { id: BigInt(run.id) } }))
        .status,
    ).toBe("DONE");
    expect(preview.run.finishedAt).toBeTruthy();
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/undo`,
          "POST",
          { seenFinishedAt: preview.run.finishedAt },
          { ...w.h2, "Idempotency-Key": `undo-${run.id}` },
        )
      ).status,
    ).toBe(202);
    const undone = await settle(w.h2, run.id, "UNDOING");
    expect(undone.status).toBe("UNDONE");
    expect(undone.report?.undo?.left.task).toBe(1);
    // NOTE: the status the destination added keeps its workflow (Codex r7 on #977).
    expect(
      await prisma.taskStatus.findUnique({ where: { id: added.id } }),
    ).not.toBeNull();
    // NOTE: soft removals only: every row is still there.
    const tasks = await prisma.task.findMany({
      where: {
        orgId: 2n,
        title: { in: ["Tarefa A", "Tarefa B", "Tarefa C", "Nova aqui"] },
      },
      select: { title: true, deletedAt: true },
    });
    expect(tasks).toHaveLength(4);
    for (const t of tasks)
      expect(t.deletedAt === null).toBe(t.title === "Tarefa C");
    expect(
      (await prisma.project.findUniqueOrThrow({ where: { id: p2.id } }))
        .deletedAt,
    ).not.toBeNull();
    const extraRow = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, number: BigInt(extra.id) },
    });
    expect(extraRow.title).toBe("Nova aqui");
    expect(
      await prisma.comment.count({
        where: { orgId: 2n, body: "um comentário", deletedAt: null },
      }),
    ).toBe(0);
    expect(
      await prisma.comment.count({
        where: { orgId: 2n, body: "um comentário" },
      }),
    ).toBe(1);
    const file = await prisma.attachment.findFirstOrThrow({
      where: { orgId: 2n, fileName: "nota.txt", status: "READY" },
    });
    expect(file.deletedAt).not.toBeNull();
    expect(
      (
        await prisma.savedView.findFirstOrThrow({
          where: { orgId: 2n, name: "Abertas" },
        })
      ).deletedAt,
    ).not.toBeNull();
    expect(await prisma.entityLink.count({ where: { orgId: 2n } })).toBe(0);
    // NOTE: whoever undid it is named in the run, and an account erasure takes the name out (Codex r7
    // on #977).
    const named = await prisma.import.findUniqueOrThrow({
      where: { id: BigInt(run.id) },
    });
    const dona = w.dona.id.toString();
    expect(JSON.stringify(named.report)).toContain(`"by":"${dona}"`);
    // NOTE: another owner in both organizations, so neither is left without one.
    const outro = await createHuman({
      email: "outro@example.com",
      handle: "outro",
      orgRole: "owner",
    });
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: outro.id, role: "owner" },
    });
    expect(
      await prisma.importItem.count({
        where: { entityType: { endsWith: `_subscription:${dona}` } },
      }),
    ).toBeGreaterThan(0);
    await scanClient().$transaction((tx) =>
      eraseAccount(tx as never, w.dona.id, new Date()),
    );
    const erased = await prisma.import.findUniqueOrThrow({
      where: { id: BigInt(run.id) },
    });
    const left = JSON.stringify([erased.report, erased.options]);
    for (const key of ["by", "userId", "visibleAs"])
      expect(left).not.toContain(`"${key}":"${dona}"`);
    // NOTE: nor the record of the subscriptions the import wrote for her (Codex r13 on #977).
    expect(
      await prisma.importItem.count({
        where: { entityType: { endsWith: `_subscription:${dona}` } },
      }),
    ).toBe(0);
  });

  test("the undo removes what only the run used (a label, a workflow and its statuses, the subscriptions it wrote), and its preview lists each comment added here", async () => {
    if (!bucketUp) return;
    const w = await world();
    const flow = await okJson<{ id: string }>(
      await json("/api/v1/workflows", "POST", { name: "Fluxo P" }, w.h1),
      201,
    );
    const p = await createProject(w.h1, { title: "Com fluxo" });
    await okJson(
      await json(
        `/api/v1/projects/${p.id}/workflow`,
        "PUT",
        { workflowId: flow.id },
        { ...w.h1, "Idempotency-Key": `flow-${p.id}` },
      ),
    );
    const only = await okJson<{ id: string }>(
      await json("/api/v1/labels", "POST", { title: "Só importado" }, w.h1),
      201,
    );
    const shared = await okJson<{ id: string }>(
      await json("/api/v1/labels", "POST", { title: "Ganha vínculo" }, w.h1),
      201,
    );
    await createTask(w.h1, {
      title: "Rotulada",
      projectId: p.id,
      labelIds: [only.id, shared.id],
    });
    // NOTE: a task that will be moved into Dona's Pessoal and trashed there, outside the undo's reach:
    // its label stays (Codex r11 on #977).
    const away = await okJson<{ id: string }>(
      await json("/api/v1/labels", "POST", { title: "Vai ao Pessoal" }, w.h1),
      201,
    );
    await createTask(w.h1, {
      title: "Muda de lugar",
      projectId: p.id,
      labelIds: [away.id],
    });
    // NOTE: a label on a task someone trashes before the undo, which the undo leaves: it stays (Codex
    // r12 on #977).
    const before = await okJson<{ id: string }>(
      await json("/api/v1/labels", "POST", { title: "Lixeira antes" }, w.h1),
      201,
    );
    await createTask(w.h1, {
      title: "Já na lixeira",
      projectId: p.id,
      labelIds: [before.id],
    });
    // NOTE: a third workflow, whose imported project someone removes before the undo: it stays.
    const flowR = await okJson<{ id: string }>(
      await json("/api/v1/workflows", "POST", { name: "Fluxo R" }, w.h1),
      201,
    );
    const r = await createProject(w.h1, { title: "Apagado antes" });
    await okJson(
      await json(
        `/api/v1/projects/${r.id}/workflow`,
        "PUT",
        { workflowId: flowR.id },
        { ...w.h1, "Idempotency-Key": `flow-${r.id}` },
      ),
    );
    await createTask(w.h1, { title: "No apagado", projectId: r.id });
    // NOTE: a second workflow, whose imported project gets a task written here: it stays.
    const flowQ = await okJson<{ id: string }>(
      await json("/api/v1/workflows", "POST", { name: "Fluxo Q" }, w.h1),
      201,
    );
    const q = await createProject(w.h1, { title: "Com tarefa daqui" });
    await okJson(
      await json(
        `/api/v1/projects/${q.id}/workflow`,
        "PUT",
        { workflowId: flowQ.id },
        { ...w.h1, "Idempotency-Key": `flow-${q.id}` },
      ),
    );
    // NOTE: a task that was already in the destination, which takes one of the imported labels.
    const here = await createTask(w.h2, { title: "Já estava" });
    const bytes = await archiveOf(w.h1);
    const run = await uploaded(w.h2, bytes);
    expect((await applied(w.h2, run.id)).status).toBe("DONE");
    const imported = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Rotulada" },
    });
    expect(
      await prisma.entitySubscription.count({
        where: { orgId: 2n, entityType: "TASK", entityId: imported.id },
      }),
    ).toBeGreaterThan(0);
    const sharedHere = await prisma.label.findFirstOrThrow({
      where: { orgId: 2n, title: "Ganha vínculo" },
    });
    await okJson(
      await json(
        `/api/v1/tasks/${here.id}`,
        "PATCH",
        { addLabelIds: [sharedHere.id.toString()] },
        w.h2,
      ),
    );
    // NOTE: Bia writes on the imported task: her subscription is the destination's and stays, and
    // Dona's, which came with the archive and nobody touched, goes (Codex r11 on #977). The start of
    // what she wrote is cut on a code point, never inside the emoji (Codex r11 on #977).
    await okJson(
      await postTaskComment(w.bia2, imported.number.toString(), {
        body: `${"a".repeat(118)}😀 e mais`,
      }),
      201,
    );
    const qHere = await prisma.project.findFirstOrThrow({
      where: { orgId: 2n, title: "Com tarefa daqui" },
    });
    await createTask(w.h2, {
      title: "Escrita aqui",
      projectId: qHere.number.toString(),
    });
    const trashedBefore = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Já na lixeira" },
    });
    expect(
      (
        await json(
          `/api/v1/tasks/${trashedBefore.number}`,
          "DELETE",
          undefined,
          w.h2,
        )
      ).status,
    ).toBeLessThan(300);
    const removedBefore = await prisma.project.findFirstOrThrow({
      where: { orgId: 2n, title: "Apagado antes" },
    });
    expect(
      (
        await json(
          `/api/v1/projects/${removedBefore.number}`,
          "DELETE",
          undefined,
          { ...w.h2, "Idempotency-Key": `del-${removedBefore.id}` },
        )
      ).status,
    ).toBeLessThan(300);
    // NOTE: a subscription the import did not write, with old moments, on a project the undo removes:
    // it stays (Codex r12 on #977).
    const pHere = await prisma.project.findFirstOrThrow({
      where: { orgId: 2n, title: "Com fluxo" },
    });
    await prisma.entitySubscription.create({
      data: {
        orgId: 2n,
        entityType: "PROJECT",
        entityId: pHere.id,
        userId: w.bia.id,
        reasons: ["MANUAL"],
        createdAt: new Date("2020-01-01T00:00:00Z"),
        updatedAt: new Date("2020-01-01T00:00:00Z"),
      },
    });
    const moved = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Muda de lugar" },
    });
    const pessoal = await prisma.project.findFirstOrThrow({
      where: { orgId: 2n, kind: "PERSONAL", ownerId: w.dona.id },
    });
    await okJson(
      await json(
        `/api/v1/tasks/${moved.number}/move`,
        "POST",
        { projectId: pessoal.number.toString() },
        { ...w.h2, "Idempotency-Key": `move-${moved.id}` },
      ),
    );
    expect(
      (await json(`/api/v1/tasks/${moved.number}`, "DELETE", undefined, w.h2))
        .status,
    ).toBeLessThan(300);
    const preview = await okJson<{
      added: {
        comments: number;
        commentList: Array<{
          on: string;
          id: string;
          title: string;
          excerpt: string;
        }>;
      };
    }>(await api(`/api/v1/imports/${run.id}/undo`, { headers: w.h2 }));
    expect(preview.added.comments).toBe(1);
    expect(preview.added.commentList).toEqual([
      {
        on: "task",
        id: imported.number.toString(),
        title: "Rotulada",
        excerpt: `${"a".repeat(118)}😀…`,
      },
    ]);
    const importedFlow = await prisma.taskWorkflow.findFirstOrThrow({
      where: { orgId: 2n, name: "Fluxo P" },
    });
    const flowStatuses = await prisma.taskStatus.count({
      where: { workflowId: importedFlow.id },
    });
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/undo`,
          "POST",
          {},
          { ...w.h2, "Idempotency-Key": `undo-${run.id}` },
        )
      ).status,
    ).toBe(202);
    const undone = await settle(w.h2, run.id, "UNDOING");
    expect(undone.status).toBe("UNDONE");
    expect(
      await prisma.label.count({ where: { orgId: 2n, title: "Só importado" } }),
    ).toBe(0);
    expect(
      await prisma.label.count({
        where: { orgId: 2n, title: "Ganha vínculo" },
      }),
    ).toBe(1);
    expect(
      await prisma.label.count({
        where: { orgId: 2n, title: "Vai ao Pessoal" },
      }),
    ).toBe(1);
    expect(
      await prisma.taskWorkflow.count({
        where: { orgId: 2n, name: "Fluxo Q" },
      }),
    ).toBe(1);
    expect(
      await prisma.label.count({
        where: { orgId: 2n, title: "Lixeira antes" },
      }),
    ).toBe(1);
    expect(
      await prisma.taskWorkflow.count({
        where: { orgId: 2n, name: "Fluxo R" },
      }),
    ).toBe(1);
    expect(
      await prisma.entitySubscription.count({
        where: {
          orgId: 2n,
          entityType: "PROJECT",
          entityId: pHere.id,
          userId: w.bia.id,
        },
      }),
    ).toBe(1);
    // NOTE: the project moved off Fluxo P records the change (Codex r14 on #977).
    const switched = await prisma.activity.findMany({
      where: {
        orgId: 2n,
        entityType: "PROJECT",
        entityId: pHere.id,
        action: "project.updated",
      },
      select: { before: true },
    });
    expect(
      switched.some(
        (a) =>
          (a.before as { workflowId?: string } | null)?.workflowId ===
          importedFlow.id.toString(),
      ),
    ).toBe(true);
    // NOTE: the statuses that went with Fluxo P are counted as removed, in the transaction that
    // removed them.
    expect(undone.report?.undo?.removed.status).toBe(flowStatuses);
    expect(
      await prisma.taskWorkflow.findUnique({ where: { id: importedFlow.id } }),
    ).toBeNull();
    expect(
      await prisma.taskStatus.count({ where: { workflowId: importedFlow.id } }),
    ).toBe(0);
    // NOTE: a restore (the destination had no shared project): the archive's default workflow became
    // the organization's default, which stays (4.6), Fluxo Q, which a task written here uses, and
    // Fluxo R, whose project someone else removed.
    expect(undone.report?.undo?.left.workflow).toBe(3);
    expect(undone.report?.undo?.left.label ?? 0).toBe(3);
    expect(
      (
        await prisma.entitySubscription.findMany({
          where: { orgId: 2n, entityType: "TASK", entityId: imported.id },
          select: { userId: true },
        })
      ).map((r) => r.userId),
    ).toEqual([w.bia.id]);
    // NOTE: the trashed task still has a status, of the organization's default workflow now.
    const trashed = await prisma.task.findUniqueOrThrow({
      where: { id: imported.id },
      select: {
        deletedAt: true,
        status: { select: { workflow: { select: { isDefault: true } } } },
      },
    });
    expect(trashed.deletedAt).not.toBeNull();
    expect(trashed.status.workflow.isDefault).toBe(true);
  });

  test("over MCP, the run is started for an upload, sent, completed, mapped, applied and undone with confirm", async () => {
    if (!bucketUp) return;
    const w = await world();
    const p = await createProject(w.h1, { title: "Pelo MCP" });
    await createTask(w.h1, { title: "Via agente", projectId: p.id });
    const bytes = await archiveOf(w.h1);
    // NOTE: a key of Dona's default agent in organization 2, where the archive goes.
    const agents = await okJson<{
      data: Array<{ id: string; isDefault: boolean }>;
    }>(await api("/api/v1/agents", { headers: w.h2 }));
    const agent = agents.data.find((a) => a.isDefault)?.id;
    const { token: key } = await okJson<{ token: string }>(
      await json(
        `/api/v1/agents/${agent}/api-keys`,
        "POST",
        {
          name: "importa",
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
        },
        w.h2,
      ),
      201,
    );
    const h1 = w.h2;
    const started = await toolData<Run>(key, "import_start", { upload: true });
    expect(started.status).toBe("UPLOADING");
    const begun = await toolData<{ upload: Upload }>(
      key,
      "import_upload_begin",
      {
        importId: started.id,
        size: bytes.byteLength,
      },
    );
    const put = await Bun.fetch(begun.upload.url, {
      method: "PUT",
      headers: begun.upload.headers,
      body: bytes as BodyInit,
    });
    expect(put.status).toBe(200);
    const parsed = await toolData<
      Run & { plan: { people: Array<{ sourceId: string; kind: string }> } }
    >(key, "import_upload_complete", { importId: started.id });
    expect(parsed.status).toBe("REVIEW");
    const human = parsed.plan.people.find((person) => person.kind === "HUMAN");
    if (human)
      await toolData(key, "import_mapping_set", {
        importId: started.id,
        people: { [human.sourceId]: null },
      });
    await toolData(key, "import_apply", {
      importId: started.id,
      confirm: true,
    });
    expect((await settle(h1, started.id, "APPLYING")).status).toBe("DONE");
    const preview = await toolData<{ items: Record<string, number> }>(
      key,
      "import_undo_preview",
      { importId: started.id },
    );
    expect(preview.items.task).toBe(1);
    await toolData(key, "import_undo", { importId: started.id, confirm: true });
    expect((await settle(h1, started.id, "UNDOING")).status).toBe("UNDONE");
    expect(
      (
        await prisma.task.findFirstOrThrow({
          where: { orgId: 2n, title: "Via agente" },
        })
      ).deletedAt,
    ).not.toBeNull();
  });

  test("an undo is asked within 2 days of the apply's end, over REST and MCP alike, and one paused in time goes on after", async () => {
    if (!bucketUp) return;
    const w = await world();
    const p = await createProject(w.h1, { title: "Com prazo" });
    await createTask(w.h1, { title: "Do prazo", projectId: p.id });
    const run = await uploaded(w.h2, await archiveOf(w.h1));
    const done = (await applied(w.h2, run.id)) as Run & {
      finishedAt: string;
      undoUntil: string | null;
    };
    expect(done.status).toBe("DONE");
    expect(done.undoUntil).toBe(
      new Date(
        new Date(done.finishedAt).getTime() + 2 * 24 * 60 * 60_000,
      ).toISOString(),
    );
    // NOTE: the apply ended 2 days and a minute ago.
    const ended = new Date(Date.now() - (2 * 24 * 60 + 1) * 60_000);
    await prisma.import.update({
      where: { id: BigInt(run.id) },
      data: { finishedAt: ended },
    });
    for (const res of [
      await api(`/api/v1/imports/${run.id}/undo`, { headers: w.h2 }),
      await json(
        `/api/v1/imports/${run.id}/undo`,
        "POST",
        {},
        { ...w.h2, "Idempotency-Key": "undo-late" },
      ),
    ]) {
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe(
        "undo_expired",
      );
    }
    const agents = await okJson<{
      data: Array<{ id: string; isDefault: boolean }>;
    }>(await api("/api/v1/agents", { headers: w.h2 }));
    const agent = agents.data.find((a) => a.isDefault)?.id;
    const { token: key } = await okJson<{ token: string }>(
      await json(
        `/api/v1/agents/${agent}/api-keys`,
        "POST",
        {
          name: "prazo",
          scopes: ["read", "write", "admin"],
          expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
        },
        w.h2,
      ),
      201,
    );
    expect(
      (await toolError(key, "import_undo", { importId: run.id, confirm: true }))
        .code,
    ).toBe("undo_expired");
    expect(
      (await toolError(key, "import_undo_preview", { importId: run.id })).code,
    ).toBe("undo_expired");
    // NOTE: an undo asked in time and paused since goes on when asked again, whatever the date.
    await prisma.import.update({
      where: { id: BigInt(run.id) },
      data: {
        options: {
          undo: {
            at: new Date(ended.getTime() + 60_000).toISOString(),
            paused: "not_admin",
            userId: w.dona.id.toString(),
            visibleAs: w.dona.id.toString(),
            via: "session",
          },
        },
      },
    });
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/undo`,
          "POST",
          {},
          { ...w.h2, "Idempotency-Key": "undo-resume" },
        )
      ).status,
    ).toBe(202);
    expect((await settle(w.h2, run.id, "UNDOING")).status).toBe("UNDONE");
  });
});
