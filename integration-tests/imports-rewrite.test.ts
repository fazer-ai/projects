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
import { bucketUp, uploadFile } from "./helpers/attachments";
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

// NOTE: fazer-ai/projects#948 (docs/portability.md 4.4). The import's last pass: references, mentions
// and app links in what the run wrote point at the destination's rows, what the archive does not bring
// becomes code, and saved views come in with their filter mapped, or not at all.

const { registerAppJobs } = await import("@/api/jobs");
const { runTickOnce } = await import("@/api/features/core/jobs/jobs.runtime");
const { applyImport, requestApply } = await import(
  "@/api/features/portability/imports.service"
);

type Run = {
  id: string;
  status: string;
  report: {
    created: Record<string, number>;
    losses: Array<{ kind: string; sourceRef: string; detail: string }>;
  } | null;
};

const originalExportsDir = config.exports.dir;
let dir = "";

const tick = () => runTickOnce({ now: new Date(Date.now() + 60 * 60_000) });

async function exportOf(
  headers: Record<string, string>,
  includeAttachments = true,
): Promise<string> {
  const asked = await okJson<{ id: string }>(
    await json(
      "/api/v1/exports",
      "POST",
      { scope: "organization", includeAttachments },
      headers,
    ),
    202,
  );
  for (let i = 0; i < 40; i++) {
    const row = await prisma.export.findUnique({
      where: { id: BigInt(asked.id) },
    });
    if (row?.status === "READY") return asked.id;
    await tick();
  }
  throw new Error(`export ${asked.id} did not settle`);
}

async function applied(
  headers: Record<string, string>,
  exportId: string,
  slug: string,
) {
  const run = await okJson<Run>(
    await json(
      "/api/v1/imports",
      "POST",
      { source: "projects", input: { exportId, organization: slug } },
      headers,
    ),
    201,
  );
  expect(
    (
      await json(
        `/api/v1/imports/${run.id}/apply`,
        "POST",
        {},
        { ...headers, "Idempotency-Key": `apply-${run.id}` },
      )
    ).status,
  ).toBe(202);
  for (let i = 0; i < 40; i++) {
    const now = await okJson<Run>(
      await api(`/api/v1/imports/${run.id}`, { headers }),
    );
    if (now.status !== "APPLYING") return now;
    await tick();
  }
  throw new Error(`import ${run.id} did not settle`);
}

describeIntegration(
  "the import's rewrite of references and views (#948)",
  () => {
    beforeAll(async () => {
      await snapshotSeedStatuses();
      registerAppJobs();
      dir = await mkdtemp(join(tmpdir(), "imports-rewrite-test-"));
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

    test("references, mentions and app links come in pointing at the destination, and a view with an unmapped operand stays out", async () => {
      const dona = await createHuman({
        email: "dona@example.com",
        handle: "dona",
        orgRole: "owner",
      });
      const bia = await createHuman({
        email: "bia@example.com",
        handle: "bia",
      });
      // NOTE: zed is a member of the source only: nobody at the destination.
      const zed = await createHuman({
        email: "zed@example.com",
        handle: "zed",
        name: "Zed #1 de @bia",
      });
      const cookie = await sessionCookieFor(dona);
      await openOrganization(2n, "outra");
      await prisma.organizationMember.createMany({
        data: [
          { orgId: 2n, userId: dona.id, role: "owner" },
          { orgId: 2n, userId: bia.id, role: "member" },
        ],
      });
      const one = await prisma.organization.findUniqueOrThrow({
        where: { id: 1n },
        select: { slug: true },
      });
      const h1 = withCookie(cookie);
      const h2 = {
        ...withCookie(cookie),
        "X-Organization": "outra",
        "X-Organization-Id": "outra:",
      };
      // NOTE: the destination already has rows, so every number moves.
      const busy = await createProject(h2, { title: "Já existia" });
      for (let i = 0; i < 3; i++)
        await createTask(h2, { title: `Ocupa ${i}`, projectId: busy.id });
      const p1 = await createProject(h1, { title: "Origem 1" });
      const p2 = await createProject(h1, { title: "Origem 2" });
      // NOTE: projects the destination creates after the source's, so their numbers part.
      for (let i = 0; i < 3; i++)
        await createProject(h2, { title: `Também existia ${i}` });
      const b = await createTask(h1, { title: "Tarefa B", projectId: p2.id });
      const comment = await okJson<{ id: string }>(
        await postTaskComment(h1, b.id, {
          body: `fala com @zed sobre #${b.id}`,
        }),
        201,
      );
      // NOTE: a text the rewrite leaves as it is still gets its mentions resolved here.
      await okJson(await postTaskComment(h1, b.id, { body: "só @bia" }), 201);
      await createTask(h1, {
        title: "Só menciona",
        projectId: p1.id,
        description: "cc @bia",
      });
      // NOTE: the line naming who was assigned at the origin is a name, never a reference or a mention.
      await createTask(h1, {
        title: "Do zed na origem",
        projectId: p1.id,
        description: `ver #${b.id}`,
        assigneeIds: [zed.id.toString()],
      });
      const origin = new URL(config.publicUrl).origin;
      await createTask(h1, {
        title: "Tarefa A",
        projectId: p1.id,
        description: [
          `ver #${b.id} e ##${p2.id}, não #999999.`,
          `\`#${b.id}\` fica, e https://example.com/#${b.id} também.`,
          `[o comentário](${origin}/${one.slug}/t/${b.id}#c-${comment.id}) e [antigo](/t/${b.id})`,
          "cc @bia e @zed",
        ].join("\n\n"),
      });
      await okJson(
        await json(
          "/api/v1/saved-views",
          "POST",
          {
            name: "Da origem 2",
            shared: true,
            filter: {
              and: [
                { field: "project", op: "eq", value: p2.id },
                {
                  field: "assignee",
                  op: "in",
                  value: ["me", bia.id.toString()],
                },
              ],
            },
          },
          h1,
        ),
        201,
      );
      await okJson(
        await json(
          "/api/v1/saved-views",
          "POST",
          {
            name: "Do zed",
            shared: true,
            filter: { field: "assignee", op: "eq", value: zed.id.toString() },
          },
          h1,
        ),
        201,
      );
      const run = await applied(h2, await exportOf(h1), one.slug);
      expect(run.status).toBe("DONE");
      const [a2, b2, p22] = await Promise.all([
        prisma.task.findFirstOrThrow({
          where: { orgId: 2n, title: "Tarefa A" },
          select: { description: true, mentionUserIds: true },
        }),
        prisma.task.findFirstOrThrow({
          where: { orgId: 2n, title: "Tarefa B" },
          select: { id: true, number: true },
        }),
        prisma.project.findFirstOrThrow({
          where: { orgId: 2n, title: "Origem 2" },
          select: { id: true, number: true },
        }),
      ]);
      expect(b2.number.toString()).not.toBe(b.id);
      expect(p22.number.toString()).not.toBe(p2.id);
      const c2 = await prisma.comment.findFirstOrThrow({
        where: { orgId: 2n, entityId: b2.id, body: { startsWith: "fala" } },
        select: { id: true, body: true },
      });
      expect(a2.description).toBe(
        [
          `ver #${b2.number} e ##${p22.number}, não \`${one.slug}#999999\`.`,
          `\`#${b.id}\` fica, e https://example.com/#${b.id} também.`,
          `[o comentário](${origin}/outra/t/${b2.number}#c-${c2.id}) e [antigo](/outra/t/${b2.number})`,
          "cc @bia e `@zed`",
        ].join("\n\n"),
      );
      expect(a2.mentionUserIds).toEqual([bia.id]);
      expect(
        await prisma.task.findFirstOrThrow({
          where: { orgId: 2n, title: "Só menciona" },
          select: { description: true, mentionUserIds: true },
        }),
      ).toEqual({ description: "cc @bia", mentionUserIds: [bia.id] });
      expect(
        await prisma.task.findFirstOrThrow({
          where: { orgId: 2n, title: "Do zed na origem" },
          select: { description: true, mentionUserIds: true },
        }),
      ).toEqual({
        description: `ver #${b2.number}\n\nResponsável na origem: Zed #1 de @bia`,
        mentionUserIds: [],
      });
      expect(c2.body).toBe(`fala com \`@zed\` sobre #${b2.number}`);
      expect(
        (
          await prisma.comment.findFirstOrThrow({
            where: { orgId: 2n, entityId: b2.id, body: "só @bia" },
            select: { mentionUserIds: true },
          })
        ).mentionUserIds,
      ).toEqual([bia.id]);
      // NOTE: the view of a mapped filter comes in with its operands here, `me` kept.
      const view = await prisma.savedView.findFirstOrThrow({
        where: { orgId: 2n, name: "Da origem 2" },
        select: { filter: true },
      });
      expect(view.filter).toEqual({
        and: [
          { field: "project", op: "eq", value: p22.number.toString() },
          { field: "assignee", op: "in", value: ["me", bia.id.toString()] },
        ],
      });
      expect(
        await prisma.savedView.count({ where: { orgId: 2n, name: "Do zed" } }),
      ).toBe(0);
      expect(
        run.report?.losses.find((l) => l.kind === "view_operand_unmapped"),
      ).toMatchObject({ detail: expect.stringContaining("Do zed") });
      // NOTE: every row of the run is stamped, so a resume has nothing left to rewrite.
      expect(
        await prisma.importItem.count({
          where: { importId: BigInt(run.id), linksResolvedAt: null },
        }),
      ).toBe(0);
    });

    test("a file the archive names but does not carry becomes its name in a description and a comment, link or image, with no address of the source", async () => {
      if (!bucketUp) return;
      const dona = await createHuman({
        email: "dona@example.com",
        handle: "dona",
        orgRole: "owner",
      });
      const cookie = await sessionCookieFor(dona);
      await openOrganization(2n, "outra");
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: dona.id, role: "owner" },
      });
      const one = await prisma.organization.findUniqueOrThrow({
        where: { id: 1n },
        select: { slug: true },
      });
      const h1 = withCookie(cookie);
      const h2 = {
        ...withCookie(cookie),
        "X-Organization": "outra",
        "X-Organization-Id": "outra:",
      };
      const p = await createProject(h1, { title: "Origem" });
      const holder = await createTask(h1, {
        title: "Com arquivos",
        projectId: p.id,
      });
      const recibo = await uploadFile(h1 as never, holder.id, {
        fileName: "recibo.pdf",
        contentType: "application/pdf",
        bytes: "%PDF-1.4 recibo",
      });
      const foto = await uploadFile(h1 as never, holder.id, {
        fileName: "foto.png",
        contentType: "image/png",
        bytes: "png",
      });
      // NOTE: the link's text and the image's alt are not the files' names: the archive's names are.
      const text = `[o recibo](/api/v1/attachments/${recibo.id}/content?org=${one.slug}) e ![](/api/v1/attachments/${foto.id}/content?org=${one.slug})`;
      await okJson(
        await json(
          `/api/v1/tasks/${holder.id}`,
          "PATCH",
          { description: text },
          h1,
        ),
      );
      await okJson(await postTaskComment(h1, holder.id, { body: text }), 201);
      // NOTE: another task's row names the file only as its link says (Codex r7 on #975).
      await createTask(h1, {
        title: "Aponta de fora",
        projectId: p.id,
        description: `[documento](/api/v1/attachments/${recibo.id}/content?org=${one.slug})`,
      });
      const exportId = await exportOf(h1, false);
      const run = await applied(h2, exportId, one.slug);
      expect(run.status).toBe("DONE");
      const task = await prisma.task.findFirstOrThrow({
        where: { orgId: 2n, title: "Com arquivos" },
        select: { id: true, description: true },
      });
      const comment = await prisma.comment.findFirstOrThrow({
        where: { entityType: "TASK", entityId: task.id },
        select: { body: true },
      });
      const expected =
        "`recibo.pdf` (anexo não importado) e `foto.png` (anexo não importado)";
      expect(task.description).toBe(expected);
      expect(comment.body).toBe(expected);
      expect(
        (
          await prisma.task.findFirstOrThrow({
            where: { orgId: 2n, title: "Aponta de fora" },
            select: { description: true },
          })
        ).description,
      ).toBe("`documento` (anexo não importado)");
    });

    test("a run that failed before the rewrite and is applied again leaves what a member edited since, and file links follow the file", async () => {
      if (!bucketUp) return;
      const dona = await createHuman({
        email: "dona@example.com",
        handle: "dona",
        orgRole: "owner",
      });
      const cookie = await sessionCookieFor(dona);
      await openOrganization(2n, "outra");
      await prisma.organizationMember.create({
        data: { orgId: 2n, userId: dona.id, role: "owner" },
      });
      const one = await prisma.organization.findUniqueOrThrow({
        where: { id: 1n },
        select: { slug: true },
      });
      const h1 = withCookie(cookie);
      const h2 = {
        ...withCookie(cookie),
        "X-Organization": "outra",
        "X-Organization-Id": "outra:",
      };
      const p = await createProject(h1, { title: "Origem" });
      const holder = await createTask(h1, {
        title: "Com arquivo",
        projectId: p.id,
      });
      const file = await uploadFile(h1 as never, holder.id, {
        fileName: "planta.txt",
        contentType: "text/plain",
        bytes: "planta",
      });
      await createTask(h1, {
        title: "Aponta o arquivo",
        projectId: p.id,
        description: `![planta](/api/v1/attachments/${file.id}/content) e #${holder.id}`,
      });
      await createTask(h1, {
        title: "Editada aqui",
        projectId: p.id,
        description: `ver #${holder.id}`,
      });
      // NOTE: the destination already has rows, so every number moves.
      for (let i = 0; i < 3; i++)
        await createTask(h2, {
          title: `Ocupa ${i}`,
          projectId: (await createProject(h2, { title: `Já ${i}` })).id,
        });
      const exportId = await exportOf(h1);
      const run = await okJson<Run>(
        await json(
          "/api/v1/imports",
          "POST",
          { source: "projects", input: { exportId, organization: one.slug } },
          h2,
        ),
        201,
      );
      const id = BigInt(run.id);
      await requestApply(2n, id, dona.id);
      // NOTE: the bucket is out while the files go up: the run fails with its rows in and no rewrite.
      const settings = config.attachments;
      if (!settings) throw new Error("the bucket is configured");
      config.attachments = { ...settings, endpoint: "http://127.0.0.1:1" };
      try {
        await expect(
          runInOrganization(2n, dona.id, () => applyImport(2n, id)),
        ).rejects.toThrow();
      } finally {
        config.attachments = settings;
      }
      const edited = await prisma.task.findFirstOrThrow({
        where: { orgId: 2n, title: "Editada aqui" },
        select: { number: true },
      });
      // NOTE: a member writes a reference of this organization before the run is applied again.
      await okJson(
        await json(
          `/api/v1/tasks/${edited.number}`,
          "PATCH",
          { description: "agora é #1 daqui" },
          h2,
        ),
      );
      await requestApply(2n, id, dona.id);
      await runInOrganization(2n, dona.id, () => applyImport(2n, id));
      expect(
        (
          await prisma.task.findFirstOrThrow({
            where: { orgId: 2n, title: "Editada aqui" },
            select: { description: true },
          })
        ).description,
      ).toBe("agora é #1 daqui");
      const [holder2, stored] = await Promise.all([
        prisma.task.findFirstOrThrow({
          where: { orgId: 2n, title: "Com arquivo" },
          select: { id: true, number: true },
        }),
        prisma.attachment.findFirstOrThrow({
          where: { orgId: 2n, status: "READY", fileName: "planta.txt" },
          select: { id: true },
        }),
      ]);
      expect(stored.id.toString()).not.toBe(file.id);
      expect(
        (
          await prisma.task.findFirstOrThrow({
            where: { orgId: 2n, title: "Aponta o arquivo" },
            select: { description: true },
          })
        ).description,
      ).toBe(
        `![planta](/api/v1/attachments/${stored.id}/content) e #${holder2.number}`,
      );
    });
  },
);
