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
import { readProjectsArchive } from "@/shared/portability/archive";
import { bytesSource } from "@/shared/portability/zip";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { postTaskComment } from "./helpers/collaboration";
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

// NOTE: fazer-ai/projects#1241. A merged task and the comment its merge brought keep both pointers
// through the export and the import of the organization's archive (docs/portability.md, 2.2).

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const { applyImport, createFileImport, parseImport, requestApply } =
  await import("@/api/features/portability/imports.service");
const { ImportWriter } = await import(
  "@/api/features/portability/imports.writer"
);

const originalExportsDir = config.exports.dir;
let dir = "";

async function settleExport(id: string) {
  for (let i = 0; i < 40; i++) {
    const row = await prisma.export.findUnique({ where: { id: BigInt(id) } });
    if (row && row.status !== "PENDING" && row.status !== "RUNNING") return row;
    await runTickOnce({ now: new Date(Date.now() + 60 * 60_000) });
  }
  throw new Error(`export ${id} did not settle`);
}

async function withBunResponse<T>(work: () => Promise<T>): Promise<T> {
  const domResponse = globalThis.Response;
  globalThis.Response = (globalThis as { BunResponse?: typeof Response })
    .BunResponse as typeof Response;
  try {
    return await work();
  } finally {
    globalThis.Response = domResponse;
  }
}

async function exportTo(headers: Record<string, string>, name: string) {
  const asked = await okJson<{ id: string }>(
    await json("/api/v1/exports", "POST", { scope: "organization" }, headers),
    202,
  );
  const row = await settleExport(asked.id);
  expect(row.status).toBe("READY");
  const bytes = await withBunResponse(async () => {
    const res = await api(`/api/v1/exports/${asked.id}/download`, { headers });
    if (res.status === 200) return new Uint8Array(await res.arrayBuffer());
    expect(res.status).toBe(302);
    const file = await Bun.fetch(res.headers.get("location") as string);
    return new Uint8Array(await file.arrayBuffer());
  });
  const path = join(dir, name);
  await Bun.write(path, bytes);
  return { path, bytes };
}

async function clearRuns() {
  await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
  await prisma.$executeRaw`DELETE FROM "import_items"`;
  await prisma.$executeRaw`DELETE FROM "imports"`;
  await prisma.$executeRaw`DELETE FROM "exports"`;
  await prisma.$executeRaw`DELETE FROM "activities" WHERE org_id <> 1`;
}

describeIntegration(
  "task merge through the export and the import (#1241)",
  () => {
    beforeAll(async () => {
      await snapshotSeedStatuses();
      registerAppJobs();
      dir = await mkdtemp(join(tmpdir(), "merge-portability-"));
      config.exports.dir = join(dir, "exports");
    });
    beforeEach(async () => {
      await clearRuns();
      await dropOtherOrganizations();
      await resetTaskFixtures();
    });
    afterEach(async () => {
      await clearRuns();
      await dropOtherOrganizations();
      await resetTaskFixtures();
    });
    afterAll(async () => {
      config.exports.dir = originalExportsDir;
      await rm(dir, { recursive: true, force: true });
    });

    test("an exported merged task names its target by number, and the import writes the redirect and the comment's mark back (bug: a merged task coming back as a live duplicate)", async () => {
      const dona = await createHuman({
        email: "dona@example.com",
        handle: "dona",
        name: "Dona Exemplo",
        orgRole: "owner",
      });
      const headers = withCookie(await sessionCookieFor(dona));
      await openOrganization(2n, "outra");
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: dona.id, role: "owner" },
      });
      const project = await createProject(headers, { title: "Time" });
      const source = await createTask(headers, {
        title: "Duplicada",
        projectId: project.id,
      });
      const target = await createTask(headers, {
        title: "Original",
        projectId: project.id,
      });
      const comment = await okJson<{ id: string }>(
        await postTaskComment(headers, source.id, { body: "da duplicada" }),
        201,
      );
      await okJson(
        await json(
          `/api/v1/tasks/${source.id}/merge`,
          "POST",
          { intoId: target.id },
          headers,
        ),
      );

      const exported = await exportTo(headers, "a.zip");
      const archive = (await readProjectsArchive(bytesSource(exported.bytes)))
        .data;
      const merged = archive.tasks.find((t) => t.title === "Duplicada");
      expect(merged?.mergedIntoId).toBe(target.id);
      expect(
        archive.tasks.find((t) => t.title === "Original")?.mergedIntoId,
      ).toBeNull();
      expect(
        archive.comments.find((c) => c.id === comment.id)?.mergedFromTaskId,
      ).toBe(source.id);

      const id = await createFileImport({
        orgId: 2n,
        userId: dona.id,
        archivePath: exported.path,
      });
      const plan = await runInOrganization(2n, dona.id, () =>
        parseImport(2n, id),
      );
      expect(plan?.refused ?? null).toBeNull();
      await requestApply(2n, id, dona.id);
      await runInOrganization(2n, dona.id, () => applyImport(2n, id));

      const there = await prisma.task.findMany({
        where: { orgId: 2n },
        select: { id: true, title: true, mergedIntoId: true },
      });
      const into = there.find((t) => t.title === "Original");
      expect(there.find((t) => t.title === "Duplicada")?.mergedIntoId).toBe(
        into?.id ?? -1n,
      );
      expect(into?.mergedIntoId).toBeNull();
      const imported = await prisma.comment.findFirstOrThrow({
        where: { orgId: 2n, body: "da duplicada" },
        select: { entityId: true, mergedFromTaskId: true },
      });
      expect(imported.entityId).toBe(into?.id ?? -1n);
      expect(imported.mergedFromTaskId).toBe(
        there.find((t) => t.title === "Duplicada")?.id ?? -1n,
      );

      // NOTE: the undo of the import removes the redirect it wrote, as every other row of the run,
      // though a merged task refuses every ordinary write.
      const inOutra = {
        ...headers,
        "X-Organization": "outra",
        "X-Organization-Id": "outra:",
      };
      expect(
        (
          await json(
            `/api/v1/imports/${id}/undo`,
            "POST",
            {},
            { ...inOutra, "Idempotency-Key": `undo-${id}` },
          )
        ).status,
      ).toBe(202);
      let status = "";
      for (let i = 0; i < 60; i++) {
        status = (
          await prisma.import.findUniqueOrThrow({ where: { id: BigInt(id) } })
        ).status;
        if (status === "UNDONE" || status === "FAILED") break;
        await runTickOnce({ now: new Date(Date.now() + 60 * 60_000) });
      }
      expect(status).toBe("UNDONE");
      const after = await prisma.task.findMany({
        where: { orgId: 2n, title: { in: ["Duplicada", "Original"] } },
        select: { title: true, deletedAt: true },
      });
      expect(after.every((t) => t.deletedAt !== null)).toBe(true);
    });

    test("a redirect is written with both tasks locked and read again: a target merged back into its source meanwhile is left alone and named in the report (bug: a resumed import closing a cycle of redirects)", async () => {
      const dona = await createHuman({
        email: "dona@example.com",
        handle: "dona",
        name: "Dona Exemplo",
        orgRole: "owner",
      });
      const headers = withCookie(await sessionCookieFor(dona));
      await openOrganization(2n, "outra");
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: dona.id, role: "owner" },
      });
      const project = await createProject(headers, { title: "Time" });
      const source = await createTask(headers, {
        title: "Duplicada",
        projectId: project.id,
      });
      const target = await createTask(headers, {
        title: "Original",
        projectId: project.id,
      });
      await okJson(
        await json(
          `/api/v1/tasks/${source.id}/merge`,
          "POST",
          { intoId: target.id },
          headers,
        ),
      );
      const exported = await exportTo(headers, "b.zip");
      const id = await createFileImport({
        orgId: 2n,
        userId: dona.id,
        archivePath: exported.path,
      });
      await runInOrganization(2n, dona.id, () => parseImport(2n, id));
      await requestApply(2n, id, dona.id);

      // NOTE: what a person does between the run's phases (or before a resumed run reaches them):
      // the target is merged into the source the archive merges into it.
      const proto = ImportWriter.prototype as unknown as {
        writeMergePointers: () => Promise<void>;
      };
      const original = proto.writeMergePointers;
      proto.writeMergePointers = async function (this: unknown) {
        const [dup, orig] = await Promise.all(
          ["Duplicada", "Original"].map((title) =>
            prisma.task.findFirstOrThrow({
              where: { orgId: 2n, title },
              select: { id: true },
            }),
          ),
        );
        await prisma.task.update({
          where: { id: orig?.id },
          data: { mergedIntoId: dup?.id },
        });
        return original.call(this);
      };
      try {
        await runInOrganization(2n, dona.id, () => applyImport(2n, id));
      } finally {
        proto.writeMergePointers = original;
      }

      const there = await prisma.task.findMany({
        where: { orgId: 2n, title: { in: ["Duplicada", "Original"] } },
        select: { title: true, mergedIntoId: true },
      });
      expect(there.find((t) => t.title === "Duplicada")?.mergedIntoId).toBe(
        null,
      );
      const run = await prisma.import.findUniqueOrThrow({
        where: { id: BigInt(id) },
      });
      const losses = (run.report as { losses?: Array<{ kind: string }> })
        ?.losses;
      expect(losses?.map((l) => l.kind)).toContain("merge_pointer_conflict");
    });

    test("a redirect is not written onto a task another one was merged into meanwhile, and is named in the report (bug: a resumed import leaving a chain of redirects)", async () => {
      const dona = await createHuman({
        email: "dona@example.com",
        handle: "dona",
        name: "Dona Exemplo",
        orgRole: "owner",
      });
      const headers = withCookie(await sessionCookieFor(dona));
      await openOrganization(2n, "outra");
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: dona.id, role: "owner" },
      });
      const project = await createProject(headers, { title: "Time" });
      const source = await createTask(headers, {
        title: "Duplicada",
        projectId: project.id,
      });
      const target = await createTask(headers, {
        title: "Original",
        projectId: project.id,
      });
      await okJson(
        await json(
          `/api/v1/tasks/${source.id}/merge`,
          "POST",
          { intoId: target.id },
          headers,
        ),
      );
      await createTask(headers, { title: "Terceira", projectId: project.id });
      const exported = await exportTo(headers, "b.zip");
      const id = await createFileImport({
        orgId: 2n,
        userId: dona.id,
        archivePath: exported.path,
      });
      await runInOrganization(2n, dona.id, () => parseImport(2n, id));
      await requestApply(2n, id, dona.id);

      // NOTE: what a person does between the run's phases: another task merged into the one this run
      // is about to redirect.
      const proto = ImportWriter.prototype as unknown as {
        writeMergePointers: () => Promise<void>;
      };
      const original = proto.writeMergePointers;
      let imported: bigint | null = null;
      proto.writeMergePointers = async function (this: unknown) {
        const dup = await prisma.task.findFirstOrThrow({
          where: { orgId: 2n, title: "Duplicada" },
          orderBy: { id: "desc" },
          select: { id: true },
        });
        imported = dup.id;
        await prisma.task.updateMany({
          where: { orgId: 2n, title: "Terceira" },
          data: { mergedIntoId: dup.id },
        });
        return original.call(this);
      };
      try {
        await runInOrganization(2n, dona.id, () => applyImport(2n, id));
      } finally {
        proto.writeMergePointers = original;
      }

      expect(
        (
          await prisma.task.findUniqueOrThrow({
            where: { id: imported as unknown as bigint },
            select: { mergedIntoId: true },
          })
        ).mergedIntoId,
      ).toBe(null);
      const run = await prisma.import.findUniqueOrThrow({
        where: { id: BigInt(id) },
      });
      const losses = (run.report as { losses?: Array<{ kind: string }> })
        ?.losses;
      expect(losses?.map((l) => l.kind)).toContain("merge_pointer_conflict");
    });
  },
);
