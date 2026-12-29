import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { serializeRows } from "@/api/features/attachments/attachments.model";
import { setPublisher } from "@/api/features/realtime/realtime.service";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { ageChanges } from "./helpers/changes";
import { callTool, toolData } from "./helpers/mcp";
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
  agentWithKey,
  okJson,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#647, slice S4b (docs/organizations.md, section 4.2): in an organization
// whose internal ids and numbers differ, every id a client sends names a task or a project by its
// number, and every id it gets back is one. Organization B's ids start far past its numbers, so a
// route that read the number as an id, or answered an id, names nothing of B's or a foreign row.

const { purgeExpiredTasks } = await import(
  "@/api/features/tasks/tasks/tasks.service"
);

const B = 2n;
const B_IDS_FROM = 5_000_000;
const DAY = 24 * 60 * 60_000;

describeIntegration(
  "an organization's tasks and projects by number on the wire",
  () => {
    beforeAll(() => snapshotSeedStatuses());
    beforeEach(async () => {
      await resetTaskFixtures();
      await dropOtherOrganizations();
    });
    afterEach(async () => {
      await resetTaskFixtures();
      await dropOtherOrganizations();
    });

    async function world() {
      await openOrganization(B, "org-b");
      const beto = await createHuman({
        email: "beto@example.com",
        handle: "beto",
      });
      await prisma.organizationMember.deleteMany({
        where: { userId: beto.id },
      });
      await prisma.organizationMember.create({
        data: { orgId: B, userId: beto.id, role: "owner" },
      });
      const b = await agentWithKey(
        withCookie(await sessionCookieFor(beto), {
          "X-Organization": "org-b",
          "X-Organization-Id": "org-b:",
        }),
        "beto-robo",
      );
      await prisma.apiKey.updateMany({
        where: { userId: BigInt(b.id) },
        data: { orgId: B },
      });
      await prisma.$queryRaw`SELECT setval('tasks_id_seq', ${B_IDS_FROM})`;
      await prisma.$queryRaw`SELECT setval('projects_id_seq', ${B_IDS_FROM})`;
      const token = b.headers.Authorization?.replace("Bearer ", "") as string;
      return { asB: b.headers, token };
    }

    const created = async (
      path: string,
      body: unknown,
      headers: Record<string, string>,
    ) =>
      (
        await okJson<{ id: string }>(
          await json(path, "POST", body, headers),
          201,
        )
      ).id;

    const internalOf = async (kind: "task" | "project", number: string) =>
      kind === "task"
        ? (
            await prisma.task.findFirstOrThrow({
              where: { orgId: B, number: BigInt(number) },
              select: { id: true },
            })
          ).id
        : (
            await prisma.project.findFirstOrThrow({
              where: { orgId: B, number: BigInt(number) },
              select: { id: true },
            })
          ).id;

    test("Today of several people names each task and its project by number", async () => {
      const { asB } = await world();
      const project = await created("/api/v1/projects", { title: "Raiz" }, asB);
      const beto = await prisma.user.findFirstOrThrow({
        where: { handle: "beto" },
      });
      const task = await created(
        "/api/v1/tasks",
        {
          projectId: project,
          title: "atrasada",
          dueAt: "2020-01-02",
          assigneeIds: [beto.id.toString()],
        },
        asB,
      );
      const answer = await okJson<{
        data: { overdue: { id: string; project: { id: string } }[] }[];
      }>(
        await json(
          "/api/v1/people/tasks/today",
          "POST",
          { handles: ["beto"] },
          asB,
        ),
      );
      expect(answer.data[0]?.overdue).toMatchObject([
        { id: task, project: { id: project } },
      ]);
      expect(await internalOf("task", task)).not.toBe(BigInt(task));
    });

    test("the project tree is written and read by number: parent, move, order and merge", async () => {
      const { asB } = await world();
      const root = await created("/api/v1/projects", { title: "Raiz" }, asB);
      expect(BigInt(root)).toBeLessThan(BigInt(B_IDS_FROM));
      expect(await internalOf("project", root)).toBeGreaterThan(
        BigInt(B_IDS_FROM),
      );
      const first = await created(
        "/api/v1/projects",
        { title: "Primeiro", parentId: root },
        asB,
      );
      const second = await created(
        "/api/v1/projects",
        { title: "Segundo", parentId: root },
        asB,
      );
      const detail = await okJson<{
        parentId: string;
        path: Array<{ id: string }>;
      }>(await api(`/api/v1/projects/${first}`, { headers: asB }));
      expect(detail.parentId).toBe(root);
      expect(detail.path.map((entry) => entry.id)).toEqual([root]);
      const rootDetail = await okJson<{ children: Array<{ id: string }> }>(
        await api(`/api/v1/projects/${root}`, { headers: asB }),
      );
      expect(rootDetail.children.map((child) => child.id).sort()).toEqual(
        [first, second].sort(),
      );
      // NOTE: `beforeId` names a sibling by number: the second goes before the first.
      const moved = await okJson<{ id: string; parentId: string }>(
        await json(
          `/api/v1/projects/${second}/move`,
          "POST",
          { parentId: root, beforeId: first },
          asB,
        ),
      );
      expect(moved).toMatchObject({ id: second, parentId: root });
      const tree = await okJson<{
        data: Array<{ id: string; sortOrder: number }>;
      }>(await api("/api/v1/projects/tree", { headers: asB }));
      const order = (id: string) =>
        tree.data.find((node) => node.id === id)?.sortOrder ?? 0;
      expect(order(second)).toBeLessThan(order(first));
      expect(
        (
          await json(
            `/api/v1/projects/${second}/merge`,
            "POST",
            { intoId: first },
            asB,
          )
        ).status,
      ).toBe(200);
      const source = await prisma.project.findUniqueOrThrow({
        where: { id: await internalOf("project", second) },
        select: { mergedIntoId: true },
      });
      expect(source.mergedIntoId).toBe(await internalOf("project", first));
      // NOTE: a number B does not have is the 404 of an id nobody has.
      expect(
        (await api("/api/v1/projects/987654", { headers: asB })).status,
      ).toBe(404);
    });

    test("tasks are written, ordered, linked, filtered and referenced by number", async () => {
      const { asB } = await world();
      const project = await created("/api/v1/projects", { title: "P" }, asB);
      const one = await created(
        "/api/v1/tasks",
        { title: "Um", projectId: project },
        asB,
      );
      const two = await created(
        "/api/v1/tasks",
        { title: "Dois", projectId: project },
        asB,
      );
      const task = await okJson<{ id: string; projectId: string }>(
        await api(`/api/v1/tasks/${one}`, { headers: asB }),
      );
      expect(task).toMatchObject({ id: one, projectId: project });
      expect(await internalOf("task", one)).toBeGreaterThan(BigInt(B_IDS_FROM));
      const reordered = await okJson<{ data: Array<{ id: string }> }>(
        await json("/api/v1/tasks/reorder", "POST", { ids: [two, one] }, asB),
      );
      expect(reordered.data.map((row) => row.id)).toEqual([two, one]);
      const [rowTwo, rowOne] = await Promise.all([
        prisma.task.findUniqueOrThrow({
          where: { id: await internalOf("task", two) },
          select: { sortOrder: true },
        }),
        prisma.task.findUniqueOrThrow({
          where: { id: await internalOf("task", one) },
          select: { sortOrder: true },
        }),
      ]);
      expect(rowTwo.sortOrder).toBeLessThan(rowOne.sortOrder);
      const link = await okJson<{ task: { id: string; projectId: string } }>(
        await json(
          `/api/v1/tasks/${one}/links`,
          "POST",
          { toTaskId: two, kind: "RELATED" },
          asB,
        ),
        201,
      );
      expect(link.task).toMatchObject({ id: two, projectId: project });
      const found = await okJson<{ data: Array<{ id: string }> }>(
        await json(
          "/api/v1/tasks/search",
          "POST",
          {
            filter: { field: "project", op: "in", value: [project] },
          },
          asB,
        ),
      );
      expect(found.data.map((row) => row.id).sort()).toEqual([one, two].sort());
      const references = await okJson<{
        data: {
          tasks: Array<{ id: string; title: string; projectId: string }>;
          projects: Array<{ id: string; title: string }>;
        };
      }>(
        await api(`/api/v1/references?tasks=${one}&projects=${project}`, {
          headers: asB,
        }),
      );
      expect(references.data.tasks).toEqual([
        expect.objectContaining({ id: one, title: "Um", projectId: project }),
      ]);
      expect(references.data.projects).toEqual([
        expect.objectContaining({ id: project, title: "P" }),
      ]);
      expect(
        (await api(`/api/v1/statuses?projectId=${project}`, { headers: asB }))
          .status,
      ).toBe(200);
      expect((await api("/api/v1/tasks/987654", { headers: asB })).status).toBe(
        404,
      );
    });

    test("a purged task reads in the feed by the number it had", async () => {
      const { asB } = await world();
      const project = await created("/api/v1/projects", { title: "P" }, asB);
      const task = await created(
        "/api/v1/tasks",
        { title: "Some", projectId: project },
        asB,
      );
      expect(
        (await json(`/api/v1/tasks/${task}`, "DELETE", {}, asB)).status,
      ).toBe(200);
      expect(
        (await json(`/api/v1/tasks/${task}/purge`, "POST", {}, asB)).status,
      ).toBe(200);
      await ageChanges();
      const changes = await okJson<{
        data: Array<{
          action: string;
          entityType: string;
          entityId: string;
          meta: { projectId?: string | null } | null;
        }>;
      }>(await api("/api/v1/changes?since=0&limit=500", { headers: asB }));
      const purged = changes.data.find((row) => row.action === "task.purged");
      expect(purged?.entityId).toBe(task);
      expect(purged?.meta?.projectId).toBe(project);
      const createdRow = changes.data.find(
        (row) => row.action === "project.created" && row.entityId === project,
      );
      expect(createdRow).toBeDefined();
    });

    test("an MCP tool takes a number, with or without #, and answers with numbers", async () => {
      const { asB, token } = await world();
      const project = await created("/api/v1/projects", { title: "P" }, asB);
      const other = await created("/api/v1/projects", { title: "Q" }, asB);
      const task = await created(
        "/api/v1/tasks",
        { title: "Pelo MCP", projectId: project },
        asB,
      );
      const got = await toolData<{ id: string; projectId: string }>(
        token,
        "task_get",
        { taskId: `#${task}` },
      );
      expect(got).toMatchObject({ id: task, projectId: project });
      const moved = await toolData<{
        task: { id: string; project: { id: string } };
      }>(token, "task_move", { taskId: Number(task), projectId: other });
      expect(moved.task).toMatchObject({ id: task, project: { id: other } });
      const detail = await toolData<{ id: string }>(token, "project_get", {
        projectId: other,
      });
      expect(detail.id).toBe(other);
      const missing = await callTool(token, "task_get", { taskId: "987654" });
      expect(missing.isError).toBe(true);
    });

    test("a search for #n finds the task numbered n in the organization", async () => {
      const { asB } = await world();
      const project = await created("/api/v1/projects", { title: "P" }, asB);
      const task = await created(
        "/api/v1/tasks",
        { title: "Procurada", projectId: project },
        asB,
      );
      for (const text of [`#${task}`, task]) {
        const found = await okJson<{ data: Array<{ id: string }> }>(
          await json(
            "/api/v1/tasks/search",
            "POST",
            { filter: { field: "text", op: "contains", value: text } },
            asB,
          ),
        );
        expect(found.data.map((row) => row.id)).toEqual([task]);
      }
    });

    // NOTE: S4c. A pasted address names the task only in the organization its slug names; an
    // address with no slug is an old link, which names organization 1's task, never B's.
    test("a search for a pasted address finds the task only under the organization's slug", async () => {
      const { asB } = await world();
      const project = await created("/api/v1/projects", { title: "P" }, asB);
      const task = await created(
        "/api/v1/tasks",
        { title: "Procurada", projectId: project },
        asB,
      );
      const search = async (text: string) =>
        (
          await okJson<{ data: Array<{ id: string }> }>(
            await json(
              "/api/v1/tasks/search",
              "POST",
              { filter: { field: "text", op: "contains", value: text } },
              asB,
            ),
          )
        ).data.map((row) => row.id);
      expect(await search(`http://localhost:3000/org-b/t/${task}`)).toEqual([
        task,
      ]);
      expect(await search(`/ORG-B/t/${task}#c-1`)).toEqual([task]);
      expect(await search(`http://localhost:3000/org/t/${task}`)).toEqual([]);
      expect(await search(`http://localhost:3000/t/${task}`)).toEqual([]);
    });

    test("in organization 1 an old address and one with its slug both find the task, and /auth/me names the slug", async () => {
      await openOrganization(B, "org-b");
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const asAna = withCookie(await sessionCookieFor(ana));
      const me = await okJson<{ organization: { id: string; slug: string } }>(
        await api("/api/auth/me", { headers: asAna }),
      );
      expect(me.organization).toMatchObject({ id: "1", slug: "org" });
      const project = await created("/api/v1/projects", { title: "P" }, asAna);
      const task = await created(
        "/api/v1/tasks",
        { title: "Procurada", projectId: project },
        asAna,
      );
      const search = async (text: string) =>
        (
          await okJson<{ data: Array<{ id: string }> }>(
            await json(
              "/api/v1/tasks/search",
              "POST",
              { filter: { field: "text", op: "contains", value: text } },
              asAna,
            ),
          )
        ).data.map((row) => row.id);
      expect(await search(`http://localhost:3000/t/${task}`)).toEqual([task]);
      expect(await search(`http://localhost:3000/org/t/${task}`)).toEqual([
        task,
      ]);
      expect(await search(`http://localhost:3000/org-b/t/${task}`)).toEqual([]);
    });

    test("the trash's own purge announces the task by its number", async () => {
      const { asB } = await world();
      const project = await created("/api/v1/projects", { title: "P" }, asB);
      const task = await created(
        "/api/v1/tasks",
        { title: "Vencida", projectId: project },
        asB,
      );
      expect(
        (await json(`/api/v1/tasks/${task}`, "DELETE", {}, asB)).status,
      ).toBe(200);
      const now = new Date();
      await prisma.task.update({
        where: { id: await internalOf("task", task) },
        data: { deletedAt: new Date(now.getTime() - 31 * DAY) },
      });
      const events: Array<{ type: string; taskId?: string; action?: string }> =
        [];
      setPublisher((_topic, data) => {
        events.push(JSON.parse(data));
      });
      try {
        expect(await purgeExpiredTasks(now)).toBe(1);
      } finally {
        setPublisher(() => undefined);
      }
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tasks.changed",
          taskId: task,
          action: "purged",
        }),
      );
    });
    // NOTE: an attachment keeps no foreign key to its task, so its answer reads the number beside
    // the row; the routes need a bucket, so the serializer is called on its own here.
    test("an attachment names its task by number", async () => {
      const { asB } = await world();
      const project = await created("/api/v1/projects", { title: "P" }, asB);
      const task = await created(
        "/api/v1/tasks",
        { title: "Com arquivo", projectId: project },
        asB,
      );
      const now = new Date();
      const [view] = await serializeRows(
        [
          {
            id: 1n,
            taskId: await internalOf("task", task),
            commentId: null,
            storageKey: "attachments/x",
            fileName: "a.txt",
            contentType: "text/plain",
            size: 1,
            sha256: null,
            status: "READY",
            deletedAt: null,
            createdAt: now,
            completedAt: now,
            uploadedById: null,
            uploadedBy: null,
          },
        ],
        prisma,
      );
      expect(view?.taskId).toBe(task);
    });
    // NOTE: Codex r2 on #741. A purge the release before S4a recorded carries no number (the row is
    // gone when the trigger looks); only organization 1 can have one, whose number is the id, so its
    // retry with the same key still finds the task and replays the first answer.
    test("a purge retried with its key replays even when its activity has no number", async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
      });
      const a = await agentWithKey(
        withCookie(await sessionCookieFor(ana)),
        "ana-robo",
      );
      const task = await created(
        "/api/v1/tasks",
        { title: "Antiga" },
        a.headers,
      );
      expect(
        (await json(`/api/v1/tasks/${task}`, "DELETE", {}, a.headers)).status,
      ).toBe(200);
      const purge = () =>
        json(
          `/api/v1/tasks/${task}/purge`,
          "POST",
          {},
          {
            ...a.headers,
            "Idempotency-Key": "purga-antiga",
          },
        );
      expect((await purge()).status).toBe(200);
      await prisma.activity.updateMany({
        where: { action: "task.purged", entityId: BigInt(task) },
        data: { entityNumber: null },
      });
      expect((await purge()).status).toBe(200);
    });
  },
);
