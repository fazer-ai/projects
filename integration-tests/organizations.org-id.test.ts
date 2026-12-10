import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { recordActivity } from "@/api/features/core/activity/activity.service";
import {
  issueAccessToken,
  verifyAccessToken,
} from "@/api/features/mcp/oauth/tokens";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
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
  createTask,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#645, slice S2a of the organizations (docs/organizations.md, sections 2.4
// and 3.1). Every row a write creates carries the principal's organization, never the column default
// and never one named in the body. Organization 1 is the only one a principal can reach today, so the
// test opens a second organization and moves a key into it: a writer that leans on the default (1)
// instead of naming the principal's organization shows up as a new row of organization 1.

const OTHER = 2n;

async function orgTables(): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ table: string }>>`
    SELECT table_name AS "table" FROM information_schema.columns
    WHERE table_schema = current_schema() AND column_name = 'org_id'
      AND table_name NOT IN ('organization_members')
    ORDER BY table_name`;
  return rows.map((row) => row.table);
}

async function countsByOrg(tables: string[]) {
  const counts = new Map<
    string,
    { one: number; other: number; none: number }
  >();
  for (const table of tables) {
    const [row] = await prisma.$queryRawUnsafe<
      Array<{ one: number; other: number; none: number }>
    >(
      `SELECT count(*) FILTER (WHERE org_id = 1)::int AS one,
              count(*) FILTER (WHERE org_id = ${OTHER})::int AS other,
              count(*) FILTER (WHERE org_id IS NULL)::int AS none
       FROM "${table}"`,
    );
    counts.set(table, row ?? { one: 0, other: 0, none: 0 });
  }
  return counts;
}

describeIntegration("every write stamps the principal's organization", () => {
  // NOTE: jobs outlive the people reset, and a reminder's job key comes back with the same ids.
  const dropJobs = () =>
    prisma.$executeRaw`DELETE FROM jobs WHERE org_id = ${OTHER}`;
  beforeAll(() => snapshotSeedStatuses());
  beforeEach(async () => {
    await resetTaskFixtures();
    await dropJobs();
  });
  afterEach(async () => {
    await resetTaskFixtures();
    await dropJobs();
    // NOTE: the second organization's rows first: its key and everything it wrote reference it.
    await dropOtherOrganizations();
  });

  async function setup() {
    await openOrganization(OTHER);
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    const lucas = await createHuman({
      email: "lucas@example.com",
      handle: "lucas",
    });
    // NOTE: both are members of organization 2 too, since #646 a write there names members only.
    await prisma.organizationMember.createMany({
      data: [
        { orgId: OTHER, userId: ana.id, role: "owner" },
        { orgId: OTHER, userId: lucas.id, role: "member" },
      ],
    });
    const asAna = withCookie(await sessionCookieFor(ana));
    const agent = await agentWithKey(asAna, "ana-robo");
    // NOTE: the key now opens organization 2, the way a key minted there will.
    await prisma.apiKey.updateMany({
      where: { userId: BigInt(agent.id) },
      data: { orgId: OTHER },
    });
    return { ana, lucas, asAna, asAgent: agent.headers };
  }

  test("a key of another organization writes every row in that organization", async () => {
    const { lucas, asAgent } = await setup();
    const tables = await orgTables();
    const before = await countsByOrg(tables);

    const label = await okJson<{ id: string }>(
      await json(
        "/api/v1/labels",
        "POST",
        { title: "Urgente", color: "#aa0000" },
        { ...asAgent, "idempotency-key": "label-1" },
      ),
      201,
    );
    const project = await okJson<{ id: string }>(
      await json(
        "/api/v1/projects",
        "POST",
        { title: "Lançamento", memberIds: [lucas.id.toString()] },
        asAgent,
      ),
      201,
    );
    const first = await createTask(asAgent, {
      title: "Primeira",
      projectId: project.id,
      assigneeIds: [lucas.id.toString()],
      labelIds: [label.id],
      dueAt: "2030-01-10",
      description: "fala @lucas",
    });
    const second = await createTask(asAgent, {
      title: "Segunda",
      projectId: project.id,
    });
    await okJson(
      await json(
        `/api/v1/tasks/${second.id}`,
        "PATCH",
        {
          addLabelIds: [label.id],
          addAssigneeIds: [lucas.id.toString()],
        },
        asAgent,
      ),
    );
    const comment = await okJson<{ id: string }>(
      await json(
        `/api/v1/tasks/${first.id}/comments`,
        "POST",
        { body: "olha isso @lucas" },
        asAgent,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/comments/${comment.id}/reactions`,
        "POST",
        { emoji: "👍" },
        asAgent,
      ),
    );
    await okJson(
      await json(
        `/api/v1/tasks/${first.id}/links`,
        "POST",
        { toTaskId: second.id, kind: "BLOCKS" },
        asAgent,
      ),
      201,
    );
    await okJson(
      await json(`/api/v1/tasks/${second.id}/subscription`, "PUT", {}, asAgent),
    );
    await okJson(
      await json(
        `/api/v1/tasks/${first.id}/reminders`,
        "POST",
        { relativeTo: "DUE", relativeSeconds: -3600 },
        asAgent,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${second.id}/review`,
        "POST",
        { approverId: lucas.id.toString() },
        asAgent,
      ),
      201,
    );
    await okJson(
      await json(
        `/api/v1/tasks/${first.id}/recurrence`,
        "PUT",
        { spec: "monthly" },
        asAgent,
      ),
    );
    await okJson(
      await json(`/api/v1/tasks/${first.id}/complete`, "POST", {}, asAgent),
    );
    await okJson(
      await json(
        "/api/v1/saved-views",
        "POST",
        { name: "Abertas", filter: { field: "done", op: "eq", value: false } },
        asAgent,
      ),
      201,
    );
    await okJson(
      await json("/api/v1/workflows", "POST", { name: "Vendas" }, asAgent),
      201,
    );
    await dispatchPending(new Date());

    const after = await countsByOrg(tables);
    const grewInOne = tables.filter(
      (table) => (after.get(table)?.one ?? 0) > (before.get(table)?.one ?? 0),
    );
    expect(grewInOne).toEqual([]);
    const grewInOther = tables.filter(
      (table) =>
        (after.get(table)?.other ?? 0) > (before.get(table)?.other ?? 0),
    );
    expect(grewInOther.sort()).toEqual(
      [
        "activities",
        "comment_reactions",
        "comments",
        "entity_links",
        "entity_subscriptions",
        "idempotency_keys",
        "jobs",
        "labels",
        "notifications",
        "project_access_paths",
        "project_members",
        "projects",
        "reminders",
        "saved_views",
        "task_assignees",
        "task_completions",
        "task_labels",
        "task_recurrences",
        "task_statuses",
        "task_waits",
        "task_workflows",
        "tasks",
      ].sort(),
    );
    // NOTE: no activity of these writes is an identity's, so none is stored without an organization.
    expect(after.get("activities")?.none).toBe(before.get("activities")?.none);
  });

  test("an orgId in the body changes nothing", async () => {
    const { asAgent, asAna } = await setup();
    const res = await json(
      "/api/v1/labels",
      "POST",
      { title: "Do corpo", orgId: "1" },
      asAgent,
    );
    const created = await okJson<{ id: string }>(res, 201);
    const row = await prisma.label.findUniqueOrThrow({
      where: { id: BigInt(created.id) },
      select: { orgId: true },
    });
    expect(row.orgId).toBe(OTHER);
    // NOTE: and a session, which is organization 1's, is not moved by a body naming another.
    const fromSession = await okJson<{ id: string }>(
      await json(
        "/api/v1/labels",
        "POST",
        { title: "Da sessão", orgId: OTHER.toString() },
        asAna,
      ),
      201,
    );
    expect(
      (
        await prisma.label.findUniqueOrThrow({
          where: { id: BigInt(fromSession.id) },
          select: { orgId: true },
        })
      ).orgId,
    ).toBe(1n);
  });
});

describeIntegration("an identity activity is no organization's", () => {
  test("the app writes null over the column's default", async () => {
    const ana = await createHuman({ email: "ana@example.com", handle: "ana" });
    await prisma.$transaction((tx) =>
      recordActivity(tx, {
        entityType: "USER",
        entityId: ana.id,
        actorId: ana.id,
        actorVia: "WEB",
        action: "user.updated",
      }),
    );
    const row = await prisma.activity.findFirstOrThrow({
      where: { action: "user.updated", entityId: ana.id },
      select: { orgId: true },
    });
    expect(row.orgId).toBeNull();
  });
});

describe("an OAuth token acts in its grant's organization", () => {
  describeIntegration("access token", () => {
    afterEach(async () => {
      // NOTE: the second organization's rows first: its key and everything it wrote reference it.
      await dropOtherOrganizations();
    });

    test("the principal of a token carries the organization it was issued in", async () => {
      await openOrganization(OTHER);
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const agent = await prisma.user.findFirstOrThrow({
        where: { ownerId: ana.id, isDefaultAgent: true },
      });
      // NOTE: fazer-ai/projects#649: a grant acts in its organization only while the agent's owner
      // is a member.
      await prisma.organizationMember.create({
        data: { orgId: OTHER, userId: ana.id, role: "member" },
      });
      const client = await prisma.mcpOAuthClient.create({
        data: {
          clientId: `cliente-${crypto.randomUUID()}`,
          name: "Cliente",
          redirectUris: ["http://localhost/callback"],
        },
      });
      const { token } = await prisma.$transaction((tx) =>
        issueAccessToken(tx, {
          clientId: client.clientId,
          agentId: agent.id,
          orgId: OTHER,
          scopes: ["read"],
          resource: "MCP",
          notAfter: new Date(Date.now() + 3_600_000),
        }),
      );
      const principal = await verifyAccessToken(token, "MCP");
      await prisma.mcpOAuthClient.delete({ where: { id: client.id } });
      expect(principal?.orgId).toBe(OTHER);
    });
  });
});
