import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  defaultWorkflowId,
  STATUS_EXTERNAL_ID_INDEX,
} from "@/api/features/tasks/statuses/statuses.service";
import { withIdempotency } from "@/api/lib/idempotency";
import { DEFAULT_STATUSES } from "@/shared/organizations";
import {
  describeIntegration,
  inOrganization,
  prisma,
} from "@/tests/utils/integration-db";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  agentWithKey,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#645, slice S2c (docs/organizations.md, section 5). What was unique across
// the database is unique within an organization: the same value is stored once in each, and a second
// one in the same organization is still refused (23505). Every organization has a default workflow
// of its own, and a project or a status of another organization that names none is refused by the
// workflow's composite key instead of landing in organization 1's.

const exec = (sql: string) => prisma.$executeRawUnsafe(sql);

async function outcome(sql: string): Promise<string> {
  try {
    await exec(sql);
  } catch (error) {
    const code = String(error).match(/Code: `(\d{5})`/)?.[1];
    return code ?? String(error);
  }
  return "stored";
}

async function one(sql: string): Promise<bigint> {
  const [row] = await prisma.$queryRawUnsafe<Array<{ id: bigint }>>(sql);
  if (!row) throw new Error(`no row: ${sql}`);
  return row.id;
}

describeIntegration("uniqueness is per organization", () => {
  beforeAll(() => snapshotSeedStatuses());
  beforeEach(() => resetTaskFixtures());
  // NOTE: fazer-ai/projects#748. Every case writes a row in organization 1 too (a status, a label),
  // and the beforeEach of the next test is not there after the last one: the file puts organization
  // 1's statuses and labels back on its way out, or the suites that run after it read them.
  afterEach(async () => {
    await dropOtherOrganizations();
    await resetTaskFixtures();
  });

  test("an organization is born with a default workflow and its statuses", async () => {
    const other = await openOrganization();
    const workflows = await prisma.taskWorkflow.findMany({
      where: { isDefault: true },
      orderBy: { orgId: "asc" },
      select: { orgId: true },
    });
    expect(workflows.map((row) => row.orgId)).toEqual([1n, 2n]);
    const statuses = await prisma.taskStatus.findMany({
      where: { workflowId: other.workflowId },
      orderBy: { sortOrder: "asc" },
      select: { orgId: true, name: true, category: true, isDefault: true },
    });
    expect(statuses).toEqual(
      DEFAULT_STATUSES.map(({ name, category, isDefault }) => ({
        orgId: 2n,
        name,
        category,
        isDefault,
      })),
    );
    expect(
      await outcome(
        `INSERT INTO task_workflows (org_id, name, is_default, updated_at) VALUES (2, 'Outro', true, now())`,
      ),
    ).toBe("23505");
  });

  test("the same value once in each organization, never twice in one", async () => {
    const other = await openOrganization();
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const u = ana.id;
    const workflow1 = await defaultWorkflowId(1n, prisma);
    const workflowOf = (org: number) =>
      String(org === 1 ? workflow1 : other.workflowId);
    const projectOf: Record<number, bigint> = {
      1: await one(
        `INSERT INTO projects (org_id, title, owner_id, sort_order, workflow_id, updated_at) VALUES (1, 'um', ${u}, 1024, ${workflowOf(1)}, now()) RETURNING id`,
      ),
      2: await one(
        `INSERT INTO projects (org_id, title, owner_id, sort_order, workflow_id, updated_at) VALUES (2, 'dois', ${u}, 1024, ${workflowOf(2)}, now()) RETURNING id`,
      ),
    };
    const status1 = (
      await prisma.taskStatus.findFirstOrThrow({
        where: { orgId: 1n, isDefault: true },
        select: { id: true },
      })
    ).id;
    const statusOf = (org: number) => (org === 1 ? status1 : other.status);
    const taskOf: Record<number, bigint> = {};
    for (const org of [1, 2]) {
      taskOf[org] = await one(
        `INSERT INTO tasks (org_id, project_id, status_id, title, timezone, created_by_id, created_via, sort_order, updated_at) VALUES (${org}, ${projectOf[org]}, ${statusOf(org)}, 't', 'America/Sao_Paulo', ${u}, 'WEB', 1024, now()) RETURNING id`,
      );
    }
    let n = 0;
    const cases: Record<string, (org: number) => string> = {
      "a label's title, in any case": (org) =>
        `INSERT INTO labels (org_id, title, updated_at) VALUES (${org}, '${["Bug", "bug", "BUG"][n++ % 3]}', now())`,
      "a project's external id": (org) =>
        `INSERT INTO projects (org_id, title, owner_id, sort_order, workflow_id, external_source, external_id, updated_at) VALUES (${org}, 'x', ${u}, 2048, ${workflowOf(org)}, 'trello', 'X-1', now())`,
      "a task's external id": (org) =>
        `INSERT INTO tasks (org_id, project_id, status_id, title, timezone, created_by_id, created_via, sort_order, external_source, external_id, updated_at) VALUES (${org}, ${projectOf[org]}, ${statusOf(org)}, 'x', 'America/Sao_Paulo', ${u}, 'WEB', 2048, 'trello', 'X-1', now())`,
      "an attachment's external id": (org) =>
        `INSERT INTO attachments (org_id, task_id, uploaded_via, storage_key, file_name, content_type, size, external_source, external_id, updated_at) VALUES (${org}, ${taskOf[org]}, 'WEB', 'k-${crypto.randomUUID()}', 'f.txt', 'text/plain', 1, 'trello', 'X-1', now())`,
      "a status's external id": (org) =>
        `INSERT INTO task_statuses (org_id, workflow_id, name, category, external_id, updated_at) VALUES (${org}, ${workflowOf(org)}, 'Importada ${n++}', 'TODO', 'S-1', now())`,
      "a comment's external id": (org) =>
        `INSERT INTO comments (org_id, entity_type, entity_id, author_id, author_via, body, external_id, updated_at) VALUES (${org}, 'TASK', ${taskOf[org]}, ${u}, 'WEB', 'c', 'C-1', now())`,
      "a saved view's external id": (org) =>
        `INSERT INTO saved_views (org_id, owner_id, name, slug, filter, external_id, updated_at) VALUES (${org}, ${u}, 'v', 'v-${n++}', '{}', 'V-1', now())`,
      "a saved view's slug, per owner": (org) =>
        `INSERT INTO saved_views (org_id, owner_id, name, slug, filter, updated_at) VALUES (${org}, ${u}, 'Minha', 'minha', '{}', now())`,
      "a shared view's slug": (org) =>
        `INSERT INTO saved_views (org_id, owner_id, name, slug, filter, updated_at) VALUES (${org}, NULL, 'Time', 'time', '{}', now())`,
    };
    const results: Record<string, string[]> = {};
    for (const [name, sql] of Object.entries(cases)) {
      results[name] = [
        await outcome(sql(1)),
        await outcome(sql(2)),
        await outcome(sql(2)),
      ];
    }
    expect(results).toEqual(
      Object.fromEntries(
        Object.keys(cases).map((name) => [name, ["stored", "stored", "23505"]]),
      ),
    );
  });

  test("the index a status's taken external id is answered from exists, per organization", async () => {
    // NOTE: two replacements of different workflows can both pass the pre-check, and the loser is
    // told apart from any other unique violation by this index's name (Codex r1 on #724).
    const [index] = await prisma.$queryRaw<Array<{ def: string }>>`
      SELECT indexdef AS def FROM pg_indexes WHERE indexname = ${STATUS_EXTERNAL_ID_INDEX}`;
    expect(index?.def).toContain("(org_id, external_id)");
  });

  // NOTE: fazer-ai/projects#725. With the contract step the column default that named organization
  // 1's workflow is gone, so one that names none is refused in organization 1 too (23502), not only
  // by another organization's composite key.
  test("a project or a status that names no workflow is refused in every organization", async () => {
    await openOrganization();
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    expect([
      await outcome(
        `INSERT INTO projects (org_id, title, owner_id, sort_order, updated_at) VALUES (1, 'um', ${ana.id}, 1024, now())`,
      ),
      await outcome(
        `INSERT INTO projects (org_id, title, owner_id, sort_order, updated_at) VALUES (2, 'dois', ${ana.id}, 1024, now())`,
      ),
      await outcome(
        `INSERT INTO task_statuses (org_id, name, category, updated_at) VALUES (1, 'Solta', 'TODO', now())`,
      ),
      await outcome(
        `INSERT INTO task_statuses (org_id, name, category, updated_at) VALUES (2, 'Solta', 'TODO', now())`,
      ),
    ]).toEqual(["23502", "23502", "23502", "23502"]);
    expect(
      await prisma.$queryRaw<Array<{ name: string }>>`
        SELECT proname AS name FROM pg_proc
        WHERE proname = 'default_task_workflow_id' AND pronamespace = current_schema()::regnamespace`,
    ).toEqual([]);
  });

  // NOTE: fazer-ai/projects#725. The index on `owner_id` alone went with the contract step, so the same
  // person's Pessoal is stored once in each organization.
  test("a personal project is one per person in each organization", async () => {
    const other = await openOrganization();
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const workflow1 = await defaultWorkflowId(1n, prisma);
    const insert = (org: bigint, workflowId: bigint) =>
      outcome(
        `INSERT INTO projects (org_id, kind, owner_id, title, is_private, sort_order, workflow_id, updated_at) VALUES (${org}, 'PERSONAL', ${ana.id}, 'Pessoal', true, 0, ${workflowId}, now())`,
      );
    const indexes = await prisma.$queryRaw<Array<{ name: string }>>`
      SELECT indexname AS name FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename = 'projects' AND indexdef LIKE '%PERSONAL%'
      ORDER BY indexname`;
    expect(indexes.map((row) => row.name)).toEqual([
      "projects_personal_org_owner_key",
    ]);
    expect([
      await insert(1n, workflow1),
      await insert(1n, workflow1),
      await insert(other.id, other.workflowId),
    ]).toEqual(["stored", "23505", "stored"]);
  });

  test("an idempotency key replays only in its own organization", async () => {
    await openOrganization();
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    let runs = 0;
    const call = (orgId: bigint) =>
      inOrganization(orgId, () =>
        withIdempotency({
          principalUserId: ana.id,
          orgId,
          key: "k1",
          requestHash: "h",
          run: async () => ({ status: 201, body: { run: ++runs } }),
        }),
      );
    const first = await call(1n);
    const other = await call(2n);
    const again = await call(2n);
    expect([first.outcome, other.outcome, again.outcome]).toEqual([
      "executed",
      "executed",
      "replayed",
    ]);
    expect(again.response?.body).toEqual({ run: 2 });
  });

  test("a key of another organization writes into that organization's default workflow and labels", async () => {
    const other = await openOrganization();
    await prisma.label.create({ data: { orgId: 1n, title: "bug" } });
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const asAna = withCookie(await sessionCookieFor(ana));
    const agent = await agentWithKey(asAna, "ana-robo");
    await prisma.apiKey.updateMany({
      where: { userId: BigInt(agent.id) },
      data: { orgId: 2n },
    });
    // NOTE: fazer-ai/projects#649: a key acts in its organization only while its owner is a member.
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: ana.id, role: "member" },
    });
    const project = await okJson<{ id: string; workflowId: string }>(
      await json("/api/v1/projects", "POST", { title: "Dois" }, agent.headers),
      201,
    );
    expect(project.workflowId).toBe(other.workflowId.toString());
    const statuses = await okJson<{ defaultWorkflowId: string }>(
      await json("/api/v1/statuses", "GET", undefined, agent.headers),
    );
    expect(statuses.defaultWorkflowId).toBe(other.workflowId.toString());
    // NOTE: a copy with no source copies the organization's own default, told apart by a name
    // organization 1's default does not have.
    await prisma.taskStatus.updateMany({
      where: { workflowId: other.workflowId, category: "DONE" },
      data: { name: "Feito" },
    });
    const copy = await okJson<{ id: string }>(
      await json("/api/v1/workflows", "POST", { name: "Cópia" }, agent.headers),
      201,
    );
    const copied = await prisma.taskStatus.findMany({
      where: { workflowId: BigInt(copy.id) },
      select: { name: true, orgId: true },
    });
    expect(copied.map((row) => row.name)).toContain("Feito");
    // NOTE: the owner's Pessoal in this organization, on its default workflow, made by the first
    // read of the tree.
    expect(
      (await json("/api/v1/projects/tree", "GET", undefined, agent.headers))
        .status,
    ).toBe(200);
    const personal = await prisma.project.findFirstOrThrow({
      where: { kind: "PERSONAL", ownerId: ana.id },
      select: { orgId: true, workflowId: true },
    });
    expect(personal).toEqual({ orgId: 2n, workflowId: other.workflowId });
    const label = await json(
      "/api/v1/labels",
      "POST",
      { title: "Bug" },
      agent.headers,
    );
    expect(label.status).toBe(201);
    const labels = await prisma.label.findMany({
      orderBy: { orgId: "asc" },
      select: { orgId: true, title: true },
    });
    expect(labels).toEqual([
      { orgId: 1n, title: "bug" },
      { orgId: 2n, title: "Bug" },
    ]);
  });
});
