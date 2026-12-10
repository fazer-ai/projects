import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withBearer,
} from "./helpers/principals";
import { resetTaskFixtures, snapshotSeedStatuses } from "./helpers/tasks";

// NOTE: A project's detail, audience, unarchive and delete, and a task's activity, over MCP: the
// same services as `projects.controller.ts` and `tasks.controller.ts`, so each read is the REST
// answer for the same key and each write leaves what REST reads back.

async function keyFor(handle: string, role: "USER" | "ADMIN" = "USER") {
  const person = await createHuman({
    email: `${handle}@example.com`,
    handle,
    name: handle,
    role,
  });
  const cookie = await sessionCookieFor(person);
  return (
    await createKeyByCookie(cookie, { name: "mcp", scopes: ["read", "write"] })
  ).token;
}

async function rest(token: string, path: string) {
  const res = await api(path, { headers: withBearer(token) });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

async function newProject(token: string, title: string, extra = {}) {
  return (
    await toolData<{ created: { id: string } }>(token, "project_create", {
      title,
      ...extra,
    })
  ).created.id;
}

describeIntegration("projects and task activity over MCP", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("project_get and project_audience answer what their REST twins answer, and a private project is not_found to a stranger", async () => {
    const ana = await keyFor("ana");
    const parent = await newProject(ana, "Clientes");
    const child = await newProject(ana, "Acme", {
      parentId: parent,
      access: "RESTRICTED",
    });

    for (const id of [parent, child]) {
      expect(
        await toolData(ana, "project_get", { projectId: `#${id}` }),
      ).toEqual((await rest(ana, `/api/v1/projects/${id}`)).body);
      expect(
        await toolData(ana, "project_audience", { projectId: id }),
      ).toEqual((await rest(ana, `/api/v1/projects/${id}/audience`)).body);
    }
    const detail = await toolData<{ path: { id: string }[] }>(
      ana,
      "project_get",
      { projectId: child },
    );
    expect(detail.path.map((p) => p.id)).toEqual([parent]);

    const bruno = await keyFor("bruno");
    for (const name of ["project_get", "project_audience"]) {
      expect(
        `${name}: ${(await toolError(bruno, name, { projectId: child })).code}`,
      ).toBe(`${name}: not_found`);
    }
    expect((await rest(bruno, `/api/v1/projects/${child}`)).status).toBe(404);
  });

  test("project_unarchive puts an archived project back in the tree", async () => {
    const ana = await keyFor("ana");
    const id = await newProject(ana, "Antigo");
    await toolData(ana, "project_archive", { projectId: id, confirm: true });
    const out = await toolData<{
      before: { archivedAt: string | null };
      after: { archivedAt: string | null };
    }>(ana, "project_unarchive", { projectId: id });
    expect(out.before.archivedAt).not.toBeNull();
    expect(out.after.archivedAt).toBeNull();
    const tree = (await rest(ana, "/api/v1/projects/tree")).body as unknown as {
      data: { id: string }[];
    };
    expect(tree.data.map((p) => p.id)).toContain(id);
  });

  test("project_delete trashes the tasks, needs confirm, refuses a stranger, and ifEmpty refuses a project with tasks", async () => {
    const ana = await keyFor("ana");
    const id = await newProject(ana, "Rascunho");
    const task = await toolData<{ created: { id: string } }>(
      ana,
      "task_create",
      { title: "Uma tarefa", projectId: id },
    );

    expect(
      (await toolError(ana, "project_delete", { projectId: id })).code,
    ).toBe("confirmation_required");
    const bruno = await keyFor("bruno");
    expect(
      (
        await toolError(bruno, "project_delete", {
          projectId: id,
          confirm: true,
        })
      ).code,
    ).toBe("forbidden");
    expect(
      (
        await toolError(ana, "project_delete", {
          projectId: id,
          ifEmpty: true,
          confirm: true,
        })
      ).code,
    ).toBe("unprocessable");
    expect((await rest(ana, `/api/v1/projects/${id}`)).status).toBe(200);

    const out = await toolData<{ before: { id: string }; after: null }>(
      ana,
      "project_delete",
      { projectId: id, confirm: true, idempotencyKey: "apaga-rascunho" },
    );
    expect(out.before.id).toBe(id);
    expect(out.after).toBeNull();
    expect((await rest(ana, `/api/v1/projects/${id}`)).status).toBe(404);
    const trash = await toolData<{ data: { id: string }[] }>(
      ana,
      "tasks_trash",
    );
    expect(trash.data.map((t) => t.id)).toContain(task.created.id);

    const replay = await toolData(ana, "project_delete", {
      projectId: id,
      confirm: true,
      idempotencyKey: "apaga-rascunho",
    });
    expect(replay).toEqual(out);
  });

  test("task_activity is GET /tasks/:id/activity, paged, and not_found for a task the key cannot see", async () => {
    const ana = await keyFor("ana");
    const { created } = await toolData<{ created: { id: string } }>(
      ana,
      "task_create",
      { title: "Revisar proposta" },
    );
    await toolData(ana, "task_update", {
      taskId: created.id,
      priority: 3,
    });
    await toolData(ana, "task_comment", {
      taskId: created.id,
      body: "Vou olhar hoje.",
    });

    for (const [query, args] of [
      ["", {}],
      ["?limit=1&offset=1", { limit: 1, offset: 1 }],
    ] as const) {
      expect(
        await toolData(ana, "task_activity", {
          taskId: created.id,
          ...args,
        }),
      ).toEqual(
        (await rest(ana, `/api/v1/tasks/${created.id}/activity${query}`)).body,
      );
    }
    const page = await toolData<{ total: number; data: { action: string }[] }>(
      ana,
      "task_activity",
      { taskId: `#${created.id}` },
    );
    expect(page.total).toBeGreaterThanOrEqual(3);
    expect(page.data[0]?.action).toMatch(/^comment\./);

    const bruno = await keyFor("bruno");
    expect(
      (await toolError(bruno, "task_activity", { taskId: created.id })).code,
    ).toBe("not_found");
  });
});
