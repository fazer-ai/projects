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
import {
  type ArchiveData,
  readProjectsArchive,
} from "@/shared/portability/archive";
import { bytesSource } from "@/shared/portability/zip";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import {
  bucket,
  bucketUp,
  bytesOf,
  deleteAttachment,
  uploadFile,
} from "./helpers/attachments";
import {
  deleteComment,
  postLink,
  postTaskComment,
  reactTo,
} from "./helpers/collaboration";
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
  createLabel,
  createProject,
  createTask,
  moveTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: the seed's days are counted from today, read once: a COUNT=2 rule on a fixed day ran out on
// 2026-12-03 and the restore of a rule "on its last occurrence" became a 422 (the routes read the
// real clock), the same way fazer-ai/projects#1017 fixed the reminders.
const TODAY = Date.now();
const isoDay = (offsetDays: number) =>
  new Date(TODAY + offsetDays * 86_400_000).toISOString().slice(0, 10);

// NOTE: fazer-ai/projects#947 (docs/portability.md 4.3, 4.6 and 11). The import of an organization's
// archive: the export of organization 1 imported into an empty organization 2 reproduces the same
// records once ids, numbers and people are mapped, a second import of the same archive creates
// nothing, a run that dies in the middle and is applied again ends the same, and nobody is notified.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const {
  applyImport,
  createFileImport,
  ImportRefusedError,
  parseImport,
  requestApply,
} = await import("@/api/features/portability/imports.service");
const { ImportWriter } = await import(
  "@/api/features/portability/imports.writer"
);
const { stageAndWrite } = await import(
  "@/api/features/attachments/attachments.server-write"
);
const { bucketClient } = await import(
  "@/api/features/attachments/attachments.storage"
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

// NOTE: An organization's export, downloaded and written to a file the import reads.
async function exportTo(
  headers: Record<string, string>,
  name: string,
  scope: "organization" | "personal" = "organization",
) {
  const asked = await okJson<{ id: string }>(
    await json("/api/v1/exports", "POST", { scope }, headers),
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

async function importFile(orgId: bigint, userId: bigint, path: string) {
  const id = await createFileImport({ orgId, userId, archivePath: path });
  const plan = await runInOrganization(orgId, userId, () =>
    parseImport(orgId, id),
  );
  expect(plan?.refused ?? null).toBeNull();
  await requestApply(orgId, id, userId);
  const report = await runInOrganization(orgId, userId, () =>
    applyImport(orgId, id),
  );
  if (!report) throw new Error("the apply wrote no report");
  return { id, report };
}

const inOrg = (cookie: string, slug: string) => ({
  ...withCookie(cookie),
  "X-Organization": slug,
  "X-Organization-Id": `${slug}:`,
});

type Rec = Record<string, unknown> & {
  id: string;
  external?: { source: string; id: string } | null;
};

// NOTE: The records of the second archive keyed by the id of the first they came from: an imported
// row carries the origin's record id in its `external` (4.3).
function byOrigin(rows: Rec[], source: string) {
  const out = new Map<string, Rec>();
  for (const row of rows)
    if (row.external?.source === source) out.set(row.external.id, row);
  return out;
}

// NOTE: fazer-ai/projects#948. What the rewrite makes of a task's description in the round trip.
function rewritten(
  t: { description: string | null; updatedAt: string },
  tasks: Map<string, Rec>,
) {
  const description =
    t.description?.replace(
      /(?<![\p{L}\p{N}_/#&])#([1-9][0-9]*)/gu,
      (whole, n: string) =>
        tasks.has(n) ? `#${(tasks.get(n) as Rec).id}` : whole,
    ) ?? null;
  return {
    description,
    updatedAt:
      description === t.description
        ? t.updatedAt
        : new Date(new Date(t.updatedAt).getTime() + 1).toISOString(),
  };
}

// NOTE: The two archives compared field by field, every reference translated through the maps the
// imported rows' `external` gives, and `id`/`external` themselves left out.
function compareArchives(a: ArchiveData, b: ArchiveData, source: string) {
  const projects = byOrigin(b.projects as Rec[], source);
  const tasks = byOrigin(b.tasks as Rec[], source);
  const comments = byOrigin(b.comments as Rec[], source);
  const workflows = byOrigin(b.workflows as Rec[], source);
  const statusB = new Map<string, string>();
  for (const w of a.workflows)
    for (const s of w.statuses) {
      const twin = (workflows.get(w.id)?.statuses as Rec[] | undefined)?.find(
        (x) => x.external?.id === s.id,
      );
      if (twin) statusB.set(s.id, twin.id);
    }
  const labelB = new Map(
    a.labels.map((l) => [l.id, b.labels.find((x) => x.title === l.title)?.id]),
  );
  const mapId = (map: Map<string, Rec>, id: string | null) =>
    id === null ? null : (map.get(id)?.id ?? `missing:${id}`);
  const strip = (row: Rec) => {
    const { id: _id, external: _external, ...rest } = row;
    return rest;
  };

  expect(projects.size).toBe(a.projects.length);
  for (const p of a.projects) {
    const twin = projects.get(p.id) as Rec;
    expect(strip(twin)).toEqual(
      strip({
        ...p,
        parentId: mapId(projects, p.parentId),
        mergedIntoId: mapId(projects, p.mergedIntoId),
        workflowId: mapId(workflows, p.workflowId),
        icon: p.icon === null ? null : (twin.icon as string),
      } as Rec),
    );
  }
  expect(tasks.size).toBe(a.tasks.length);
  for (const t of a.tasks) {
    const twin = tasks.get(t.id) as Rec;
    expect(
      strip({
        ...twin,
        recurrence: twin.recurrence && {
          ...(twin.recurrence as object),
          id: "r",
        },
      } as Rec),
    ).toEqual(
      strip({
        ...t,
        projectId: mapId(projects, t.projectId),
        statusId: statusB.get(t.statusId) ?? `missing:${t.statusId}`,
        labelIds: t.labelIds.map((l) => ({
          ...l,
          labelId: labelB.get(l.labelId),
        })),
        recurrence: t.recurrence && { ...t.recurrence, id: "r" },
        // NOTE: fazer-ai/projects#948. A reference to a task of the archive names its number here, and a
        // row the rewrite changed is one millisecond later, since a task's `updatedAt` only advances.
        ...rewritten(t, tasks),
      } as unknown as Rec),
    );
  }
  expect(comments.size).toBe(a.comments.length);
  for (const c of a.comments) {
    const twin = comments.get(c.id) as Rec;
    expect(strip(twin)).toEqual(
      strip({
        ...c,
        entityId: mapId(c.entityType === "TASK" ? tasks : projects, c.entityId),
        parentId: mapId(comments, c.parentId),
      } as Rec),
    );
  }
  const completion = (
    c: ArchiveData["completions"][number],
    map: (id: string) => string,
  ) =>
    `${map(c.taskId)}|${c.occurrenceDueAt}|${c.completedAt}|${c.seq}|${c.via}|${c.completedById}`;
  expect(b.completions.map((c) => completion(c, (x) => x)).sort()).toEqual(
    a.completions
      .map((c) => completion(c, (x) => mapId(tasks, x) as string))
      .sort(),
  );
  const link = (
    l: ArchiveData["links"][number],
    mapT: (t: string, id: string) => string,
  ) =>
    `${l.fromType}:${mapT(l.fromType, l.fromId)}|${l.kind}|${l.toType}:${mapT(l.toType, l.toId)}`;
  expect(b.links.map((l) => link(l, (_t, id) => id)).sort()).toEqual(
    a.links
      .map((l) =>
        link(
          l,
          (t, id) => mapId(t === "TASK" ? tasks : projects, id) as string,
        ),
      )
      .sort(),
  );
  for (const entity of [
    "reminders",
    "reviews",
    "attachments",
    "saved-views",
  ] as const) {
    const twins = byOrigin(b[entity] as Rec[], source);
    expect(twins.size).toBe(a[entity].length);
  }
  // NOTE: Which occurrence a request was made on (docs/reviews.md): 0 is "no completion yet", a value
  // the answer checks, so it survives the trip as 0, never as null (which is "not checked").
  const occurrence = (id: string | null) =>
    id === null ? null : id === "0" ? "0" : "completion";
  const reviews = byOrigin(b.reviews as Rec[], source);
  for (const r of a.reviews) {
    const twin = reviews.get(r.id) as Rec;
    expect(occurrence(twin.afterCompletionId as string | null)).toBe(
      occurrence(r.afterCompletionId),
    );
  }
  // NOTE: A file keeps how it was uploaded, as a task keeps its `createdVia` when its author is mapped.
  const files = byOrigin(b.attachments as Rec[], source);
  for (const f of a.attachments) {
    const twin = files.get(f.id) as Rec;
    expect([twin.uploadedVia, twin.fileName, twin.sha256]).toEqual([
      f.uploadedVia,
      f.fileName,
      f.sha256,
    ]);
  }
}

async function counts(orgId: bigint): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of [
    "projects",
    "tasks",
    "comments",
    "entity_links",
    "task_completions",
    "task_recurrences",
    "reminders",
    "task_waits",
    "attachments",
    "saved_views",
    "labels",
    "task_workflows",
    "comment_reactions",
    "entity_subscriptions",
    "task_assignees",
  ]) {
    const [row] = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT count(*) AS n FROM "${table}" WHERE org_id = $1`,
      orgId,
    );
    out[table] = Number(row?.n ?? 0);
  }
  return out;
}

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
  const cookie = await sessionCookieFor(dona);
  const headers = withCookie(cookie);
  const biaHeaders = withCookie(await sessionCookieFor(bia));
  const B = await openOrganization(2n, "outra");
  await prisma.organizationMember.createMany({
    data: [
      { orgId: 2n, userId: dona.id, role: "owner" },
      { orgId: 2n, userId: bia.id, role: "member" },
    ],
  });
  return { dona, bia, cookie, headers, biaHeaders, B };
}

async function seed(
  headers: Record<string, string>,
  biaHeaders: Record<string, string>,
  biaId: bigint,
) {
  const parent = await createProject(headers, {
    title: "Lançamento",
  });
  const child = await createProject(headers, {
    title: "Roteiros",
    parentId: parent.id,
  });
  const label = await createLabel(headers, { title: "urgente" });
  const task = await createTask(headers, {
    title: "Escrever o roteiro",
    projectId: child.id,
    labelIds: [label.id],
    description: "Ver #1 e @dona",
    assigneeIds: [biaId.toString()],
    dueAt: isoDay(9),
  });
  const second = await createTask(headers, {
    title: "Gravar a aula",
    projectId: parent.id,
    dueAt: isoDay(0),
  });
  await okJson(
    await json(
      `/api/v1/tasks/${second.id}/recurrence`,
      "PUT",
      { spec: "weekly" },
      headers,
    ),
  );
  await okJson(
    await json(`/api/v1/tasks/${second.id}/complete`, "POST", {}, headers),
  );
  // NOTE: A thread whose root was deleted: it comes back as a tombstone with its reply.
  const root = await okJson<{ id: string }>(
    await postTaskComment(headers, task.id, { body: "primeiro" }),
    201,
  );
  const reply = await okJson<{ id: string }>(
    await json(
      `/api/v1/comments/${root.id}/replies`,
      "POST",
      { body: "resposta" },
      biaHeaders,
    ),
    201,
  );
  await okJson(await reactTo(headers, reply.id, "👍"));
  expect((await deleteComment(headers, root.id)).status).toBeLessThan(300);
  await okJson(
    await postLink(headers, task.id, { kind: "BLOCKS", toTaskId: second.id }),
    201,
  );
  await okJson(
    await json(
      `/api/v1/tasks/${task.id}/reminders`,
      "POST",
      { userId: biaId.toString(), remindAt: "2099-01-01T12:00:00Z" },
      headers,
    ),
    201,
  );
  await okJson(
    await json(
      `/api/v1/tasks/${task.id}/review`,
      "POST",
      { approverId: biaId.toString() },
      headers,
    ),
    201,
  );
  // NOTE: A task in the trash, with a file when the bucket is up (4.6: it comes back in the trash with
  // the file restorable).
  const trashed = await createTask(headers, {
    title: "Rascunho velho",
    projectId: parent.id,
  });
  if (bucketUp) {
    const file = await uploadFile(headers as never, trashed.id, {
      fileName: "notas.txt",
      contentType: "text/plain",
      bytes: bytesOf(64),
    });
    expect(file.id).toBeTruthy();
    const removed = await uploadFile(headers as never, trashed.id, {
      fileName: "apagado.txt",
      contentType: "text/plain",
      bytes: bytesOf(32, 3),
    });
    expect(
      (await deleteAttachment(headers as never, removed.id)).status,
    ).toBeLessThan(300);
  }
  expect(
    (await api(`/api/v1/tasks/${trashed.id}`, { method: "DELETE", headers }))
      .status,
  ).toBeLessThan(300);
  await okJson(
    await json(
      "/api/v1/saved-views",
      "POST",
      {
        name: "Urgentes",
        filter: { field: "text", op: "contains", value: "roteiro" },
      },
      headers,
    ),
    201,
  );
  // NOTE: Two rules a live write refuses to set and a restore keeps (5.4): one on its last occurrence
  // (a COUNT=2 rule that already rolled once) and one on a task whose dates were cleared after.
  const last = await createTask(headers, {
    title: "Última vez",
    projectId: parent.id,
    dueAt: isoDay(1),
  });
  await okJson(
    await json(
      `/api/v1/tasks/${last.id}/recurrence`,
      "PUT",
      { rrule: "FREQ=DAILY;COUNT=2" },
      headers,
    ),
  );
  await okJson(
    await json(`/api/v1/tasks/${last.id}/complete`, "POST", {}, headers),
  );
  const dateless = await createTask(headers, {
    title: "Sem datas",
    projectId: parent.id,
    dueAt: isoDay(2),
  });
  await okJson(
    await json(
      `/api/v1/tasks/${dateless.id}/recurrence`,
      "PUT",
      { spec: "daily" },
      headers,
    ),
  );
  await okJson(
    await json(
      `/api/v1/tasks/${dateless.id}`,
      "PATCH",
      { dueAt: null },
      headers,
    ),
  );
  // NOTE: A settled review on a done task, which no live request can open (5.4).
  const reviewed = await createTask(headers, {
    title: "Revisada",
    projectId: parent.id,
  });
  const asked = await okJson<{ task: { review: { id: string } } }>(
    await json(
      `/api/v1/tasks/${reviewed.id}/review`,
      "POST",
      { approverId: biaId.toString(), onApprove: "complete" },
      headers,
    ),
    201,
  );
  await okJson(
    await json(
      `/api/v1/tasks/${reviewed.id}/review/approve`,
      "POST",
      { reviewId: asked.task.review.id },
      biaHeaders,
    ),
  );
  return { parent, child, task, second, trashed, last, dateless };
}

async function clearRuns() {
  await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
  await prisma.$executeRaw`DELETE FROM "import_items"`;
  await prisma.$executeRaw`DELETE FROM "imports"`;
  await prisma.$executeRaw`DELETE FROM "exports"`;
  await prisma.$executeRaw`DELETE FROM "deletion_requests"`;
  await prisma.$executeRaw`DELETE FROM "activities" WHERE org_id <> 1`;
}

// NOTE: fazer-ai/projects#669. Two tests below export and import a whole organization more than once, and passed
// the 30 s of the run (33.8 s and 31.4 s) at a load average between 55 and 88, with nothing wrong. A test's own
// limit wins over the command's `--timeout`.
const HEAVY = 120_000;

describeIntegration("import of an organization's archive (#947)", () => {
  beforeAll(async () => {
    await snapshotSeedStatuses();
    registerAppJobs();
    dir = await mkdtemp(join(tmpdir(), "imports-test-"));
    config.exports.dir = join(dir, "exports");
  });
  beforeEach(async () => {
    await clearRuns();
    await dropOtherOrganizations();
    await resetTaskFixtures();
    await prisma.$executeRaw`TRUNCATE TABLE "jobs" RESTART IDENTITY`;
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

  test("round trip: organization 1's export imported into an empty organization reproduces its records, and importing it again creates nothing", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const first = await exportTo(w.headers, "a.zip");
    const notificationsBefore = await prisma.notification.count();
    const { report } = await importFile(2n, w.dona.id, first.path);
    expect(report.created.tasks).toBe(6);
    expect(report.created.projects).toBe(2);
    expect(report.created.reviews).toBe(2);
    expect(report.created.completions).toBe(2);
    expect(report.created.comments).toBe(2);
    expect(report.created.attachments).toBe(bucketUp ? 2 : 0);
    // NOTE: 5.4: the open review's reminder clocks start at the import, so nobody is reminded of an
    // old request on the next pass; the reminder still ahead gets its job.
    const open = await prisma.taskWait.findFirstOrThrow({
      where: { orgId: 2n, resolvedAt: null },
      select: { approverToldAt: true, requesterToldAt: true },
    });
    expect(open.approverToldAt).not.toBeNull();
    expect(open.requesterToldAt).not.toBeNull();
    const reminder = await prisma.reminder.findFirstOrThrow({
      where: { orgId: 2n },
      select: { id: true },
    });
    expect(
      await prisma.job.count({
        where: {
          kind: "reminder_fire",
          dedupeKey: { startsWith: `reminder:${reminder.id}:` },
          status: "PENDING",
        },
      }),
    ).toBe(1);
    // NOTE: nobody is notified of anything an import wrote, and its activities are born dispatched.
    await runTickOnce({ now: new Date(Date.now() + 60_000) });
    expect(await prisma.notification.count()).toBe(notificationsBefore);
    expect(
      await prisma.activity.count({ where: { orgId: 2n, dispatchedAt: null } }),
    ).toBe(0);

    const second = await exportTo(inOrg(w.cookie, "outra"), "b.zip");
    const a = await readProjectsArchive(bytesSource(first.bytes));
    const b = await readProjectsArchive(bytesSource(second.bytes));
    const orgA = await prisma.organization.findUniqueOrThrow({
      where: { id: 1n },
    });
    expect(a.data.reviews.some((r) => r.afterCompletionId === "0")).toBe(true);
    compareArchives(a.data, b.data, `projects:${orgA.uuid}`);
    // NOTE: a restore: the archive's default workflow is the destination's default now.
    const defaults = await prisma.taskWorkflow.findMany({
      where: { orgId: 2n, isDefault: true },
      select: { externalSource: true },
    });
    expect(defaults).toEqual([{ externalSource: `projects:${orgA.uuid}` }]);

    const before = await counts(2n);
    const again = await importFile(2n, w.dona.id, first.path);
    expect(await counts(2n)).toEqual(before);
    for (const entity of [
      "projects",
      "tasks",
      "comments",
      "links",
      "reviews",
      "reminders",
      "attachments",
      "saved-views",
    ] as const)
      expect(again.report.created[entity]).toBe(0);
    expect(again.report.skipped.tasks).toBe(6);
  });

  test("a run that dies in the middle and is applied again ends as one run would", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const first = await exportTo(w.headers, "a.zip");
    const id = await createFileImport({
      orgId: 2n,
      userId: w.dona.id,
      archivePath: first.path,
    });
    await runInOrganization(2n, w.dona.id, () => parseImport(2n, id));
    await requestApply(2n, id, w.dona.id);
    // NOTE: the writer stops after its first project's transaction committed, as a crash would.
    let calls = 0;
    const guardSpy = async () => {
      calls += 1;
      if (calls === 3) throw new Error("died");
    };
    const run = await prisma.import.findUniqueOrThrow({ where: { id } });
    await runInOrganization(2n, w.dona.id, async () => {
      const { readProjectsArchive: read } = await import(
        "@/shared/portability/archive"
      );
      const { fileSource, ZipReader } = await import(
        "@/shared/portability/zip"
      );
      const archive = await read(fileSource(first.path));
      const org = await prisma.organization.findUniqueOrThrow({
        where: { id: 2n },
      });
      const writer = new ImportWriter(
        { orgId: 2n, importId: id, importerId: w.dona.id, orgUuid: org.uuid },
        archive.model,
        run.plan as never,
        () => new Date(),
        guardSpy,
      );
      await expect(
        writer.run(await ZipReader.open(fileSource(first.path))),
      ).rejects.toThrow("died");
    });
    const partial = await counts(2n);
    expect(partial.projects).toBeGreaterThan(0);
    const report = await runInOrganization(2n, w.dona.id, () =>
      applyImport(2n, id),
    );
    expect(report?.created.tasks).toBe(6);
    expect(report?.created.projects).toBe(2);
    const done = await counts(2n);
    // NOTE: a fresh organization importing the same archive in one run gets the same counts.
    const once = await openOrganization(4n, "quarta");
    await prisma.organizationMember.createMany({
      data: [
        { orgId: once.id, userId: w.dona.id, role: "owner" },
        { orgId: once.id, userId: w.bia.id, role: "member" },
      ],
    });
    await importFile(once.id, w.dona.id, first.path);
    const single = await counts(once.id);
    expect({ ...done, task_workflows: 0 }).toEqual({
      ...single,
      task_workflows: 0,
    });
  });

  test("a run that failed on the bucket and is applied again stamps every row of the run and leaves no staging behind", async () => {
    if (!bucketUp) return;
    const w = await world();
    const seeded = await seed(w.headers, w.biaHeaders, w.bia.id);
    await prisma.projectMember.create({
      data: {
        orgId: 1n,
        projectId: BigInt(seeded.parent.id),
        userId: w.bia.id,
      },
    });
    const first = await exportTo(w.headers, "a.zip");
    // NOTE: Bia is nobody in the destination, so the rows the failed attempt wrote lose links of hers.
    await prisma.organizationMember.deleteMany({
      where: { orgId: 2n, userId: w.bia.id },
    });
    const id = await createFileImport({
      orgId: 2n,
      userId: w.dona.id,
      archivePath: first.path,
    });
    await runInOrganization(2n, w.dona.id, () => parseImport(2n, id));
    await requestApply(2n, id, w.dona.id);
    // NOTE: the bucket is out while the files go up: the run fails after its rows are in.
    const settings = config.attachments;
    if (!settings) throw new Error("the bucket is configured");
    config.attachments = { ...settings, endpoint: "http://127.0.0.1:1" };
    try {
      await expect(
        runInOrganization(2n, w.dona.id, () => applyImport(2n, id)),
      ).rejects.toThrow();
    } finally {
      config.attachments = settings;
    }
    const failed = await prisma.import.findUniqueOrThrow({ where: { id } });
    expect(failed.status).toBe("FAILED");
    expect(
      await prisma.importItem.count({ where: { importId: id } }),
    ).toBeGreaterThan(0);
    // NOTE: the file that did not go up left no staging row open.
    expect(
      await prisma.attachment.count({
        where: { orgId: 2n, status: "PENDING", sweptAt: null },
      }),
    ).toBe(0);
    // NOTE: and an attempt that crashed between the write and the publish left one, object included.
    const archive = await readProjectsArchive(bytesSource(first.bytes));
    const orgA = await prisma.organization.findUniqueOrThrow({
      where: { id: 1n },
    });
    const file = archive.data.attachments.find((f) => f.deletedAt === null);
    if (!file) throw new Error("the archive has a live file");
    const target = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, externalId: file.taskId },
      select: { id: true },
    });
    const crashed = await stageAndWrite(
      prisma as never,
      bucketClient(),
      target.id,
      {
        fileName: file.fileName,
        contentType: file.contentType,
        size: file.size,
        sha256: file.sha256,
      },
      bytesOf(file.size),
      {
        uploadedById: w.dona.id,
        via: "WEB",
        orgId: 2n,
        externalSource: `projects:${orgA.uuid}`,
        externalId: file.id,
      },
    );
    const crashedKey = (
      await prisma.attachment.findUniqueOrThrow({
        where: { id: crashed.id },
        select: { storageKey: true },
      })
    ).storageKey;
    expect(await bucket.exists(crashedKey)).toBe(true);

    await requestApply(2n, id, w.dona.id);
    const report = await runInOrganization(2n, w.dona.id, () =>
      applyImport(2n, id),
    );
    expect(report?.created.attachments).toBe(2);
    expect(report?.created.tasks).toBe(6);
    // NOTE: the losses of the rows the failed attempt wrote are in the resumed run's report.
    const kinds = new Set(report?.losses.map((l) => l.kind));
    for (const kind of [
      "member_unmapped",
      "assignment_unmapped",
      "reminder_unmapped",
      "subscription_unmapped",
    ])
      expect(kinds).toContain(kind);
    expect(
      await prisma.importItem.count({
        where: { importId: id, linksResolvedAt: null },
      }),
    ).toBe(0);
    // NOTE: the failed attempt's staging row is a tombstone the sweep forgets, with its object gone.
    expect(
      await prisma.attachment.count({
        where: { orgId: 2n, status: "PENDING", sweptAt: null },
      }),
    ).toBe(0);
    const staged = await prisma.attachment.findMany({
      where: { orgId: 2n, status: "PENDING" },
      select: { storageKey: true, deletedAt: true, objectDeletedAt: true },
    });
    for (const row of staged) {
      expect(row.deletedAt).not.toBeNull();
      expect(row.objectDeletedAt).not.toBeNull();
      expect(await bucket.exists(row.storageKey)).toBe(false);
    }
    expect(
      await prisma.attachment.count({ where: { orgId: 2n, status: "READY" } }),
    ).toBe(2);
    expect(await bucket.exists(crashedKey)).toBe(false);
    expect(
      await prisma.attachment.findUniqueOrThrow({
        where: { id: crashed.id },
        select: { status: true, sweptAt: true },
      }),
    ).toMatchObject({ status: "PENDING", sweptAt: expect.any(Date) });
  });

  test("a person of the archive who is no member here loses every link to it, and the report lists each one", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const first = await exportTo(w.headers, "a.zip");
    await prisma.organizationMember.deleteMany({
      where: { orgId: 2n, userId: w.bia.id },
    });
    const { report } = await importFile(2n, w.dona.id, first.path);
    expect(
      await prisma.taskAssignee.count({
        where: { orgId: 2n, userId: w.bia.id },
      }),
    ).toBe(0);
    expect(
      await prisma.entitySubscription.count({
        where: { orgId: 2n, userId: w.bia.id },
      }),
    ).toBe(0);
    const kinds = new Set(report.losses.map((l) => l.kind));
    for (const kind of [
      "assignment_unmapped",
      "subscription_unmapped",
      "reminder_unmapped",
      "review_unmapped",
    ])
      expect(kinds).toContain(kind);
    const task = report.losses.find((l) => l.kind === "assignment_unmapped");
    expect(task?.detail).toContain("Bia Exemplo");
  });

  test(
    "a task purged at the destination and recreated by an import is skipped by the next one",
    async () => {
      const w = await world();
      await seed(w.headers, w.biaHeaders, w.bia.id);
      const first = await exportTo(w.headers, "a.zip");
      await importFile(2n, w.dona.id, first.path);
      const victim = await prisma.task.findFirstOrThrow({
        where: { orgId: 2n, title: "Gravar a aula" },
        select: { id: true, externalId: true },
      });
      await prisma.$executeRaw`DELETE FROM tasks WHERE id = ${victim.id}`;
      const recreated = await importFile(2n, w.dona.id, first.path);
      expect(recreated.report.created.tasks).toBe(1);
      const third = await importFile(2n, w.dona.id, first.path);
      expect(third.report.created.tasks).toBe(0);
      expect(
        await prisma.task.count({
          where: { orgId: 2n, externalId: victim.externalId },
        }),
      ).toBe(1);
    },
    HEAVY,
  );

  test("an organization suspended or with a deletion scheduled refuses the import", async () => {
    const w = await world();
    const first = await exportTo(w.headers, "a.zip");
    await prisma.organization.update({
      where: { id: 2n },
      data: { suspendedAt: new Date() },
    });
    await expect(
      createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: first.path,
      }),
    ).rejects.toMatchObject({ code: "organization_suspended" });
    await prisma.organization.update({
      where: { id: 2n },
      data: { suspendedAt: null },
    });
    await prisma.deletionRequest.create({
      data: {
        subject: "organization",
        orgId: 2n,
        subjectName: "Outra",
        subjectSlug: "outra",
        requestedVia: "web",
        dueAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
      },
    });
    await expect(
      createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: first.path,
      }),
    ).rejects.toBeInstanceOf(ImportRefusedError);
    await prisma.deletionRequest.deleteMany({ where: { orgId: 2n } });
    // NOTE: someone who is not a member may not start a run at all; a member who is not an owner or
    // admin is refused an organization's archive at the parse, once its scope is known (#966).
    await prisma.organizationMember.deleteMany({
      where: { orgId: 2n, userId: w.bia.id },
    });
    await expect(
      createFileImport({
        orgId: 2n,
        userId: w.bia.id,
        archivePath: first.path,
      }),
    ).rejects.toMatchObject({ code: "not_member" });
  });

  test(
    "a newer export of a recurring task already imported, with one more completion, brings neither the completion nor a new rule",
    async () => {
      const w = await world();
      const seeded = await seed(w.headers, w.biaHeaders, w.bia.id);
      const first = await exportTo(w.headers, "a.zip");
      await importFile(2n, w.dona.id, first.path);
      const imported = await prisma.task.findFirstOrThrow({
        where: { orgId: 2n, title: "Gravar a aula" },
        include: { recurrence: true, completions: true },
      });
      await okJson(
        await json(
          `/api/v1/tasks/${seeded.second.id}/complete`,
          "POST",
          {},
          w.headers,
        ),
      );
      const newer = await exportTo(w.headers, "newer.zip");
      const { report } = await importFile(2n, w.dona.id, newer.path);
      expect(report.created.completions).toBe(0);
      const after = await prisma.task.findFirstOrThrow({
        where: { id: imported.id },
        include: { recurrence: true, completions: true },
      });
      expect(after.completions.length).toBe(imported.completions.length);
      expect(after.recurrence).toEqual(imported.recurrence);
      expect(after.dueAt).toEqual(imported.dueAt);
    },
    HEAVY,
  );

  test("the import writes nothing outside its organization, and a trashed task comes back trashed with its file restorable", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const first = await exportTo(w.headers, "a.zip");
    const before = await counts(1n);
    await importFile(2n, w.dona.id, first.path);
    expect(await counts(1n)).toEqual(before);
    const trashed = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Rascunho velho" },
      select: { id: true, deletedAt: true },
    });
    expect(trashed.deletedAt).not.toBeNull();
    if (!bucketUp) return;
    const files = await prisma.attachment.findMany({
      where: { orgId: 2n, taskId: trashed.id },
      select: {
        fileName: true,
        status: true,
        deletedAt: true,
        storageKey: true,
      },
      orderBy: { fileName: "asc" },
    });
    expect(
      files.map((f) => [f.fileName, f.status, f.deletedAt !== null]),
    ).toEqual([
      ["apagado.txt", "READY", true],
      ["notas.txt", "READY", false],
    ]);
    // NOTE: restorable: the task leaves the trash and its file opens again.
    const asB = inOrg(w.cookie, "outra");
    const number = await prisma.task.findUniqueOrThrow({
      where: { id: trashed.id },
      select: { number: true },
    });
    expect(
      (await json(`/api/v1/tasks/${number.number}/restore`, "POST", {}, asB))
        .status,
    ).toBeLessThan(300);
    const list = await okJson<{ data: Array<{ fileName: string }> }>(
      await api(`/api/v1/tasks/${number.number}/attachments`, { headers: asB }),
    );
    expect(list.data.map((f) => f.fileName)).toContain("notas.txt");
  });

  test("an organization's own export imported back into it is all already here (the native step), and creates nothing", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const first = await exportTo(w.headers, "a.zip");
    const before = await counts(1n);
    const { report } = await importFile(1n, w.dona.id, first.path);
    expect(await counts(1n)).toEqual(before);
    expect(report.created.tasks).toBe(0);
    expect(report.skipped.tasks).toBe(6);
  });

  // NOTE: fazer-ai/projects#968. A key with no source (a view's or a status's `externalId` set through
  // the API, a task's from the importer of phase 0) travels as source `external`, so only the native
  // step can find its row when the archive comes back home.
  test("an organization's own export imported back finds its rows whose external id has no source, and creates nothing", async () => {
    const w = await world();
    const seeded = await seed(w.headers, w.biaHeaders, w.bia.id);
    await prisma.task.updateMany({
      where: { orgId: 1n, number: BigInt(seeded.task.id) },
      data: { externalSource: null, externalId: "fase-0-17" },
    });
    await okJson(
      await json(
        "/api/v1/saved-views",
        "POST",
        {
          name: "Do time",
          shared: true,
          externalId: "do-time",
          filter: { field: "text", op: "contains", value: "aula" },
        },
        w.headers,
      ),
      201,
    );
    const status = await prisma.taskStatus.findFirstOrThrow({
      where: { orgId: 1n },
      orderBy: { id: "asc" },
    });
    await prisma.taskStatus.update({
      where: { id: status.id },
      data: { externalSource: null, externalId: "a-fazer" },
    });
    const first = await exportTo(w.headers, "a.zip");
    const before = await counts(1n);
    const statusesBefore = await prisma.taskStatus.count({
      where: { orgId: 1n },
    });
    const { report } = await importFile(1n, w.dona.id, first.path);
    expect(await counts(1n)).toEqual(before);
    expect(await prisma.taskStatus.count({ where: { orgId: 1n } })).toBe(
      statusesBefore,
    );
    expect(report.created.tasks).toBe(0);
    expect(report.created["saved-views"]).toBe(0);
    expect(report.losses.filter((l) => l.kind === "status_merged")).toEqual([]);
  });

  // NOTE: fazer-ai/projects#968. The bare id is the source's own: another organization's row with the
  // same id and no source is someone else's, and the archive's view comes in beside it.
  test("an archive's view whose external id has no source never matches another organization's view with the same id", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    await okJson(
      await json(
        "/api/v1/saved-views",
        "POST",
        {
          name: "Do time",
          shared: true,
          externalId: "do-time",
          filter: { field: "text", op: "contains", value: "aula" },
        },
        w.headers,
      ),
      201,
    );
    const first = await exportTo(w.headers, "a.zip");
    const theirs = await runInOrganization(2n, w.dona.id, () =>
      prisma.savedView.create({
        data: {
          orgId: 2n,
          ownerId: w.dona.id,
          name: "Deles",
          slug: "deles",
          filter: { field: "text", op: "contains", value: "x" },
          externalId: "do-time",
        },
      }),
    );
    const { report } = await importFile(2n, w.dona.id, first.path);
    expect(report.created["saved-views"]).toBe(1);
    const views = await prisma.savedView.findMany({
      where: { orgId: 2n },
      select: { id: true, name: true },
    });
    expect(views.map((v) => v.name).sort()).toEqual(["Deles", "Do time"]);
    expect(views.some((v) => v.id === theirs.id)).toBe(true);
  });

  test("a task moved into someone's Pessoal after the import counts as here, and nothing of a newer export is written under it", async () => {
    const w = await world();
    const seeded = await seed(w.headers, w.biaHeaders, w.bia.id);
    const first = await exportTo(w.headers, "a.zip");
    await importFile(2n, w.dona.id, first.path);
    const moved = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Escrever o roteiro" },
      select: { id: true },
    });
    const original = await prisma.taskWorkflow.findFirstOrThrow({
      where: { orgId: 2n, externalSource: null },
      select: { id: true },
    });
    const pessoal = await prisma.project.create({
      data: {
        orgId: 2n,
        kind: "PERSONAL",
        ownerId: w.dona.id,
        title: "Pessoal",
        isPrivate: true,
        workflowId: original.id,
      },
      select: { id: true, workflowId: true },
    });
    const status = await prisma.taskStatus.findFirstOrThrow({
      where: { workflowId: pessoal.workflowId, isDefault: true },
      select: { id: true },
    });
    await prisma.task.update({
      where: { id: moved.id },
      data: { projectId: pessoal.id, statusId: status.id },
    });
    const commentsBefore = await prisma.comment.count({
      where: { entityType: "TASK", entityId: moved.id },
    });
    await okJson(
      await postTaskComment(w.headers, seeded.task.id, { body: "novo depois" }),
      201,
    );
    const newer = await exportTo(w.headers, "newer.zip");
    const { report } = await importFile(2n, w.dona.id, newer.path);
    expect(report.created.comments).toBe(0);
    expect(
      await prisma.comment.count({
        where: { entityType: "TASK", entityId: moved.id },
      }),
    ).toBe(commentsBefore);
  });

  test("a task moved into someone's Pessoal while the run is still writing takes neither its link nor its files", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const first = await exportTo(w.headers, "a.zip");
    const id = await createFileImport({
      orgId: 2n,
      userId: w.dona.id,
      archivePath: first.path,
    });
    await runInOrganization(2n, w.dona.id, () => parseImport(2n, id));
    await requestApply(2n, id, w.dona.id);
    // NOTE: once both tasks exist (their project's transaction committed, so the run cached them as
    // outside any Pessoal), a person moves them into one before the links and the files are written.
    const moved: bigint[] = [];
    const moveIntoPessoal = async () => {
      if (moved.length > 0) return;
      const tasks = await prisma.task.findMany({
        where: {
          orgId: 2n,
          title: { in: ["Escrever o roteiro", "Rascunho velho"] },
        },
        select: { id: true },
      });
      if (tasks.length < 2) return;
      const workflow = await prisma.taskWorkflow.findFirstOrThrow({
        where: { orgId: 2n, externalSource: null },
        select: { id: true },
      });
      const pessoal = await prisma.project.create({
        data: {
          orgId: 2n,
          kind: "PERSONAL",
          ownerId: w.dona.id,
          title: "Pessoal",
          isPrivate: true,
          workflowId: workflow.id,
        },
        select: { id: true },
      });
      const status = await prisma.taskStatus.findFirstOrThrow({
        where: { workflowId: workflow.id, isDefault: true },
        select: { id: true },
      });
      for (const task of tasks) {
        await prisma.task.update({
          where: { id: task.id },
          data: { projectId: pessoal.id, statusId: status.id },
        });
        moved.push(task.id);
      }
    };
    const run = await prisma.import.findUniqueOrThrow({ where: { id } });
    const report = await runInOrganization(2n, w.dona.id, async () => {
      const { readProjectsArchive: read } = await import(
        "@/shared/portability/archive"
      );
      const { fileSource, ZipReader } = await import(
        "@/shared/portability/zip"
      );
      const archive = await read(fileSource(first.path));
      const org = await prisma.organization.findUniqueOrThrow({
        where: { id: 2n },
      });
      const writer = new ImportWriter(
        { orgId: 2n, importId: id, importerId: w.dona.id, orgUuid: org.uuid },
        archive.model,
        run.plan as never,
        () => new Date(),
        moveIntoPessoal,
      );
      return writer.run(await ZipReader.open(fileSource(first.path)));
    });
    expect(moved.length).toBe(2);
    expect(report.created.links).toBe(0);
    expect(
      await prisma.entityLink.count({
        where: {
          orgId: 2n,
          OR: [{ fromId: { in: moved } }, { toId: { in: moved } }],
        },
      }),
    ).toBe(0);
    expect(
      await prisma.attachment.count({
        where: { orgId: 2n, taskId: { in: moved }, status: "READY" },
      }),
    ).toBe(0);
  });

  test("a restore planned on an empty organization that got a project of its own before the apply keeps the destination's default workflow", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const first = await exportTo(w.headers, "a.zip");
    const id = await createFileImport({
      orgId: 2n,
      userId: w.dona.id,
      archivePath: first.path,
    });
    const plan = await runInOrganization(2n, w.dona.id, () =>
      parseImport(2n, id),
    );
    expect(plan?.restore).toBe(true);
    const original = await prisma.taskWorkflow.findFirstOrThrow({
      where: { orgId: 2n, isDefault: true },
      select: { id: true },
    });
    await prisma.project.create({
      data: {
        orgId: 2n,
        kind: "STANDARD",
        title: "Feito antes",
        workflowId: original.id,
      },
    });
    await requestApply(2n, id, w.dona.id);
    const report = await runInOrganization(2n, w.dona.id, () =>
      applyImport(2n, id),
    );
    expect(report?.losses.map((l) => l.kind)).toContain("restore_withdrawn");
    const defaults = await prisma.taskWorkflow.findMany({
      where: { orgId: 2n, isDefault: true },
      select: { id: true },
    });
    expect(defaults.map((d) => d.id)).toEqual([original.id]);
  });
  // NOTE: fazer-ai/projects#966. A personal archive: the Pessoal of whoever imports it, keyed by them.
  async function pessoalOf(orgId: bigint, userId: bigint) {
    return prisma.project.findFirst({
      where: { orgId, kind: "PERSONAL", ownerId: userId },
      select: { id: true },
    });
  }

  async function personalSeed(headers: Record<string, string>) {
    const label = await createLabel(headers, { title: "médico" });
    const first = await createTask(headers, {
      title: "Comprar café",
      dueAt: isoDay(4),
      labelIds: [label.id],
    });
    await createTask(headers, { title: "Ligar para o banco" });
    await okJson(
      await postTaskComment(headers, first.id, { body: "lembrar do filtro" }),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${first.id}/reminders`,
        "POST",
        { remindAt: "2099-01-01T12:00:00Z" },
        headers,
      ),
      201,
    );
    return first;
  }

  test("two people importing the same personal archive each get their own copy, and neither writes into the other's Pessoal", async () => {
    const w = await world();
    await personalSeed(w.headers);
    const archive = await exportTo(w.headers, "p.zip", "personal");
    // NOTE: the destination's default status renamed: the archive's takes it by category, and the
    // report says it merged.
    const renamed = await prisma.taskStatus.findFirstOrThrow({
      where: { orgId: 2n, isDefault: true, workflow: { isDefault: true } },
      select: { id: true },
    });
    await prisma.taskStatus.update({
      where: { id: renamed.id },
      data: { name: "Caixa de entrada" },
    });
    const asDona = await importFile(2n, w.dona.id, archive.path);
    const asBia = await importFile(2n, w.bia.id, archive.path);
    expect(asDona.report.losses.map((l) => l.kind)).toContain("status_merged");
    expect(
      await prisma.task.count({
        where: { orgId: 2n, statusId: renamed.id },
      }),
    ).toBe(4);
    expect(asDona.report.created.tasks).toBe(2);
    expect(asBia.report.created.tasks).toBe(2);
    expect(asDona.report.created.projects).toBe(0);
    // NOTE: the reminder was the exporter's own: it comes with her copy, and is a loss in Bia's, where
    // she could never see it fire.
    expect(asDona.report.created.reminders).toBe(1);
    expect(asBia.report.created.reminders).toBe(0);
    expect(asBia.report.losses.map((l) => l.kind)).toContain(
      "reminder_not_visible",
    );
    // NOTE: the archive's label is not published to the organization: the task comes without it.
    expect(asDona.report.losses.map((l) => l.kind)).toContain(
      "label_not_published",
    );
    expect(await prisma.label.count({ where: { orgId: 2n } })).toBe(0);
    const donaP = await pessoalOf(2n, w.dona.id);
    const biaP = await pessoalOf(2n, w.bia.id);
    if (!donaP || !biaP) throw new Error("each has a Pessoal");
    for (const p of [donaP, biaP])
      expect(
        await prisma.task.count({ where: { orgId: 2n, projectId: p.id } }),
      ).toBe(2);
    // NOTE: nothing landed anywhere but the two Pessoais, and no STANDARD project was made.
    expect(await prisma.task.count({ where: { orgId: 2n } })).toBe(4);
    expect(
      await prisma.project.count({ where: { orgId: 2n, kind: "STANDARD" } }),
    ).toBe(0);
    const keys = await prisma.task.findMany({
      where: { orgId: 2n },
      select: { externalSource: true, projectId: true },
    });
    for (const k of keys) {
      const owner = k.projectId === donaP.id ? w.dona.id : w.bia.id;
      expect(k.externalSource).toMatch(new RegExp(`:person:${owner}$`));
    }
    // NOTE: and a second import by the same person creates nothing.
    const again = await importFile(2n, w.bia.id, archive.path);
    expect(again.report.created.tasks).toBe(0);
    expect(again.report.created.comments).toBe(0);
  });

  test("a personal export of imported data, restored into the same Pessoal, finds its own rows", async () => {
    const w = await world();
    await personalSeed(w.headers);
    const archive = await exportTo(w.headers, "p.zip", "personal");
    await importFile(2n, w.dona.id, archive.path);
    const before = await counts(2n);
    // NOTE: the Pessoal of organization 2 exported (its rows carry the scoped key of the first import)
    // and imported back into it: the scope is replaced, never appended, so the keys meet.
    const second = await exportTo(
      inOrg(w.cookie, "outra"),
      "p2.zip",
      "personal",
    );
    const back = await importFile(2n, w.dona.id, second.path);
    expect(back.report.created.tasks).toBe(0);
    expect(back.report.created.comments).toBe(0);
    expect(await counts(2n)).toEqual(before);
    // NOTE: and the first archive brought back home to organization 1 is native: nothing is created.
    const home = await importFile(1n, w.dona.id, archive.path);
    expect(home.report.created.tasks).toBe(0);
    // NOTE: nor is the second, exported from organization 2: its records carry organization 1's origin,
    // and its Pessoal is still hers (A to B and back to A).
    const roundTrip = await importFile(1n, w.dona.id, second.path);
    expect(roundTrip.report.created.tasks).toBe(0);
    expect(roundTrip.report.created.comments).toBe(0);
  });

  // NOTE: fazer-ai/projects#968. The same for a personal archive restored by its exporter: a view of
  // hers with an id set through the API is found at home, not copied.
  test("a personal export restored into the same Pessoal finds its view whose external id has no source", async () => {
    const w = await world();
    await personalSeed(w.headers);
    await okJson(
      await json(
        "/api/v1/saved-views",
        "POST",
        {
          name: "Minha semana",
          externalId: "minha-semana",
          filter: { field: "text", op: "contains", value: "semana" },
        },
        w.headers,
      ),
      201,
    );
    const archive = await exportTo(w.headers, "p.zip", "personal");
    const before = await counts(1n);
    const { report } = await importFile(1n, w.dona.id, archive.path);
    expect(report.created["saved-views"]).toBe(0);
    expect(await counts(1n)).toEqual(before);
  });

  // NOTE: fazer-ai/projects#1049. Views of the person by a label no task of the Pessoal carries and by
  // statuses of a workflow it does not use, the ids inside every kind of nested predicate.
  async function viewsByIdsOutsideThePessoal(headers: Record<string, string>) {
    const label = await createLabel(headers, { title: "Sem tarefa" });
    const gone = await createLabel(headers, { title: "Apagada depois" });
    const workflow = await prisma.taskWorkflow.create({
      data: {
        orgId: 1n,
        name: "Fluxo do time",
        statuses: {
          create: [
            { name: "Na fila", category: "TODO", isDefault: true },
            { name: "Em prova", category: "IN_PROGRESS", sortOrder: 1024 },
          ],
        },
      },
      include: { statuses: { orderBy: { id: "asc" } } },
    });
    const statusIds = workflow.statuses.map((s) => s.id.toString());
    const filters: Record<string, unknown> = {
      "Por etiqueta": {
        or: [
          { not: { field: "label", op: "eq", value: label.id } },
          { field: "text", op: "contains", value: "café" },
        ],
      },
      "Por status": {
        and: [
          { field: "status", op: "in", value: statusIds },
          { field: "assignee", op: "eq", value: "me" },
        ],
      },
      "Por etiqueta apagada": { field: "label", op: "eq", value: gone.id },
    };
    for (const [name, filter] of Object.entries(filters))
      await okJson(
        await json("/api/v1/saved-views", "POST", { name, filter }, headers),
        201,
      );
    return { label, gone, filters };
  }

  const viewsOf = async (orgId: bigint, ownerId: bigint) =>
    Object.fromEntries<unknown>(
      (
        await prisma.savedView.findMany({
          where: { orgId, ownerId, deletedAt: null },
          select: { name: true, filter: true },
        })
      ).map((v) => [v.name, v.filter]),
    );
  const lossesOf = (
    report: { losses: Array<{ kind: string; detail?: string | null }> },
    kind: string,
  ) =>
    report.losses
      .filter((l) => l.kind === kind)
      .map((l) => l.detail)
      .toSorted();
  const marker = (missing: number, name: string, workflow: string | null) => ({
    missing,
    name,
    workflow,
  });
  const byStatusIncomplete = {
    and: [
      {
        field: "status",
        op: "in",
        value: [
          marker(1, "Na fila", "Fluxo do time"),
          marker(2, "Em prova", "Fluxo do time"),
        ],
      },
      { field: "assignee", op: "eq", value: "me" },
    ],
  };

  test("a personal export restored at home brings its views back whole, and marks only the one by a label deleted since", async () => {
    const w = await world();
    await personalSeed(w.headers);
    const { gone, filters } = await viewsByIdsOutsideThePessoal(w.headers);
    const carried = await prisma.label.findFirstOrThrow({
      where: { orgId: 1n, title: "médico" },
      select: { id: true },
    });
    const byCarried = {
      field: "label",
      op: "eq",
      value: carried.id.toString(),
    };
    await okJson(
      await json(
        "/api/v1/saved-views",
        "POST",
        { name: "Por etiqueta usada", filter: byCarried },
        w.headers,
      ),
      201,
    );
    const archive = await exportTo(w.headers, "p.zip", "personal");
    await prisma.savedView.deleteMany({ where: { ownerId: w.dona.id } });
    await prisma.label.delete({ where: { id: BigInt(gone.id) } });
    // NOTE: the label was renamed since, and another one has its old title.
    await prisma.label.update({
      where: { id: carried.id },
      data: { title: "clínica" },
    });
    await createLabel(w.headers, { title: "médico" });
    const { report } = await importFile(1n, w.dona.id, archive.path);
    expect(await viewsOf(1n, w.dona.id)).toEqual({
      "Por etiqueta usada": byCarried,
      "Por etiqueta": filters["Por etiqueta"],
      "Por status": filters["Por status"],
      "Por etiqueta apagada": {
        field: "label",
        op: "eq",
        value: marker(1, "Apagada depois", null),
      },
    });
    expect(lossesOf(report, "view_incomplete")).toEqual([
      expect.stringContaining('the label "Apagada depois"'),
    ]);
  });

  test("in another organization a view takes the label of the same title, comes in marked for what has no match, and creates no label or workflow", async () => {
    const w = await world();
    await personalSeed(w.headers);
    await viewsByIdsOutsideThePessoal(w.headers);
    const archive = await exportTo(w.headers, "p.zip", "personal");
    const twin = await prisma.label.create({
      data: { orgId: 2n, title: "sem tarefa", color: "#123456" },
    });
    const before = await counts(2n);
    const { report } = await importFile(2n, w.dona.id, archive.path);
    expect(await viewsOf(2n, w.dona.id)).toEqual({
      "Por etiqueta": {
        or: [
          { not: { field: "label", op: "eq", value: twin.id.toString() } },
          { field: "text", op: "contains", value: "café" },
        ],
      },
      "Por status": byStatusIncomplete,
      "Por etiqueta apagada": {
        field: "label",
        op: "eq",
        value: marker(1, "Apagada depois", null),
      },
    });
    expect(report.created["saved-views"]).toBe(3);
    expect(lossesOf(report, "view_incomplete")).toEqual([
      expect.stringContaining('"Por etiqueta apagada"'),
      expect.stringContaining('the status "Na fila", the status "Em prova"'),
    ]);
    const after = await counts(2n);
    expect(after.labels).toBe(before.labels as number);
    expect(after.task_workflows).toBe(before.task_workflows as number);

    // NOTE: exported again while incomplete, it carries what it said, and comes in saying the same.
    const again = await exportTo(
      inOrg(w.cookie, "outra"),
      "again.zip",
      "personal",
    );
    await importFile(2n, w.bia.id, again.path);
    expect((await viewsOf(2n, w.bia.id))["Por status"]).toEqual(
      byStatusIncomplete,
    );
  });

  test("a status of the Pessoal that a task takes under another name is not taken by a view", async () => {
    const w = await world();
    await personalSeed(w.headers);
    const [own] = await prisma.taskStatus.findMany({
      where: { orgId: 1n, isDefault: true, workflow: { isDefault: true } },
      select: { id: true, name: true, workflow: { select: { name: true } } },
    });
    if (!own) throw new Error("the seed has a default status");
    const filter = { field: "status", op: "eq", value: own.id.toString() };
    await okJson(
      await json(
        "/api/v1/saved-views",
        "POST",
        { name: "Entrada", filter },
        w.headers,
      ),
      201,
    );
    const archive = await exportTo(w.headers, "p.zip", "personal");
    await prisma.taskStatus.updateMany({
      where: { orgId: 2n, isDefault: true, workflow: { isDefault: true } },
      data: { name: "Caixa de entrada" },
    });
    await importFile(2n, w.dona.id, archive.path);
    expect((await viewsOf(2n, w.dona.id)).Entrada).toEqual({
      ...filter,
      value: marker(1, own.name, own.workflow.name),
    });
  });

  test("only the exporter, back at the same installation, has a status kept by its number", async () => {
    const w = await world();
    await personalSeed(w.headers);
    await viewsByIdsOutsideThePessoal(w.headers);
    const archive = await exportTo(w.headers, "p.zip", "personal");
    await importFile(1n, w.bia.id, archive.path);
    expect((await viewsOf(1n, w.bia.id))["Por status"]).toEqual(
      byStatusIncomplete,
    );

    await prisma.savedView.deleteMany({ where: { ownerId: w.dona.id } });
    const id = await createFileImport({
      orgId: 1n,
      userId: w.dona.id,
      archivePath: archive.path,
    });
    await runInOrganization(1n, w.dona.id, () => parseImport(1n, id));
    await requestApply(1n, id, w.dona.id);
    const run = await prisma.import.findUniqueOrThrow({ where: { id } });
    // NOTE: another uuid than the archive's is another installation, while every status here keeps the
    // number the archive has.
    const orgUuid = crypto.randomUUID();
    const write = () =>
      runInOrganization(1n, w.dona.id, async () => {
        const { fileSource, ZipReader } = await import(
          "@/shared/portability/zip"
        );
        const { model } = await readProjectsArchive(fileSource(archive.path));
        const writer = new ImportWriter(
          { orgId: 1n, importId: id, importerId: w.dona.id, orgUuid },
          model,
          run.plan as never,
        );
        return writer.run(await ZipReader.open(fileSource(archive.path)));
      });
    const report = await write();
    expect((await viewsOf(1n, w.dona.id))["Por status"]).toEqual(
      byStatusIncomplete,
    );
    const said = lossesOf(report, "view_incomplete");
    expect(said).toEqual([expect.stringContaining('"Por status"')]);
    // NOTE: the same run once more, as a resume finds the views the attempt before it wrote.
    const resumed = await write();
    expect(resumed.created["saved-views"]).toBe(report.created["saved-views"]);
    expect(lossesOf(resumed, "view_incomplete")).toEqual(said);
  });

  test("a personal archive reaches only its recipient's Pessoal: a task moved out of it since is neither matched natively nor written under", async () => {
    const w = await world();
    const moved = await personalSeed(w.headers);
    const archive = await exportTo(w.headers, "p.zip", "personal");
    // NOTE: at home, the exporter restoring their own archive: the task moved to a shared project
    // since is not matched by its number (that match is only inside the Pessoal), so it comes back as
    // a copy in the Pessoal with its comment; the one still there is the same row.
    const shared = await createProject(w.headers, { title: "Compartilhado" });
    expect(
      (await moveTask(w.headers, moved.id, shared.id)).status,
    ).toBeLessThan(300);
    const home = await importFile(1n, w.dona.id, archive.path);
    expect(home.report.created.tasks).toBe(1);
    expect(home.report.created.comments).toBe(1);
    expect(
      await prisma.comment.count({
        where: { orgId: 1n, entityType: "TASK", entityId: BigInt(moved.id) },
      }),
    ).toBe(1);
    // NOTE: elsewhere, an imported task moved out of the Pessoal is found by its key and skipped,
    // with nothing written under it and the report saying so.
    await importFile(2n, w.dona.id, archive.path);
    const copy = await prisma.task.findFirstOrThrow({
      where: { orgId: 2n, title: "Comprar café" },
      select: { id: true },
    });
    const there = await prisma.taskWorkflow.findFirstOrThrow({
      where: { orgId: 2n, isDefault: true },
      select: { id: true },
    });
    const out = await prisma.project.create({
      data: {
        orgId: 2n,
        kind: "STANDARD",
        title: "Fora",
        workflowId: there.id,
      },
      select: { id: true },
    });
    await prisma.task.update({
      where: { id: copy.id },
      data: { projectId: out.id },
    });
    // NOTE: what is already under it is skipped as ever; what the archive brings that is not there
    // is named, one loss per record, under the same kind as the task's.
    const kept = await importFile(2n, w.dona.id, archive.path);
    expect(kept.report.skipped.comments).toBe(1);
    expect(
      kept.report.losses.filter((l) => l.sourceRef.startsWith("comments:")),
    ).toEqual([]);
    await prisma.comment.deleteMany({
      where: { orgId: 2n, entityType: "TASK", entityId: copy.id },
    });
    const source = await prisma.comment.findFirstOrThrow({
      where: { orgId: 1n, entityType: "TASK", entityId: BigInt(moved.id) },
      select: { id: true },
    });
    const again = await importFile(2n, w.dona.id, archive.path);
    expect(again.report.created.tasks).toBe(0);
    expect(again.report.created.comments).toBe(0);
    expect(again.report.losses.map((l) => l.kind)).toContain("outside_pessoal");
    expect(
      again.report.losses.filter((l) => l.sourceRef.startsWith("comments:")),
    ).toEqual([
      expect.objectContaining({
        kind: "outside_pessoal",
        sourceRef: `comments:${source.id}`,
      }),
    ]);
    expect(
      await prisma.comment.count({
        where: { orgId: 2n, entityType: "TASK", entityId: copy.id },
      }),
    ).toBe(0);
  });

  test.skipIf(!bucketUp)(
    "under a personal task moved out of the Pessoal, a settled review and a file not there are named, and a file whose task moves while the run writes is named too",
    async () => {
      const w = await world();
      const first = await personalSeed(w.headers);
      const file = await uploadFile(w.headers as never, first.id, {
        fileName: "receita.txt",
        contentType: "text/plain",
        bytes: bytesOf(48, 5),
      });
      const review = await prisma.taskWait.create({
        data: {
          orgId: 1n,
          taskId: BigInt(first.id),
          approverId: w.bia.id,
          requestedById: w.dona.id,
          requestedVia: "WEB",
          resolvedAt: new Date(),
          resolvedById: w.bia.id,
          outcome: "CHANGES_REQUESTED",
          onApprove: "return",
        },
        select: { id: true },
      });
      const archive = await exportTo(w.headers, "p.zip", "personal");
      const brought = await importFile(2n, w.dona.id, archive.path);
      expect(brought.report.created.attachments).toBe(1);
      expect(brought.report.created.reviews).toBe(1);
      const copy = await prisma.task.findFirstOrThrow({
        where: { orgId: 2n, title: "Comprar café" },
        select: { id: true, projectId: true, statusId: true },
      });
      const there = await prisma.taskWorkflow.findFirstOrThrow({
        where: { orgId: 2n, isDefault: true },
        select: { id: true },
      });
      const out = await prisma.project.create({
        data: {
          orgId: 2n,
          kind: "STANDARD",
          title: "Fora",
          workflowId: there.id,
        },
        select: { id: true },
      });
      const outStatus = await prisma.taskStatus.findFirstOrThrow({
        where: { workflowId: there.id, isDefault: true },
        select: { id: true },
      });
      const moveOut = () =>
        prisma.task.update({
          where: { id: copy.id },
          data: { projectId: out.id, statusId: outStatus.id },
        });
      const clearUnder = async () => {
        await prisma.taskWait.deleteMany({
          where: { orgId: 2n, taskId: copy.id },
        });
        // NOTE: the objects first, while the rows still name them, so no run leaves one in the bucket.
        const stored = await prisma.attachment.findMany({
          where: { orgId: 2n, taskId: copy.id },
          select: { storageKey: true },
        });
        for (const row of stored) await bucket.delete(row.storageKey);
        await prisma.attachment.deleteMany({
          where: { orgId: 2n, taskId: copy.id },
        });
        await prisma.comment.deleteMany({
          where: { orgId: 2n, entityType: "TASK", entityId: copy.id },
        });
      };
      await moveOut();
      await clearUnder();
      // NOTE: moved before the run: the review and the file the archive brings, no longer there, are
      // named one by one, and nothing is written under the task.
      const named = await importFile(2n, w.dona.id, archive.path);
      const refs = (r: typeof named.report) =>
        r.losses
          .filter((l) => l.kind === "outside_pessoal")
          .map((l) => l.sourceRef);
      expect(refs(named.report)).toEqual(
        expect.arrayContaining([
          `reviews:${review.id}`,
          `attachments:${file.id}`,
        ]),
      );
      expect(named.report.skipped.reviews).toBe(0);
      expect(named.report.skipped.attachments).toBe(0);
      expect(
        await prisma.attachment.count({
          where: { orgId: 2n, taskId: copy.id },
        }),
      ).toBe(0);
      expect(
        await prisma.taskWait.count({ where: { orgId: 2n, taskId: copy.id } }),
      ).toBe(0);
      // NOTE: moved while the run writes: back in the Pessoal when its project's transaction runs, out
      // of it once that committed (its comment is in), before the file goes up.
      await prisma.task.update({
        where: { id: copy.id },
        data: { projectId: copy.projectId, statusId: copy.statusId },
      });
      const id = await createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: archive.path,
      });
      await runInOrganization(2n, w.dona.id, () => parseImport(2n, id));
      await requestApply(2n, id, w.dona.id);
      const run = await prisma.import.findUniqueOrThrow({ where: { id } });
      let movedOut = false;
      const moveWhileWriting = async () => {
        if (movedOut) return;
        const written = await prisma.comment.count({
          where: { orgId: 2n, entityType: "TASK", entityId: copy.id },
        });
        if (written === 0) return;
        await moveOut();
        movedOut = true;
      };
      const report = await runInOrganization(2n, w.dona.id, async () => {
        const { readProjectsArchive: read } = await import(
          "@/shared/portability/archive"
        );
        const { fileSource, ZipReader } = await import(
          "@/shared/portability/zip"
        );
        const parsed = await read(fileSource(archive.path));
        const org = await prisma.organization.findUniqueOrThrow({
          where: { id: 2n },
        });
        const writer = new ImportWriter(
          {
            orgId: 2n,
            importId: id,
            importerId: w.dona.id,
            orgUuid: org.uuid,
          },
          parsed.model,
          run.plan as never,
          () => new Date(),
          moveWhileWriting,
        );
        return writer.run(await ZipReader.open(fileSource(archive.path)));
      });
      expect(movedOut).toBe(true);
      expect(report.created.attachments).toBe(0);
      expect(report.skipped.attachments).toBe(0);
      expect(refs(report)).toContain(`attachments:${file.id}`);
      expect(
        await prisma.attachment.count({
          where: { orgId: 2n, taskId: copy.id, status: "READY" },
        }),
      ).toBe(0);
    },
  );

  test("a personal archive holding a task and a copy of it with the same scoped key brings the task once and names the copy", async () => {
    const w = await world();
    const moved = await personalSeed(w.headers);
    const archive = await exportTo(w.headers, "p.zip", "personal");
    const pessoal = await pessoalOf(1n, w.dona.id);
    if (!pessoal) throw new Error("the Pessoal exists");
    const shared = await createProject(w.headers, { title: "Compartilhado" });
    expect(
      (await moveTask(w.headers, moved.id, shared.id)).status,
    ).toBeLessThan(300);
    // NOTE: the restore makes a copy keyed by the original; the original then comes back to the Pessoal.
    await importFile(1n, w.dona.id, archive.path);
    await prisma.task.update({
      where: { id: BigInt(moved.id) },
      data: { projectId: pessoal.id },
    });
    const both = await exportTo(w.headers, "p2.zip", "personal");
    const { report } = await importFile(2n, w.dona.id, both.path);
    expect(report.created.tasks).toBe(2);
    expect(report.losses.map((l) => l.kind)).toContain("key_collision");
  });

  test("an organization's archive restores a personal copy moved to a shared project by its own key, never as the original it came from", async () => {
    const w = await world();
    await personalSeed(w.headers);
    const archive = await exportTo(w.headers, "p.zip", "personal");
    await importFile(1n, w.bia.id, archive.path);
    const pessoal = await pessoalOf(1n, w.bia.id);
    if (!pessoal) throw new Error("Bia has a Pessoal");
    const copy = await prisma.task.findFirstOrThrow({
      where: { orgId: 1n, projectId: pessoal.id, title: "Comprar café" },
      select: { id: true },
    });
    const shared = await createProject(w.headers, { title: "Compartilhado" });
    await prisma.task.update({
      where: { id: copy.id },
      data: { projectId: BigInt(shared.id) },
    });
    const org = await exportTo(w.headers, "o.zip");
    // NOTE: the copy is purged; the original still sits in Dona's Pessoal, under the same origin id.
    await prisma.$executeRaw`DELETE FROM tasks WHERE id = ${copy.id}`;
    const { report } = await importFile(1n, w.dona.id, org.path);
    expect(report.created.tasks).toBe(1);
    expect(
      await prisma.task.count({
        where: {
          orgId: 1n,
          projectId: BigInt(shared.id),
          title: "Comprar café",
        },
      }),
    ).toBe(1);
  });

  test("a personal restore never closes a subtask cycle: the hierarchy here stays and the link is a loss", async () => {
    const w = await world();
    const a = await createTask(w.headers, { title: "Filha" });
    const b = await createTask(w.headers, { title: "Mãe" });
    await okJson(
      await postLink(w.headers, a.id, { kind: "SUBTASK_OF", toTaskId: b.id }),
      201,
    );
    const archive = await exportTo(w.headers, "p.zip", "personal");
    // NOTE: the hierarchy turned around since the export.
    await prisma.entityLink.deleteMany({
      where: { orgId: 1n, kind: "SUBTASK_OF" },
    });
    await okJson(
      await postLink(w.headers, b.id, { kind: "SUBTASK_OF", toTaskId: a.id }),
      201,
    );
    const { report } = await importFile(1n, w.dona.id, archive.path);
    expect(report.losses.map((l) => l.kind)).toContain("link_cycle");
    const links = await prisma.entityLink.findMany({
      where: { orgId: 1n, kind: "SUBTASK_OF" },
      select: { fromId: true, toId: true },
    });
    expect(links).toEqual([{ fromId: BigInt(b.id), toId: BigInt(a.id) }]);
  });

  test("a personal run is its person's alone, and an organization's archive is refused to a member without the admin view", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const org = await exportTo(w.headers, "a.zip");
    const id = await createFileImport({
      orgId: 2n,
      userId: w.bia.id,
      archivePath: org.path,
    });
    const plan = await runInOrganization(2n, w.bia.id, () =>
      parseImport(2n, id),
    );
    expect(plan?.refused).toEqual({ code: "not_admin" });
    expect(await prisma.task.count({ where: { orgId: 2n } })).toBe(0);

    await personalSeed(w.biaHeaders);
    const personal = await exportTo(w.biaHeaders, "pb.zip", "personal");
    const run = await createFileImport({
      orgId: 2n,
      userId: w.bia.id,
      archivePath: personal.path,
    });
    await runInOrganization(2n, w.bia.id, () => parseImport(2n, run));
    await expect(requestApply(2n, run, w.dona.id)).rejects.toMatchObject({
      code: "not_found",
    });
    await requestApply(2n, run, w.bia.id);
    // NOTE: its apply is a job kind of its own, which a replica of an older release never claims.
    expect(
      await prisma.job.count({
        where: {
          kind: "import_apply_personal",
          payload: { path: ["importId"], equals: run.toString() },
        },
      }),
    ).toBe(1);
    // NOTE: and a person who left the organization before the apply started gets nothing written.
    await prisma.organizationMember.deleteMany({
      where: { orgId: 2n, userId: w.bia.id },
    });
    await expect(
      runInOrganization(2n, w.bia.id, () => applyImport(2n, run)),
    ).rejects.toMatchObject({ code: "not_member" });
    expect(await prisma.task.count({ where: { orgId: 2n } })).toBe(0);
  });

  test("an archive over a limit is refused in the plan with the number, before anything is written", async () => {
    const w = await world();
    await seed(w.headers, w.biaHeaders, w.bia.id);
    const archive = await exportTo(w.headers, "a.zip");
    const limits = { ...config.imports };
    const storage = config.limits.orgStorageBytes;
    try {
      config.imports.maxTasks = 2;
      const tasks = await createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: archive.path,
      });
      expect(
        await runInOrganization(2n, w.dona.id, () => parseImport(2n, tasks)),
      ).toMatchObject({
        refused: { code: "too_many_tasks", count: 6, limit: 2 },
      });
      config.imports.maxTasks = limits.maxTasks;
      config.imports.maxArchiveBytes = 100;
      const size = await createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: archive.path,
      });
      expect(
        await runInOrganization(2n, w.dona.id, () => parseImport(2n, size)),
      ).toMatchObject({
        refused: {
          code: "archive_too_large",
          size: archive.bytes.length,
          limit: 100,
        },
      });
      config.imports.maxArchiveBytes = limits.maxArchiveBytes;
      expect(await prisma.task.count({ where: { orgId: 2n } })).toBe(0);
      if (!bucketUp) return;
      // NOTE: the files do not fit the storage: the plan says so, and the apply refuses unless the run
      // leaves them out.
      config.limits.orgStorageBytes = 10n;
      const files = await createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: archive.path,
      });
      const plan = await runInOrganization(2n, w.dona.id, () =>
        parseImport(2n, files),
      );
      expect(plan?.files.fits).toBe(false);
      await requestApply(2n, files, w.dona.id);
      await expect(
        runInOrganization(2n, w.dona.id, () => applyImport(2n, files)),
      ).rejects.toMatchObject({ code: "files_over_quota" });
      expect(await prisma.task.count({ where: { orgId: 2n } })).toBe(0);
      const without = await createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: archive.path,
        withoutFiles: true,
      });
      await runInOrganization(2n, w.dona.id, () => parseImport(2n, without));
      await requestApply(2n, without, w.dona.id);
      const report = await runInOrganization(2n, w.dona.id, () =>
        applyImport(2n, without),
      );
      expect(report?.created.tasks).toBe(6);
      expect(report?.created.attachments).toBe(0);
      expect(report?.losses.map((l) => l.kind)).toContain(
        "attachments_left_out",
      );
    } finally {
      config.imports.maxTasks = limits.maxTasks;
      config.imports.maxArchiveBytes = limits.maxArchiveBytes;
      config.limits.orgStorageBytes = storage;
    }
  });

  test("a personal export with no Pessoal yet, only a saved view of its person, comes in as the recipient's view", async () => {
    const w = await world();
    await okJson(
      await json(
        "/api/v1/saved-views",
        "POST",
        {
          name: "Minhas",
          filter: { field: "text", op: "contains", value: "café" },
        },
        w.biaHeaders,
      ),
      201,
    );
    await prisma.project.deleteMany({
      where: { orgId: 1n, kind: "PERSONAL", ownerId: w.bia.id },
    });
    const archive = await exportTo(w.biaHeaders, "pv.zip", "personal");
    const { report } = await importFile(2n, w.bia.id, archive.path);
    expect(report.created["saved-views"]).toBe(1);
    expect(
      await prisma.savedView.count({
        where: { orgId: 2n, ownerId: w.bia.id, name: "Minhas" },
      }),
    ).toBe(1);
    // NOTE: and no Pessoal appears that the archive did not have.
    expect(await pessoalOf(2n, w.bia.id)).toBeNull();
  });

  test("the archive inflates within twice the configured bound, and the files are held to the storage as it is at the apply", async () => {
    const w = await world();
    const seeded = await seed(w.headers, w.biaHeaders, w.bia.id);
    // NOTE: a description that deflates about ten times over (a run of one letter, then ten letters of
    // noise), under the 50:1 past which the writer stores an entry as it is.
    let state = 7;
    const noise = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return String.fromCharCode(97 + (state % 26));
    };
    for (const n of [1, 2, 3])
      await createTask(w.headers, {
        title: `Longa ${n}`,
        projectId: seeded.parent.id,
        description: Array.from(
          { length: 450 },
          () => "a".repeat(90) + Array.from({ length: 10 }, noise).join(""),
        ).join(""),
      });
    const archive = await exportTo(w.headers, "a.zip");
    const limits = { ...config.imports };
    const storage = config.limits.orgStorageBytes;
    try {
      // NOTE: the zip itself fits, but what it inflates to passes twice the bound.
      config.imports.maxArchiveBytes = archive.bytes.length;
      const inflated = await createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: archive.path,
      });
      await runInOrganization(2n, w.dona.id, () =>
        parseImport(2n, inflated),
      ).catch(() => null);
      const run = await prisma.import.findUniqueOrThrow({
        where: { id: inflated },
      });
      expect(run.status).toBe("FAILED");
      expect(run.error ?? "").toContain("inflates");
      config.imports.maxArchiveBytes = limits.maxArchiveBytes;
      if (!bucketUp) return;
      // NOTE: the plan saw room; an upload since took it, so the apply refuses before writing.
      const late = await createFileImport({
        orgId: 2n,
        userId: w.dona.id,
        archivePath: archive.path,
      });
      const plan = await runInOrganization(2n, w.dona.id, () =>
        parseImport(2n, late),
      );
      expect(plan?.files.fits).toBe(true);
      config.limits.orgStorageBytes = 10n;
      await requestApply(2n, late, w.dona.id);
      await expect(
        runInOrganization(2n, w.dona.id, () => applyImport(2n, late)),
      ).rejects.toMatchObject({ code: "files_over_quota" });
      expect(await prisma.task.count({ where: { orgId: 2n } })).toBe(0);
    } finally {
      config.imports.maxTasks = limits.maxTasks;
      config.imports.maxArchiveBytes = limits.maxArchiveBytes;
      config.limits.orgStorageBytes = storage;
    }
  });

  test("an imported review keeps which completion it caused: a complete approval shows, a return approval followed by a completion by hand does not", async () => {
    const w = await world();
    const project = await createProject(w.headers, { title: "Revisões" });
    const approved = await createTask(w.headers, {
      title: "Aprovada e concluída",
      projectId: project.id,
    });
    const asked = await okJson<{ task: { review: { id: string } } }>(
      await json(
        `/api/v1/tasks/${approved.id}/review`,
        "POST",
        { approverId: w.bia.id.toString(), onApprove: "complete" },
        w.headers,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${approved.id}/review/approve`,
        "POST",
        { reviewId: asked.task.review.id },
        w.biaHeaders,
      ),
    );
    const returned = await createTask(w.headers, {
      title: "Devolvida e concluída à mão",
      projectId: project.id,
    });
    const back = await okJson<{ task: { review: { id: string } } }>(
      await json(
        `/api/v1/tasks/${returned.id}/review`,
        "POST",
        { approverId: w.bia.id.toString(), onApprove: "return" },
        w.headers,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${returned.id}/review/approve`,
        "POST",
        { reviewId: back.task.review.id },
        w.biaHeaders,
      ),
    );
    await okJson(
      await json(
        `/api/v1/tasks/${returned.id}/complete`,
        "POST",
        {},
        w.headers,
      ),
    );
    // NOTE: the approver completing a `return` request by hand closes it by the approval too.
    const byHand = await createTask(w.headers, {
      title: "Concluída pela aprovadora",
      projectId: project.id,
    });
    await okJson(
      await json(
        `/api/v1/tasks/${byHand.id}/review`,
        "POST",
        { approverId: w.bia.id.toString(), onApprove: "return" },
        w.headers,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${byHand.id}/complete`,
        "POST",
        {},
        w.biaHeaders,
      ),
    );
    type Read = { lastApproval: { by: { id: string } } | null };
    const source = {
      approved: await okJson<Read>(
        await api(`/api/v1/tasks/${approved.id}`, { headers: w.headers }),
      ),
      returned: await okJson<Read>(
        await api(`/api/v1/tasks/${returned.id}`, { headers: w.headers }),
      ),
    };
    expect(source.approved.lastApproval?.by.id).toBe(w.bia.id.toString());
    expect(source.returned.lastApproval).toBeNull();
    const byHandSource = await okJson<Read>(
      await api(`/api/v1/tasks/${byHand.id}`, { headers: w.headers }),
    );
    expect(byHandSource.lastApproval?.by.id).toBe(w.bia.id.toString());
    const archive = await exportTo(w.headers, "a.zip");
    await importFile(2n, w.dona.id, archive.path);
    const asB = inOrg(w.cookie, "outra");
    const number = async (title: string) =>
      (
        await prisma.task.findFirstOrThrow({
          where: { orgId: 2n, title },
          select: { number: true },
        })
      ).number;
    const imported = {
      approved: await okJson<Read>(
        await api(`/api/v1/tasks/${await number("Aprovada e concluída")}`, {
          headers: asB,
        }),
      ),
      returned: await okJson<Read>(
        await api(
          `/api/v1/tasks/${await number("Devolvida e concluída à mão")}`,
          { headers: asB },
        ),
      ),
    };
    expect(imported.approved.lastApproval?.by.id).toBe(w.bia.id.toString());
    expect(imported.returned.lastApproval).toBeNull();
    const byHandImported = await okJson<Read>(
      await api(`/api/v1/tasks/${await number("Concluída pela aprovadora")}`, {
        headers: asB,
      }),
    );
    expect(byHandImported.lastApproval?.by.id ?? null).toBe(
      byHandSource.lastApproval?.by.id ?? null,
    );
  });
});
