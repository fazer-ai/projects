import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ImportWriter } from "@/api/features/portability/imports.writer";
import config from "@/config";
import { eventsOf } from "@/tests/utils/error-events";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { postTaskComment } from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  inboxOf,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#969 (docs/portability.md 4.5, 10.2 and 10.3). The import over REST and MCP:
// a run started from an export, every route authorized against the run (an organization's needs the
// admin view, a personal one is its person's alone and anyone else gets a 404), the people mapped by
// hand and the apply following that mapping, and the author of the archive shown in place of whoever
// ran the import.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");

type Run = {
  id: string;
  status: string;
  scope: string | null;
  error: string | null;
  withoutFiles?: boolean;
  plan: {
    people: Array<{
      sourceId: string;
      email: string | null;
      kind: string;
      userId: string | null;
      matchedBy: string | null;
    }>;
  } | null;
  report: { created: Record<string, number> } | null;
};

const originalExportsDir = config.exports.dir;
let dir = "";

async function tick() {
  await runTickOnce({ now: new Date(Date.now() + 60 * 60_000) });
}

async function exportOf(
  headers: Record<string, string>,
  scope: "organization" | "personal",
): Promise<string> {
  const asked = await okJson<{ id: string }>(
    await json("/api/v1/exports", "POST", { scope }, headers),
    202,
  );
  for (let i = 0; i < 40; i++) {
    const row = await prisma.export.findUnique({
      where: { id: BigInt(asked.id) },
    });
    if (row?.status === "READY") return asked.id;
    if (row && row.status !== "PENDING" && row.status !== "RUNNING")
      throw new Error(`export ${asked.id} ended ${row.status}`);
    await tick();
  }
  throw new Error(`export ${asked.id} did not settle`);
}

async function settleRun(
  headers: Record<string, string>,
  id: string,
): Promise<Run> {
  for (let i = 0; i < 40; i++) {
    const run = await okJson<Run>(
      await api(`/api/v1/imports/${id}`, { headers }),
    );
    if (run.status !== "APPLYING") return run;
    await tick();
  }
  throw new Error(`import ${id} did not settle`);
}

const inOrg = (cookie: string, slug: string) => ({
  ...withCookie(cookie),
  "X-Organization": slug,
  "X-Organization-Id": `${slug}:`,
});

async function world() {
  const dona = await createHuman({
    email: "dona@example.com",
    handle: "dona",
    name: "Dona Exemplo",
    orgRole: "owner",
  });
  const bia = await createHuman({
    email: "bia@example.com",
    handle: "bia",
    name: "Bia Exemplo",
  });
  const carla = await createHuman({
    email: "carla@example.com",
    handle: "carla",
    name: "Carla Exemplo",
  });
  const donaCookie = await sessionCookieFor(dona);
  const biaCookie = await sessionCookieFor(bia);
  await openOrganization(2n, "outra");
  await prisma.organizationMember.createMany({
    data: [
      { orgId: 2n, userId: dona.id, role: "owner" },
      { orgId: 2n, userId: bia.id, role: "member" },
      { orgId: 2n, userId: carla.id, role: "member" },
    ],
  });
  // NOTE: carla is a member of organization 2 only.
  await prisma.organizationMember.deleteMany({
    where: { orgId: 1n, userId: carla.id },
  });
  const one = await prisma.organization.findUniqueOrThrow({
    where: { id: 1n },
    select: { slug: true },
  });
  return {
    dona,
    bia,
    carla,
    donaCookie,
    biaCookie,
    one: one.slug,
    dona1: withCookie(donaCookie),
    bia1: withCookie(biaCookie),
    dona2: inOrg(donaCookie, "outra"),
    bia2: inOrg(biaCookie, "outra"),
  };
}

async function startImport(
  headers: Record<string, string>,
  exportId: string,
  organization?: string,
) {
  return json(
    "/api/v1/imports",
    "POST",
    { source: "projects", input: { exportId, organization } },
    headers,
  );
}

describeIntegration("import over REST and MCP (#969)", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
    dir = await mkdtemp(join(tmpdir(), "imports-api-test-"));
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

  test("an organization's archive: only the admin view starts it, and every route of its run is a 404 to a member", async () => {
    const w = await world();
    await createTask(w.dona1, { title: "Da organização" });
    const exportId = await exportOf(w.dona1, "organization");
    // NOTE: a member of the export's organization without the admin view is refused before anything is read.
    const refused = await startImport(w.bia2, exportId, w.one);
    expect(refused.status).toBe(403);
    // NOTE: the admin view here does not open an organization's export where the person is a member.
    await prisma.organizationMember.updateMany({
      where: { orgId: 2n, userId: w.bia.id },
      data: { role: "admin" },
    });
    expect((await startImport(w.bia2, exportId, w.one)).status).toBe(403);
    await prisma.organizationMember.updateMany({
      where: { orgId: 2n, userId: w.bia.id },
      data: { role: "member" },
    });
    const started = await startImport(w.dona2, exportId, w.one);
    expect(started.status).toBe(201);
    const run = (await started.json()) as Run;
    expect(run.status).toBe("REVIEW");
    expect(run.scope).toBe("organization");
    expect(run.plan?.people.length).toBeGreaterThan(0);
    for (const res of [
      await api(`/api/v1/imports/${run.id}`, { headers: w.bia2 }),
      await json(
        `/api/v1/imports/${run.id}/mapping`,
        "PUT",
        { people: {} },
        w.bia2,
      ),
      await json(`/api/v1/imports/${run.id}/apply`, "POST", {}, w.bia2),
      await api(`/api/v1/imports/${run.id}`, {
        method: "DELETE",
        headers: w.bia2,
      }),
    ])
      expect(res.status).toBe(404);
    const list = await okJson<{ data: Run[] }>(
      await api("/api/v1/imports", { headers: w.bia2 }),
    );
    expect(list.data.map((r) => r.id)).not.toContain(run.id);
    const mine = await okJson<{ data: Run[] }>(
      await api("/api/v1/imports", { headers: w.dona2 }),
    );
    expect(mine.data.map((r) => r.id)).toContain(run.id);
  });

  test("while a run applies, its read says how many rows it has written so far (#976)", async () => {
    const w = await world();
    await createTask(w.dona1, { title: "Da organização" });
    const exportId = await exportOf(w.dona1, "organization");
    const run = await okJson<Run>(
      await startImport(w.dona2, exportId, w.one),
      201,
    );
    const id = BigInt(run.id);
    const read = async () =>
      okJson<Run & { progress: { written: number } | null }>(
        await api(`/api/v1/imports/${run.id}`, { headers: w.dona2 }),
      );
    expect((await read()).progress).toBeNull();
    // NOTE: a run caught in its apply, with two rows of its own written.
    await prisma.$executeRaw`UPDATE imports SET status = 'APPLYING' WHERE id = ${id}`;
    await prisma.$executeRaw`
      INSERT INTO import_items (org_id, import_id, entity_type, entity_id)
      SELECT org_id, id, kind, 1 FROM imports, (VALUES ('project'), ('task')) AS k(kind) WHERE id = ${id}`;
    expect((await read()).progress).toEqual({ written: 2 });
  });

  test("a mapping never saves the plan of an archive of another scope found at the run's path", async () => {
    const w = await world();
    await createTask(w.dona1, { title: "Da organização" });
    await createTask(w.bia1, { title: "Só da Bia" });
    const org = (await (
      await startImport(w.dona2, await exportOf(w.dona1, "organization"), w.one)
    ).json()) as Run;
    const personal = (await (
      await startImport(w.bia2, await exportOf(w.bia1, "personal"), w.one)
    ).json()) as Run;
    const [orgRow, personalRow] = await Promise.all(
      [org.id, personal.id].map((id) =>
        prisma.import.findUniqueOrThrow({
          where: { id: BigInt(id) },
          select: { archivePath: true },
        }),
      ),
    );
    await Bun.write(
      orgRow?.archivePath as string,
      Bun.file(personalRow?.archivePath as string),
    );
    const changed = await json(
      `/api/v1/imports/${org.id}/mapping`,
      "PUT",
      { people: {} },
      w.dona2,
    );
    expect(changed.status).toBe(422);
    expect(((await changed.json()) as { code?: string }).code).toBe(
      "archive_changed",
    );
    const after = await okJson<Run>(
      await api(`/api/v1/imports/${org.id}`, { headers: w.dona2 }),
    );
    expect(after.plan).toEqual(org.plan);
  });

  test("a run refused at the apply keeps its copy only while it can still be resumed", async () => {
    const w = await world();
    await createTask(w.bia1, { title: "Só minha" });
    const personal = (await (
      await startImport(w.bia2, await exportOf(w.bia1, "personal"), w.one)
    ).json()) as Run;
    expect(personal.withoutFiles).toBe(false);
    expect(
      (
        await json(
          `/api/v1/imports/${personal.id}/apply`,
          "POST",
          {},
          { ...w.bia2, "Idempotency-Key": "apply-left" },
        )
      ).status,
    ).toBe(202);
    // NOTE: a run that already wrote part of its rows, and whose person only leaves the organization:
    // she may come back and resume, so the copy stays (Codex r4 on #973).
    await prisma.import.update({
      where: { id: BigInt(personal.id) },
      data: { appliedAt: new Date() },
    });
    await prisma.organizationMember.deleteMany({
      where: { orgId: 2n, userId: w.bia.id },
    });
    const settled = async (id: string) => {
      for (let i = 0; i < 40; i++) {
        const row = await prisma.import.findUniqueOrThrow({
          where: { id: BigInt(id) },
          select: { status: true, error: true, archivePath: true },
        });
        if (row.status !== "APPLYING") return row;
        await tick();
      }
      throw new Error(`import ${id} did not settle`);
    };
    const left = await settled(personal.id);
    expect(left.status).toBe("FAILED");
    expect(left.error).toBe("not_member");
    expect(await Bun.file(left.archivePath as string).exists()).toBe(true);
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: w.bia.id, role: "member" },
    });
    // NOTE: a deactivation is reversible too, so a deactivated person's partial run keeps its copy
    // (Codex r8 on #973). The job is put back as the queue would hand it out again.
    await prisma.import.update({
      where: { id: BigInt(personal.id) },
      data: { status: "APPLYING", error: null },
    });
    await prisma.job.updateMany({
      where: {
        kind: "import_apply_personal",
        payload: { path: ["importId"], equals: personal.id },
      },
      data: { status: "PENDING", runAt: new Date() },
    });
    await prisma.user.update({
      where: { id: w.bia.id },
      data: { deactivatedAt: new Date() },
    });
    try {
      const deactivated = await settled(personal.id);
      expect(deactivated.status).toBe("FAILED");
      expect(await Bun.file(deactivated.archivePath as string).exists()).toBe(
        true,
      );
    } finally {
      await prisma.user.update({
        where: { id: w.bia.id },
        data: { deactivatedAt: null },
      });
    }
    // NOTE: an organization run refused by a suspension before its first write cannot resume, so its
    // copy goes (Codex r4 on #973).
    const org = (await (
      await startImport(w.dona2, await exportOf(w.dona1, "organization"), w.one)
    ).json()) as Run;
    expect(
      (
        await json(
          `/api/v1/imports/${org.id}/apply`,
          "POST",
          {},
          { ...w.dona2, "Idempotency-Key": "apply-closed" },
        )
      ).status,
    ).toBe(202);
    await prisma.organization.update({
      where: { id: 2n },
      data: { suspendedAt: new Date() },
    });
    try {
      const closed = await settled(org.id);
      expect(closed.status).toBe("FAILED");
      expect(closed.error).toBe("organization_suspended");
      expect(await Bun.file(closed.archivePath as string).exists()).toBe(false);
    } finally {
      await prisma.organization.update({
        where: { id: 2n },
        data: { suspendedAt: null },
      });
    }
  });

  test("a personal archive: its run is its person's alone, a 404 to the organization's owner on every route", async () => {
    const w = await world();
    await createTask(w.bia1, { title: "Só minha" });
    const exportId = await exportOf(w.bia1, "personal");
    const started = await startImport(w.bia2, exportId, w.one);
    expect(started.status).toBe(201);
    const run = (await started.json()) as Run;
    expect(run.scope).toBe("personal");
    // NOTE: someone else's personal export is not there to start a run from, owner or not.
    expect((await startImport(w.dona2, exportId, w.one)).status).toBe(404);
    for (const res of [
      await api(`/api/v1/imports/${run.id}`, { headers: w.dona2 }),
      await json(
        `/api/v1/imports/${run.id}/mapping`,
        "PUT",
        { people: {} },
        w.dona2,
      ),
      await json(`/api/v1/imports/${run.id}/apply`, "POST", {}, w.dona2),
      await api(`/api/v1/imports/${run.id}`, {
        method: "DELETE",
        headers: w.dona2,
      }),
    ])
      expect(res.status).toBe(404);
    expect(
      (
        await okJson<{ data: Run[] }>(
          await api("/api/v1/imports", { headers: w.dona2 }),
        )
      ).data,
    ).toEqual([]);
    const applying = await json(
      `/api/v1/imports/${run.id}/apply`,
      "POST",
      {},
      { ...w.bia2, "Idempotency-Key": "apply-1" },
    );
    expect(applying.status).toBe(202);
    // NOTE: a second apply while the first job waits starts no second writer.
    const again = await json(
      `/api/v1/imports/${run.id}/apply`,
      "POST",
      {},
      { ...w.bia2, "Idempotency-Key": "apply-again" },
    );
    expect(again.status).toBe(409);
    expect(
      await prisma.job.count({
        where: {
          kind: "import_apply_personal",
          payload: { path: ["importId"], equals: run.id },
        },
      }),
    ).toBe(1);
    const done = await settleRun(w.bia2, run.id);
    expect(done.status).toBe("DONE");
    expect(done.report?.created.tasks).toBe(1);
    // NOTE: a finished run keeps no copy of the archive, and cannot be cancelled.
    const row = await prisma.import.findUniqueOrThrow({
      where: { id: BigInt(run.id) },
      select: { archivePath: true },
    });
    expect(await Bun.file(row.archivePath as string).exists()).toBe(false);
    expect(
      (
        await api(`/api/v1/imports/${run.id}`, {
          method: "DELETE",
          headers: w.bia2,
        })
      ).status,
    ).toBe(409);
    const copy = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Só minha" },
      select: { project: { select: { kind: true, ownerId: true } } },
    });
    expect(copy.project.kind).toBe("PERSONAL");
    expect(copy.project.ownerId).toBe(w.bia.id);
  });

  test("the mapping by hand changes the plan, the apply follows it, and an unmapped author shows in the panel and on the comment", async () => {
    const w = await world();
    const project = await createProject(w.dona1, { title: "Compartilhado" });
    const byBia = await createTask(w.bia1, {
      title: "Escrita pela Bia",
      projectId: project.id,
    });
    await okJson(
      await postTaskComment(w.bia1, byBia.id, { body: "um comentário da Bia" }),
      201,
    );
    await createTask(w.dona1, {
      title: "Para a Bia",
      projectId: project.id,
      assigneeIds: [w.bia.id.toString()],
    });
    const exportId = await exportOf(w.dona1, "organization");
    const run = (await (
      await startImport(w.dona2, exportId, w.one)
    ).json()) as Run;
    const bia = run.plan?.people.find((p) => p.email === "bia@example.com");
    if (!bia) throw new Error("bia is a person of the archive");
    expect(bia.userId).toBe(w.bia.id.toString());
    expect(bia.matchedBy).toBe("email");
    // NOTE: a person who is no member here, and one who is no person of the archive, are refused.
    const notMember = await json(
      `/api/v1/imports/${run.id}/mapping`,
      "PUT",
      { people: { [bia.sourceId]: "999999" } },
      w.dona2,
    );
    expect(notMember.status).toBe(422);
    // NOTE: a refusal carries its code beside the text (Codex r4 on #973).
    expect(((await notMember.json()) as { code?: string }).code).toBe(
      "not_a_member",
    );
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/mapping`,
          "PUT",
          { people: { nobody: null } },
          w.dona2,
        )
      ).status,
    ).toBe(422);
    // NOTE: bia goes to carla by hand: the plan says so, and the apply assigns carla.
    const toCarla = await okJson<Run>(
      await json(
        `/api/v1/imports/${run.id}/mapping`,
        "PUT",
        { people: { [bia.sourceId]: w.carla.id.toString() } },
        w.dona2,
      ),
    );
    const mapped = toCarla.plan?.people.find(
      (p) => p.sourceId === bia.sourceId,
    );
    expect(mapped?.userId).toBe(w.carla.id.toString());
    expect(mapped?.matchedBy).toBe("hand");
    // NOTE: a replan refused by a limit lowered since the parse answers the refusal and keeps the
    // reviewed plan (Codex r7 on #973).
    const maxTasks = config.imports.maxTasks;
    config.imports.maxTasks = -1;
    try {
      const refusedMap = await json(
        `/api/v1/imports/${run.id}/mapping`,
        "PUT",
        { people: { [bia.sourceId]: w.bia.id.toString() } },
        w.dona2,
      );
      expect(refusedMap.status).toBe(422);
      expect(((await refusedMap.json()) as { code?: string }).code).toBe(
        "too_many_tasks",
      );
    } finally {
      config.imports.maxTasks = maxTasks;
    }
    expect(
      (
        await okJson<Run>(
          await api(`/api/v1/imports/${run.id}`, { headers: w.dona2 }),
        )
      ).plan?.people.find((p) => p.sourceId === bia.sourceId)?.userId,
    ).toBe(w.carla.id.toString());
    // NOTE: once carla leaves, a change to anyone else is refused rather than carrying her in.
    await prisma.organizationMember.deleteMany({
      where: { orgId: 2n, userId: w.carla.id },
    });
    const dona = toCarla.plan?.people.find(
      (p) => p.email === "dona@example.com",
    );
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/mapping`,
          "PUT",
          { people: { [dona?.sourceId as string]: w.dona.id.toString() } },
          w.dona2,
        )
      ).status,
    ).toBe(422);
    // NOTE: and the apply refuses to write for her, before any job (Codex r4 on #973).
    const stale = await json(
      `/api/v1/imports/${run.id}/apply`,
      "POST",
      {},
      { ...w.dona2, "Idempotency-Key": "apply-stale" },
    );
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { code?: string }).code).toBe(
      "mapping_stale",
    );
    expect(
      (await prisma.import.findUniqueOrThrow({ where: { id: BigInt(run.id) } }))
        .status,
    ).toBe("REVIEW");
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: w.carla.id, role: "member" },
    });
    // NOTE: she leaves again while the apply job waits: the worker sends the run back to review and
    // writes nothing for her (Codex r5 on #973).
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/apply`,
          "POST",
          {},
          { ...w.dona2, "Idempotency-Key": "apply-waiting" },
        )
      ).status,
    ).toBe(202);
    await prisma.organizationMember.deleteMany({
      where: { orgId: 2n, userId: w.carla.id },
    });
    const back = await settleRun(w.dona2, run.id);
    expect(back.status).toBe("REVIEW");
    expect(back.error).toBe("mapping_stale");
    expect(
      await prisma.task.count({ where: { orgId: 2n, title: "Para a Bia" } }),
    ).toBe(0);
    // NOTE: a run that wrote part of its rows is not resumed for her either (Codex r6 on #973).
    await prisma.import.update({
      where: { id: BigInt(run.id) },
      data: { status: "FAILED", appliedAt: new Date() },
    });
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/apply`,
          "POST",
          {},
          { ...w.dona2, "Idempotency-Key": "apply-partial" },
        )
      ).status,
    ).toBe(409);
    await prisma.import.update({
      where: { id: BigInt(run.id) },
      data: { status: "REVIEW", appliedAt: null },
    });
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: w.carla.id, role: "member" },
    });
    // NOTE: and then to nobody: her authorship stays as the imported author.
    const toNobody = await okJson<Run>(
      await json(
        `/api/v1/imports/${run.id}/mapping`,
        "PUT",
        { people: { [bia.sourceId]: null } },
        w.dona2,
      ),
    );
    expect(
      toNobody.plan?.people.find((p) => p.sourceId === bia.sourceId)?.userId,
    ).toBeNull();
    // NOTE: the mapping fixed, the stale error goes (Codex r6 on #973).
    expect(toNobody.error).toBeNull();
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/apply`,
          "POST",
          {},
          { ...w.dona2, "Idempotency-Key": "apply-2" },
        )
      ).status,
    ).toBe(202);
    const done = await settleRun(w.dona2, run.id);
    expect(done.status).toBe("DONE");
    // NOTE: the mapping is frozen once applied.
    expect(
      (
        await json(
          `/api/v1/imports/${run.id}/mapping`,
          "PUT",
          { people: { [bia.sourceId]: w.carla.id.toString() } },
          w.dona2,
        )
      ).status,
    ).toBe(409);
    const assigned = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Para a Bia" },
      select: { assignees: { select: { userId: true } } },
    });
    expect(assigned.assignees).toEqual([]);
    const written = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Escrita pela Bia" },
      select: { number: true },
    });
    const task = await okJson<{
      importedAuthor: { name: string; source: string } | null;
      createdBy: { id: string };
    }>(await api(`/api/v1/tasks/${written.number}`, { headers: w.dona2 }));
    expect(task.importedAuthor?.name).toBe("Bia Exemplo");
    expect(task.importedAuthor?.source).toBeTruthy();
    expect(task.createdBy.id).toBe(w.dona.id.toString());
    const comments = await okJson<{
      data: Array<{ importedAuthor: { name: string } | null }>;
    }>(
      await api(`/api/v1/tasks/${written.number}/comments`, {
        headers: w.dona2,
      }),
    );
    expect(comments.data.map((c) => c.importedAuthor?.name)).toEqual([
      "Bia Exemplo",
    ]);
  });

  test("the mapping by hand to another member assigns that member", async () => {
    const w = await world();
    const project = await createProject(w.dona1, { title: "Compartilhado" });
    await createTask(w.dona1, {
      title: "Para a Bia",
      projectId: project.id,
      assigneeIds: [w.bia.id.toString()],
    });
    const exportId = await exportOf(w.dona1, "organization");
    const run = (await (
      await startImport(w.dona2, exportId, w.one)
    ).json()) as Run;
    const bia = run.plan?.people.find((p) => p.email === "bia@example.com");
    if (!bia) throw new Error("bia is a person of the archive");
    await okJson<Run>(
      await json(
        `/api/v1/imports/${run.id}/mapping`,
        "PUT",
        { people: { [bia.sourceId]: w.carla.id.toString() } },
        w.dona2,
      ),
    );
    await json(`/api/v1/imports/${run.id}/apply`, "POST", {}, w.dona2);
    expect((await settleRun(w.dona2, run.id)).status).toBe("DONE");
    const assigned = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Para a Bia" },
      select: { assignees: { select: { userId: true } } },
    });
    expect(assigned.assignees.map((a) => a.userId)).toEqual([w.carla.id]);
  });

  test("a run can be cancelled before it writes, and an export of another organization is a session's only", async () => {
    const w = await world();
    await createTask(w.dona1, { title: "Da organização" });
    const exportId = await exportOf(w.dona1, "organization");
    const run = (await (
      await startImport(w.dona2, exportId, w.one)
    ).json()) as Run;
    // NOTE: one run waiting per person: a second start is refused until the first is applied or
    // cancelled.
    expect((await startImport(w.dona2, exportId, w.one)).status).toBe(409);
    const canceled = await okJson<Run>(
      await api(`/api/v1/imports/${run.id}`, {
        method: "DELETE",
        headers: w.dona2,
      }),
    );
    expect(canceled.status).toBe("CANCELED");
    const canceledRow = await prisma.import.findUniqueOrThrow({
      where: { id: BigInt(run.id) },
      select: { archivePath: true },
    });
    expect(await Bun.file(canceledRow.archivePath as string).exists()).toBe(
      false,
    );
    expect(
      (await json(`/api/v1/imports/${run.id}/apply`, "POST", {}, w.dona2))
        .status,
    ).toBe(409);
    const { token } = await createKeyByCookie(w.donaCookie, {
      name: "chave",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
    });
    const byKey = await startImport(
      { Authorization: `Bearer ${token}` },
      exportId,
      w.one,
    );
    expect(byKey.status).toBe(403);
    // NOTE: in its own organization, an owner's key without the admin scope does not start an
    // organization's archive.
    const plain = await createKeyByCookie(w.donaCookie, {
      name: "simples",
      scopes: ["read", "write"],
    });
    expect(
      (await startImport({ Authorization: `Bearer ${plain.token}` }, exportId))
        .status,
    ).toBe(403);
    // NOTE: an object at the export's key that is not the export's bytes is never imported (Codex r13).
    const { sha256 } = await prisma.export.findUniqueOrThrow({
      where: { id: BigInt(exportId) },
      select: { sha256: true },
    });
    expect(sha256).toBeTruthy();
    await prisma.export.update({
      where: { id: BigInt(exportId) },
      data: { sha256: "0".repeat(64) },
    });
    try {
      expect((await startImport(w.dona2, exportId, w.one)).status).toBe(404);
    } finally {
      await prisma.export.update({
        where: { id: BigInt(exportId) },
        data: { sha256 },
      });
    }
    // NOTE: a start whose plan is refused ends FAILED, and its copy goes with it.
    const maxTasks = config.imports.maxTasks;
    config.imports.maxTasks = -1;
    try {
      const refused = (await (
        await startImport(w.dona2, exportId, w.one)
      ).json()) as Run;
      expect(refused.status).toBe("FAILED");
      const refusedRow = await prisma.import.findUniqueOrThrow({
        where: { id: BigInt(refused.id) },
        select: { archivePath: true },
      });
      expect(await Bun.file(refusedRow.archivePath as string).exists()).toBe(
        false,
      );
    } finally {
      config.imports.maxTasks = maxTasks;
    }
    // NOTE: a run whose scope is not known yet (the CLI's, before its parse) is changed only with
    // `write`: a read-only key of its requester does not cancel it (Codex r1 on #969).
    const unscoped = await prisma.import.create({
      data: {
        orgId: 1n,
        requestedById: w.dona.id,
        status: "PARSING",
        archivePath: "/nonexistent/unscoped.zip",
      },
      select: { id: true },
    });
    const reader = await createKeyByCookie(w.donaCookie, {
      name: "leitura",
      scopes: ["read"],
    });
    expect(
      (
        await api(`/api/v1/imports/${unscoped.id}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${reader.token}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (await prisma.import.findUniqueOrThrow({ where: { id: unscoped.id } }))
        .status,
    ).toBe("PARSING");
    await prisma.import.delete({ where: { id: unscoped.id } });
    // NOTE: an export over the archive bound is refused before it is copied.
    const bound = config.imports.maxArchiveBytes;
    config.imports.maxArchiveBytes = 10;
    try {
      const big = await startImport(w.dona2, exportId, w.one);
      expect(big.status).toBe(422);
      // NOTE: the answer's shape is `{ error }`, which names the refusal.
      expect(((await big.json()) as { error: string }).error).toContain(
        "archive_too_large",
      );
      // NOTE: and an export whose size was never recorded stops at the bound while it is copied.
      await prisma.export.update({
        where: { id: BigInt(exportId) },
        data: { size: null },
      });
      const unsized = await startImport(w.dona2, exportId, w.one);
      expect(unsized.status).toBe(422);
      expect(((await unsized.json()) as { error: string }).error).toContain(
        "archive_too_large",
      );
    } finally {
      config.imports.maxArchiveBytes = bound;
    }
  });

  test("over MCP: import_list and import_get answer as REST, and import_apply needs confirm and applies", async () => {
    const w = await world();
    await createTask(w.dona1, { title: "Minha" });
    const exportId = await exportOf(w.dona1, "personal");
    const run = (await (await startImport(w.dona1, exportId)).json()) as Run;
    expect(run.status).toBe("REVIEW");
    // NOTE: mapping the exporter to nobody changes the attribution, not whose Pessoal this is: the
    // restore still finds its own rows.
    const exporter = run.plan?.people.find(
      (p) => p.email === "dona@example.com",
    );
    await okJson(
      await json(
        `/api/v1/imports/${run.id}/mapping`,
        "PUT",
        { people: { [exporter?.sourceId as string]: null } },
        w.dona1,
      ),
    );
    const { token } = await createKeyByCookie(w.donaCookie, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    const listed = await toolData<{ data: Run[] }>(token, "import_list");
    expect(listed.data.map((r) => r.id)).toEqual([run.id]);
    const got = await toolData<Run>(token, "import_get", { importId: run.id });
    const rest = await okJson<Run>(
      await api(`/api/v1/imports/${run.id}`, { headers: w.dona1 }),
    );
    expect(got).toEqual(rest);
    const unconfirmed = await toolError(token, "import_apply", {
      importId: run.id,
    });
    expect(unconfirmed.code).toBe("confirmation_required");
    const applied = await toolData<Run>(token, "import_apply", {
      importId: run.id,
      confirm: true,
    });
    expect(applied.status).toBe("APPLYING");
    const restored = await settleRun(w.dona1, run.id);
    expect(restored.status).toBe("DONE");
    expect(restored.report?.created.tasks).toBe(0);
    // NOTE: bia's key sees none of dona's personal runs.
    const biaKey = await createKeyByCookie(w.biaCookie, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    expect(
      (await toolError(biaKey.token, "import_get", { importId: run.id })).code,
    ).toBe("not_found");
  });

  // NOTE: fazer-ai/projects#1692. The writer finds it under its lock, past the checks that come before it.
  test("a parent trashed while the import is being written refuses the run, which is no event", async () => {
    const w = await world();
    await createProject(w.dona1, { title: "Raiz A" });
    const exportId = await exportOf(w.dona1, "organization");
    const destino = await createProject(w.dona2, { title: "Destino" });
    const run = await okJson<Run>(
      await startImport(w.dona2, exportId, w.one),
      201,
    );
    const real = ImportWriter.prototype.run;
    const writing = spyOn(ImportWriter.prototype, "run").mockImplementation(
      async function (this: ImportWriter, ...args) {
        await prisma.project.updateMany({
          where: { orgId: 2n, title: "Destino" },
          data: { deletedAt: new Date() },
        });
        return real.apply(this, args);
      },
    );
    try {
      const events = await eventsOf(async () => {
        const asked = await json(
          `/api/v1/imports/${run.id}/apply`,
          "POST",
          { parentId: destino.id },
          { ...w.dona2, "Idempotency-Key": crypto.randomUUID() },
        );
        expect(asked.status).toBe(202);
        expect(await settleRun(w.dona2, run.id)).toMatchObject({
          status: "FAILED",
          error: "parent_gone",
        });
      });
      expect(writing).toHaveBeenCalledTimes(1);
      expect(events).toEqual([]);
    } finally {
      writing.mockRestore();
    }
  });

  test("the apply files the archive's root projects under the parent chosen in review, which a resume keeps (#976)", async () => {
    const w = await world();
    const raiz = await createProject(w.dona1, { title: "Raiz A" });
    await createProject(w.dona1, { title: "Filho A", parentId: raiz.id });
    await createTask(w.dona1, { title: "Na raiz", projectId: raiz.id });
    const exportId = await exportOf(w.dona1, "organization");
    const destino = await createProject(w.dona2, { title: "Destino" });
    const outro = await createProject(w.dona2, { title: "Outro" });
    const run = await okJson<Run & { parentId: string | null }>(
      await startImport(w.dona2, exportId, w.one),
      201,
    );
    expect(run.parentId).toBeNull();
    const apply = (body: Record<string, unknown>) =>
      json(`/api/v1/imports/${run.id}/apply`, "POST", body, {
        ...w.dona2,
        "Idempotency-Key": crypto.randomUUID(),
      });
    // NOTE: a parent that is not a shared project here: a number nobody has, an Inbox, not a number.
    const inbox = await inboxOf(w.dona2);
    for (const parentId of ["999999", inbox, "x"]) {
      const refused = await apply({ parentId });
      expect(refused.status).toBe(422);
      expect(((await refused.json()) as { code: string }).code).toBe(
        "parent_invalid",
      );
    }
    // NOTE: the parent goes to the trash while the job waits: the run goes back to review.
    expect((await apply({ parentId: outro.id })).status).toBe(202);
    await prisma.project.updateMany({
      where: { orgId: 2n, title: "Outro" },
      data: { deletedAt: new Date() },
    });
    const back = await settleRun(w.dona2, run.id);
    expect(back.status).toBe("REVIEW");
    expect(back.error).toBe("parent_gone");
    expect(
      await prisma.project.count({ where: { orgId: 2n, title: "Raiz A" } }),
    ).toBe(0);
    expect((await apply({ parentId: destino.id })).status).toBe(202);
    const done = await settleRun(w.dona2, run.id);
    expect(done.status).toBe("DONE");
    expect((done as Run & { parentId: string | null }).parentId).toBe(
      destino.id,
    );
    const imported = await prisma.project.findFirstOrThrow({
      where: { orgId: 2n, title: "Raiz A", deletedAt: null },
      select: { id: true, parentId: true },
    });
    const destinoRow = await prisma.project.findFirstOrThrow({
      where: { orgId: 2n, title: "Destino" },
      select: { id: true },
    });
    expect(imported.parentId).toBe(destinoRow.id);
    const child = await prisma.project.findFirstOrThrow({
      where: { orgId: 2n, title: "Filho A" },
      select: { parentId: true },
    });
    expect(child.parentId).toBe(imported.id);
    // NOTE: a resume keeps the parent of the first write: another one is refused, none keeps it.
    await prisma.$executeRaw`UPDATE imports SET status = 'FAILED' WHERE id = ${BigInt(run.id)}`;
    const fixed = await apply({ parentId: null });
    expect(fixed.status).toBe(409);
    expect(((await fixed.json()) as { code: string }).code).toBe(
      "parent_fixed",
    );
    // NOTE: the same parent, or none, is the resume (this one then fails: a finished run kept no copy
    // of its archive), and the parent stays the first write's.
    expect((await apply({ parentId: destino.id })).status).toBe(202);
    const resumed = await settleRun(w.dona2, run.id);
    expect((resumed as Run & { parentId: string | null }).parentId).toBe(
      destino.id,
    );
  });
});
