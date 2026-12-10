import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { holdTransaction, waitForLockWaiters } from "./helpers/collaboration";
import { toolData } from "./helpers/mcp";
import {
  api,
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  agentWithKey,
  createProject,
  createTask,
  deleteTask,
  type Headers,
  okJson,
  readTask,
  resetTaskFixtures,
  type Status,
  snapshotSeedStatuses,
  statusNamed,
  TASKS,
  taskActivities,
} from "./helpers/tasks";

// NOTE: The workflows API (docs/data-model.md): create or duplicate, rename, replace the statuses,
// delete, and put a project on a workflow, with who may do each.

interface Workflow {
  id: string;
  name: string;
  isDefault: boolean;
  statuses: Status[];
  projectCount: number;
  projects: Array<{ id: string; title: string }>;
  canEdit: boolean;
}

interface Remap {
  projectId: string;
  workflowId: string;
  remap: Array<{
    from: { id: string; name: string };
    to: { id: string; name: string };
    tasks: number;
  }>;
  applied: boolean;
}

const WORKFLOWS = "/api/v1/workflows";

async function person(handle: string, role: "USER" | "ADMIN" = "USER") {
  const user = await createHuman({
    email: `${handle}@example.com`,
    handle,
    role,
  });
  return withCookie(await sessionCookieFor(user));
}

async function createWorkflow(
  headers: Headers,
  body: Record<string, unknown>,
): Promise<Workflow> {
  return okJson<Workflow>(await json(WORKFLOWS, "POST", body, headers), 201);
}

const putOnWorkflow = (
  headers: Headers,
  projectId: string,
  workflowId: string,
  dryRun = false,
) =>
  json(
    `/api/v1/projects/${projectId}/workflow`,
    "PUT",
    { workflowId, dryRun },
    headers,
  );

function salesStatuses(workflow: Workflow) {
  return workflow.statuses.map((status) => ({
    id: status.id,
    name: status.name === "Em progresso" ? "Negociação" : status.name,
    category: status.category,
    isDefault: status.isDefault,
  }));
}

describeIntegration("the workflows API", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a new workflow starts as a copy of the default one's statuses, or of the workflow named", async () => {
    const asGabriel = await person("gabriel");
    const list = await okJson<{ data: Workflow[] }>(
      await api(WORKFLOWS, { headers: asGabriel }),
    );
    expect(list.data).toHaveLength(1);
    const standard = list.data[0] as Workflow;
    expect(standard).toMatchObject({ isDefault: true, canEdit: false });
    const copy = await createWorkflow(asGabriel, { name: " Vendas " });
    expect(copy.name).toBe("Vendas");
    expect(copy.statuses.map((s) => s.name)).toEqual(
      standard.statuses.map((s) => s.name),
    );
    expect(copy.statuses.every((s) => s.workflowId === copy.id)).toBe(true);
    expect(copy).toMatchObject({ projectCount: 0, canEdit: true });
    await okJson(
      await json(
        `${WORKFLOWS}/${copy.id}/statuses`,
        "PUT",
        salesStatuses(copy),
        asGabriel,
      ),
    );
    const second = await createWorkflow(asGabriel, {
      name: "Vendas 2",
      copyFromId: copy.id,
    });
    expect(second.statuses.map((s) => s.name)).toContain("Negociação");
  });

  test("putting a project on a workflow previews the remap with dryRun and then moves every task, the trash included", async () => {
    const asGabriel = await person("gabriel");
    const project = await createProject(asGabriel, { title: "Comercial" });
    const doing = await statusNamed(asGabriel, "Em progresso");
    const cancelled = await statusNamed(asGabriel, "Cancelado");
    const working = await createTask(asGabriel, {
      title: "Em andamento",
      projectId: project.id,
      statusId: doing.id,
    });
    const binned = await createTask(asGabriel, {
      title: "Na lixeira",
      projectId: project.id,
      statusId: doing.id,
    });
    expect((await deleteTask(asGabriel, binned.id)).status).toBe(200);
    const dropped = await createTask(asGabriel, {
      title: "Cancelada",
      projectId: project.id,
      statusId: cancelled.id,
    });
    const sales = await createWorkflow(asGabriel, { name: "Vendas" });
    const updated = await okJson<Workflow>(
      await json(
        `${WORKFLOWS}/${sales.id}/statuses`,
        "PUT",
        salesStatuses(sales).filter((s) => s.name !== "Cancelado"),
        asGabriel,
      ),
    );
    const negotiation = updated.statuses.find(
      (s) => s.name === "Negociação",
    ) as Status;
    const toDo = updated.statuses.find((s) => s.isDefault) as Status;

    const preview = await okJson<Remap>(
      await putOnWorkflow(asGabriel, project.id, sales.id, true),
    );
    expect(preview.applied).toBe(false);
    expect(
      preview.remap.map((entry) => [
        entry.from.name,
        entry.to.name,
        entry.tasks,
      ]),
    ).toEqual([
      [doing.name, "Negociação", 2],
      [cancelled.name, toDo.name, 1],
    ]);
    expect((await readTask(asGabriel, working.id)).statusId).toBe(doing.id);

    const applied = await okJson<Remap>(
      await putOnWorkflow(asGabriel, project.id, sales.id),
    );
    expect(applied.applied).toBe(true);
    expect((await readTask(asGabriel, working.id)).statusId).toBe(
      negotiation.id,
    );
    const reopened = await readTask(asGabriel, dropped.id);
    expect(reopened.statusId).toBe(toDo.id);
    expect(reopened.doneAt).toBeNull();
    const restored = await okJson<{ statusId: string }>(
      await json(`${TASKS}/${binned.id}/restore`, "POST", {}, asGabriel),
    );
    expect(restored.statusId).toBe(negotiation.id);
    const [activity] = await taskActivities(working.id, "task.updated");
    expect(activity?.after).toEqual({ statusId: negotiation.id });
    const projectActivity = await prisma.activity.findFirst({
      where: {
        entityType: "PROJECT",
        entityId: BigInt(project.id),
        action: "project.updated",
      },
      orderBy: { id: "desc" },
    });
    expect(projectActivity?.after).toEqual({ workflowId: sales.id });
  });

  test("only the project's owner or an admin puts it on a workflow, and a project the caller cannot see is a 404", async () => {
    const asGabriel = await person("gabriel");
    const asAna = await person("ana");
    const asAdmin = await person("admin", "ADMIN");
    const shared = await createProject(asGabriel, { title: "Público" });
    const hidden = await createProject(asGabriel, {
      title: "Privado",
      isPrivate: true,
    });
    const sales = await createWorkflow(asAna, { name: "Vendas" });
    expect((await putOnWorkflow(asAna, shared.id, sales.id)).status).toBe(403);
    expect((await putOnWorkflow(asAna, hidden.id, sales.id)).status).toBe(404);
    expect((await putOnWorkflow(asAdmin, shared.id, sales.id)).status).toBe(
      200,
    );
  });

  test("a workflow is changed by an admin or by the owner of every project using it, never by the owner of only some", async () => {
    const asGabriel = await person("gabriel");
    const asAna = await person("ana");
    const asAdmin = await person("admin", "ADMIN");
    const sales = await createWorkflow(asGabriel, { name: "Vendas" });
    const mine = await createProject(asGabriel, { title: "Meu" });
    await okJson(await putOnWorkflow(asGabriel, mine.id, sales.id));
    const rename = (headers: Headers, name: string) =>
      json(`${WORKFLOWS}/${sales.id}`, "PATCH", { name }, headers);
    expect((await rename(asGabriel, "Vendas B2B")).status).toBe(200);
    expect((await rename(asAna, "Da Ana")).status).toBe(403);
    const hers = await createProject(asAna, { title: "Da Ana" });
    await okJson(await putOnWorkflow(asAna, hers.id, sales.id));
    const seen = await okJson<Workflow>(
      await api(`${WORKFLOWS}/${sales.id}`, { headers: asGabriel }),
    );
    expect(seen).toMatchObject({ projectCount: 2, canEdit: false });
    expect((await rename(asGabriel, "Só meu")).status).toBe(403);
    expect(
      (
        await json(
          `${WORKFLOWS}/${sales.id}/statuses`,
          "PUT",
          salesStatuses(seen),
          asGabriel,
        )
      ).status,
    ).toBe(403);
    expect((await rename(asAdmin, "Comercial")).status).toBe(200);
    const standard = (
      await okJson<{ data: Workflow[] }>(
        await api(WORKFLOWS, { headers: asGabriel }),
      )
    ).data.find((w) => w.isDefault) as Workflow;
    expect(
      (
        await json(
          `${WORKFLOWS}/${standard.id}`,
          "PATCH",
          { name: "X" },
          asGabriel,
        )
      ).status,
    ).toBe(403);
  });

  test("an agent creates a workflow, previews and applies a project's change and replaces its statuses over MCP, as its owner", async () => {
    const asGabriel = await person("gabriel");
    const agent = await agentWithKey(asGabriel, "robo");
    const token = (agent.headers.Authorization ?? "").replace("Bearer ", "");
    const project = await createProject(asGabriel, { title: "Comercial" });
    const doing = await statusNamed(asGabriel, "Em progresso");
    const task = await createTask(asGabriel, {
      title: "Proposta",
      projectId: project.id,
      statusId: doing.id,
    });
    const { created } = await toolData<{ created: Workflow }>(
      token,
      "workflow_create",
      { name: "Vendas" },
    );
    const { after } = await toolData<{ after: Workflow }>(
      token,
      "workflow_update",
      { workflowId: created.id, statuses: salesStatuses(created) },
    );
    expect(after.statuses.map((s) => s.name)).toContain("Negociação");
    const preview = await toolData<Remap>(token, "project_set_workflow", {
      projectId: project.id,
      workflowId: created.id,
      dryRun: true,
    });
    expect(preview.remap).toEqual([
      expect.objectContaining({
        from: expect.objectContaining({ id: doing.id }),
        to: expect.objectContaining({ name: "Negociação" }),
        tasks: 1,
      }),
    ]);
    await toolData(token, "project_set_workflow", {
      projectId: project.id,
      workflowId: created.id,
    });
    expect((await readTask(asGabriel, task.id)).status.name).toBe("Negociação");
    const listed = await toolData<{ data: Workflow[] }>(
      token,
      "workflows_list",
    );
    expect(listed.data.find((w) => w.id === created.id)).toMatchObject({
      projectCount: 1,
      canEdit: true,
    });
  });

  test("a workflow in use and the default one are not deleted; one nobody uses is", async () => {
    const asGabriel = await person("gabriel");
    const asAdmin = await person("admin", "ADMIN");
    const sales = await createWorkflow(asGabriel, { name: "Vendas" });
    const project = await createProject(asGabriel, { title: "Comercial" });
    await okJson(await putOnWorkflow(asGabriel, project.id, sales.id));
    const remove = (headers: Headers, id: string) =>
      api(`${WORKFLOWS}/${id}`, { method: "DELETE", headers });
    expect((await remove(asGabriel, sales.id)).status).toBe(422);
    const standard = (
      await okJson<{ data: Workflow[] }>(
        await api(WORKFLOWS, { headers: asAdmin }),
      )
    ).data.find((w) => w.isDefault) as Workflow;
    expect((await remove(asAdmin, standard.id)).status).toBe(422);
    await okJson(await putOnWorkflow(asGabriel, project.id, standard.id));
    expect((await remove(asGabriel, sales.id)).status).toBe(200);
    expect(
      await prisma.taskWorkflow.count({ where: { id: BigInt(sales.id) } }),
    ).toBe(0);
  });

  // NOTE: Codex r1 on #580. The ledger keys on the person, so the same admin's narrower key can
  // replay a wider key's write: the workflow it answers is the reader's (no private project in
  // `projects`), and a project's change is authorized again, a 404 for a project it cannot see.
  test("a replay under a narrower key answers the workflow as that key sees it, and a project it cannot see is a 404", async () => {
    const asGabriel = await person("gabriel");
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const cookie = withCookie(await sessionCookieFor(admin)).Cookie as string;
    const wide = await createKeyByCookie(cookie, {
      name: "largo",
      scopes: ["read", "write", "admin"],
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });
    const narrow = await createKeyByCookie(cookie, {
      name: "estreito",
      scopes: ["read", "write"],
    });
    const keyed = (token: string, key: string) => ({
      Authorization: `Bearer ${token}`,
      "Idempotency-Key": key,
    });
    const sales = await createWorkflow(asGabriel, { name: "Vendas" });
    const secret = await createProject(asGabriel, {
      title: "Privado",
      access: "PRIVATE",
    });
    await okJson(await putOnWorkflow(asGabriel, secret.id, sales.id));
    const rename = (token: string) =>
      json(
        `${WORKFLOWS}/${sales.id}`,
        "PATCH",
        { name: "Vendas B2B" },
        keyed(token, "rename-580"),
      );
    const seen = await okJson<Workflow>(await rename(wide.token));
    expect(seen.projects.map((p) => p.id)).toEqual([secret.id]);
    const replayed = await okJson<Workflow>(await rename(narrow.token));
    expect(replayed).toMatchObject({ name: "Vendas B2B", projects: [] });
    const preview = (token: string) =>
      json(
        `/api/v1/projects/${secret.id}/workflow`,
        "PUT",
        { workflowId: sales.id, dryRun: true },
        keyed(token, "preview-580"),
      );
    expect((await preview(wide.token)).status).toBe(200);
    expect((await preview(narrow.token)).status).toBe(404);
    const update = (token: string) =>
      toolData<{ before: Workflow; after: Workflow }>(
        token,
        "workflow_update",
        {
          workflowId: sales.id,
          name: "Vendas B2C",
          idempotencyKey: "update-580",
        },
      );
    expect((await update(wide.token)).before.projects).toHaveLength(1);
    const again = await update(narrow.token);
    expect(again.before.projects).toEqual([]);
    expect(again.after.projects).toEqual([]);
  });

  // NOTE: Codex r4 on #580: a task captured without a project share-locks the Inbox before reading
  // its workflow, so a concurrent change of the Inbox's workflow is either read or waits for it.
  test("a capture into the Inbox while its workflow changes waits for the change and lands on a status of the new workflow", async () => {
    const asGabriel = await person("gabriel");
    const first = await createTask(asGabriel, { title: "Cria a Inbox" });
    const inboxId = BigInt(first.projectId);
    const sales = await createWorkflow(asGabriel, { name: "Vendas" });
    const change = holdTransaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${inboxId} FOR UPDATE`;
      await tx.task.updateMany({
        where: { projectId: inboxId },
        data: {
          statusId: BigInt(
            (sales.statuses.find((s) => s.isDefault) as Status).id,
          ),
        },
      });
      await tx.project.update({
        where: { id: inboxId },
        data: { workflowId: BigInt(sales.id) },
      });
    });
    await change.held;
    const captured = json(TASKS, "POST", { title: "Capturada" }, asGabriel);
    await waitForLockWaiters(1);
    change.release();
    await change.done;
    const created = await okJson<{ statusId: string }>(await captured, 201);
    expect(sales.statuses.map((s) => s.id)).toContain(created.statusId);
  });

  test("an external id another workflow's status holds is refused like a repeat in the list, not a 500", async () => {
    const asAdmin = await person("admin", "ADMIN");
    const first = await createWorkflow(asAdmin, { name: "Um" });
    const second = await createWorkflow(asAdmin, { name: "Dois" });
    const withExternal = (
      workflow: Workflow,
      index: number,
      externalId: string,
    ) =>
      workflow.statuses.map((status, i) => ({
        id: status.id,
        name: status.name,
        category: status.category,
        isDefault: status.isDefault,
        ...(i === index && { externalId }),
      }));
    await okJson(
      await json(
        `${WORKFLOWS}/${first.id}/statuses`,
        "PUT",
        withExternal(first, 0, "trello:7"),
        asAdmin,
      ),
    );
    const refuse = (externalId: string) =>
      json(
        `${WORKFLOWS}/${second.id}/statuses`,
        "PUT",
        withExternal(second, 1, externalId),
        asAdmin,
      );
    expect((await refuse("trello:7")).status).toBe(422);
    // NOTE: "" is a value like any other for the unique index (Codex r8 on #580).
    await okJson(
      await json(
        `${WORKFLOWS}/${first.id}/statuses`,
        "PUT",
        withExternal(first, 0, ""),
        asAdmin,
      ),
    );
    expect((await refuse("")).status).toBe(422);
  });
});
