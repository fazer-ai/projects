import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { StatusCategory } from "@/../generated/prisma/client";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { holdTransaction, waitForLockWaiters } from "./helpers/collaboration";
import {
  api,
  createHuman,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  completeTask,
  createProject,
  createTask,
  deleteTask,
  type Headers,
  inboxOf,
  moveTask,
  okJson,
  patchTask,
  readTask,
  reopenTask,
  resetTaskFixtures,
  type Status,
  snapshotSeedStatuses,
  statusNamed,
  TASKS,
  type Task,
  taskActivities,
} from "./helpers/tasks";

// NOTE: Workflows (the statuses of a project). Every project uses one workflow and its tasks move
// through that workflow's statuses; the migration put every project and status on the default one.
// A second workflow has no route of its own yet, so these tests write it straight to the database.

interface WorkflowStatus {
  name: string;
  category: StatusCategory;
  isDefault?: boolean;
}

async function createWorkflow(
  name: string,
  statuses: readonly WorkflowStatus[],
): Promise<{ id: bigint; statuses: Map<string, string> }> {
  const workflow = await prisma.taskWorkflow.create({
    data: {
      orgId: 1n,
      name,
      statuses: {
        create: statuses.map((status, index) => ({
          name: status.name,
          category: status.category,
          isDefault: status.isDefault === true,
          sortOrder: 1024 * (index + 1),
        })),
      },
    },
    select: { id: true, statuses: { select: { id: true, name: true } } },
  });
  return {
    id: workflow.id,
    statuses: new Map(
      workflow.statuses.map((status) => [status.name, status.id.toString()]),
    ),
  };
}

const SALES: WorkflowStatus[] = [
  { name: "Lead", category: "BACKLOG" },
  { name: "Contato", category: "TODO", isDefault: true },
  // NOTE: "Negociação" first, so the first IN_PROGRESS is not the one named like a default status:
  // a task from "Em progresso" proves the name wins, one from "Review" that the category does.
  { name: "Negociação", category: "IN_PROGRESS" },
  { name: "em progresso", category: "IN_PROGRESS" },
  { name: "Ganho", category: "DONE" },
  { name: "Perdido", category: "DONE" },
];

async function putOnWorkflow(projectId: string, workflowId: bigint) {
  await prisma.project.update({
    where: { id: BigInt(projectId) },
    data: { workflowId },
  });
}

async function scene() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const asGabriel = withCookie(await sessionCookieFor(gabriel));
  const ops = await createProject(asGabriel, { title: "Operação" });
  const sales = await createProject(asGabriel, { title: "Vendas" });
  const workflow = await createWorkflow("Vendas", SALES);
  await putOnWorkflow(sales.id, workflow.id);
  const status = (name: string) => {
    const id = workflow.statuses.get(name);
    if (!id) throw new Error(`no status ${name}`);
    return id;
  };
  return { asGabriel, ops, sales, workflow, status };
}

async function statusesOf(headers: Headers, projectId: string) {
  return okJson<{ data: Status[] }>(
    await api(`/api/v1/statuses?projectId=${projectId}`, { headers }),
  );
}

describeIntegration("workflows", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("the migration put every status on one default workflow, and a new project lands on it", async () => {
    const workflows = await prisma.taskWorkflow.findMany({
      include: { _count: { select: { statuses: true } } },
    });
    expect(workflows).toEqual([
      expect.objectContaining({
        name: "Padrão",
        isDefault: true,
        _count: { statuses: 7 },
      }),
    ]);
    const gabriel = await createHuman({
      email: "gabriel@example.com",
      handle: "gabriel",
    });
    const asGabriel = withCookie(await sessionCookieFor(gabriel));
    const project = await createProject(asGabriel, { title: "Raiz" });
    const inbox = await inboxOf(asGabriel);
    const rows = await prisma.project.findMany({
      where: { id: { in: [BigInt(project.id), BigInt(inbox)] } },
      select: { workflowId: true },
    });
    const standard = workflows[0]?.id as bigint;
    expect(rows.map((row) => row.workflowId)).toEqual([standard, standard]);
  });

  test("a child project starts on its parent's workflow and keeps its own afterwards", async () => {
    const { asGabriel, sales, workflow } = await scene();
    const child = await createProject(asGabriel, {
      title: "Inbound",
      parentId: sales.id,
    });
    const read = async (id: string) =>
      (
        await prisma.project.findUniqueOrThrow({
          where: { id: BigInt(id) },
          select: { workflowId: true },
        })
      ).workflowId;
    expect(await read(child.id)).toBe(workflow.id);
    const other = await createWorkflow("Outro", SALES);
    await putOnWorkflow(sales.id, other.id);
    expect(await read(child.id)).toBe(workflow.id);
  });

  test("GET /statuses answers the default workflow, or the workflow of a project the caller sees", async () => {
    const { asGabriel, sales } = await scene();
    const standard = await okJson<{ data: Status[] }>(
      await api("/api/v1/statuses", { headers: asGabriel }),
    );
    expect(standard.data.map((status) => status.name)).toContain("A fazer");
    const ofSales = await statusesOf(asGabriel, sales.id);
    expect(ofSales.data.map((status) => status.name)).toEqual(
      SALES.map((status) => status.name),
    );
    const stranger = await createHuman({
      email: "ana@example.com",
      handle: "ana",
    });
    const asStranger = withCookie(await sessionCookieFor(stranger));
    const hidden = await createProject(asGabriel, {
      title: "Privado",
      isPrivate: true,
    });
    expect(
      (
        await api(`/api/v1/statuses?projectId=${hidden.id}`, {
          headers: asStranger,
        })
      ).status,
    ).toBe(404);
  });

  test("all=true lists every workflow's statuses, the default one's first, and a task and a project say which workflow is theirs", async () => {
    const { asGabriel, sales, workflow, status } = await scene();
    const all = await okJson<{ data: Status[]; defaultWorkflowId: string }>(
      await api("/api/v1/statuses?all=true", { headers: asGabriel }),
    );
    const standard = all.defaultWorkflowId;
    expect(all.data.map((s) => s.workflowId)).toEqual([
      ...Array(7).fill(standard),
      ...Array(SALES.length).fill(workflow.id.toString()),
    ]);
    const task = await createTask(asGabriel, {
      title: "Com fluxo",
      projectId: sales.id,
    });
    expect(task.status).toMatchObject({
      id: status("Contato"),
      workflowId: workflow.id.toString(),
    });
    const project = await okJson<{ workflowId: string }>(
      await api(`/api/v1/projects/${sales.id}`, { headers: asGabriel }),
    );
    expect(project.workflowId).toBe(workflow.id.toString());
  });

  test("a task lands on its project's default status, and a status of another workflow is a 422", async () => {
    const { asGabriel, sales, status } = await scene();
    const task = await createTask(asGabriel, {
      title: "Cliente novo",
      projectId: sales.id,
    });
    expect(task.statusId).toBe(status("Contato"));
    const doing = await statusNamed(asGabriel, "Em progresso");
    const refused = await json(
      TASKS,
      "POST",
      { title: "Errado", projectId: sales.id, statusId: doing.id },
      asGabriel,
    );
    expect(refused.status).toBe(422);
    expect(
      (await patchTask(asGabriel, task.id, { statusId: doing.id })).status,
    ).toBe(422);
    expect((await readTask(asGabriel, task.id)).statusId).toBe(
      status("Contato"),
    );
  });

  test("complete takes the workflow's first DONE status and reopen its default", async () => {
    const { asGabriel, sales, status } = await scene();
    const task = await createTask(asGabriel, {
      title: "Fechar",
      projectId: sales.id,
      statusId: status("Negociação"),
    });
    const done = await okJson<{ task: Task }>(
      await completeTask(asGabriel, task.id),
    );
    expect(done.task.statusId).toBe(status("Ganho"));
    expect(done.task.doneAt).not.toBeNull();
    const reopened = await okJson<Task>(await reopenTask(asGabriel, task.id));
    expect(reopened.statusId).toBe(status("Contato"));
    expect(reopened.doneAt).toBeNull();
  });

  test("a move to a project of another workflow keeps the category: same name first, then the first of the category, a done task stays done", async () => {
    const { asGabriel, ops, sales, status } = await scene();
    const doing = await statusNamed(asGabriel, "Em progresso");
    const review = await statusNamed(asGabriel, "Review");
    const planning = await statusNamed(asGabriel, "Planejando");
    const byName = await createTask(asGabriel, {
      title: "Mesmo nome",
      projectId: ops.id,
      statusId: doing.id,
    });
    const byCategory = await createTask(asGabriel, {
      title: "Mesma categoria",
      projectId: ops.id,
      statusId: review.id,
    });
    const toDefault = await createTask(asGabriel, {
      title: "Planejando vira o primeiro TODO",
      projectId: ops.id,
      statusId: planning.id,
    });
    const finished = await createTask(asGabriel, {
      title: "Já feita",
      projectId: ops.id,
    });
    const completed = await okJson<{ task: Task }>(
      await completeTask(asGabriel, finished.id),
    );

    const moved = async (id: string) =>
      okJson<Task>(await moveTask(asGabriel, id, sales.id));
    expect((await moved(byName.id)).statusId).toBe(status("em progresso"));
    expect((await moved(byCategory.id)).statusId).toBe(status("Negociação"));
    expect((await moved(toDefault.id)).statusId).toBe(status("Contato"));
    const movedDone = await moved(finished.id);
    expect(movedDone.statusId).toBe(status("Ganho"));
    expect(movedDone.doneAt).toBe(completed.task.doneAt);

    const [activity] = await taskActivities(byName.id, "task.moved");
    expect(activity?.before).toMatchObject({ statusId: doing.id });
    expect(activity?.after).toMatchObject({
      projectId: sales.id,
      statusId: status("em progresso"),
    });
  });

  test("the first status of the category wins over a default that comes later in it", async () => {
    const { asGabriel, ops } = await scene();
    const intake = await createProject(asGabriel, { title: "Triagem" });
    const workflow = await createWorkflow("Triagem", [
      { name: "Triagem", category: "TODO" },
      { name: "Contato", category: "TODO", isDefault: true },
      { name: "Ganho", category: "DONE" },
    ]);
    await putOnWorkflow(intake.id, workflow.id);
    const planning = await statusNamed(asGabriel, "Planejando");
    const task = await createTask(asGabriel, {
      title: "Planejando vira o primeiro TODO",
      projectId: ops.id,
      statusId: planning.id,
    });
    const moved = await okJson<Task>(
      await moveTask(asGabriel, task.id, intake.id),
    );
    expect(moved.statusId).toBe(workflow.statuses.get("Triagem") as string);
  });

  test("a cancelled task moved to a workflow with no CANCELED status goes to the default, open and not completed", async () => {
    const { asGabriel, ops, sales, status } = await scene();
    const cancelled = await statusNamed(asGabriel, "Cancelado");
    const task = await createTask(asGabriel, {
      title: "Cancelada",
      projectId: ops.id,
      statusId: cancelled.id,
    });
    const moved = await okJson<Task>(
      await moveTask(asGabriel, task.id, sales.id),
    );
    expect(moved.statusId).toBe(status("Contato"));
    expect(moved.doneAt).toBeNull();
  });

  test("a move between two projects of the same workflow keeps the status", async () => {
    const { asGabriel, sales, workflow, status } = await scene();
    const twin = await createProject(asGabriel, { title: "Vendas 2" });
    await putOnWorkflow(twin.id, workflow.id);
    const task = await createTask(asGabriel, {
      title: "Na negociação",
      projectId: sales.id,
      statusId: status("Negociação"),
    });
    const moved = await okJson<Task>(
      await moveTask(asGabriel, task.id, twin.id),
    );
    expect(moved.statusId).toBe(status("Negociação"));
    const [activity] = await taskActivities(task.id, "task.moved");
    expect(activity?.after).not.toHaveProperty("statusId");
  });

  test("a merge into a project of another workflow moves every task to a status of the target's", async () => {
    const { asGabriel, ops, sales, status } = await scene();
    const doing = await statusNamed(asGabriel, "Em progresso");
    const first = await createTask(asGabriel, {
      title: "Um",
      projectId: ops.id,
      statusId: doing.id,
    });
    const second = await createTask(asGabriel, {
      title: "Dois",
      projectId: ops.id,
    });
    await okJson(
      await json(
        `/api/v1/projects/${ops.id}/merge`,
        "POST",
        { intoId: sales.id },
        asGabriel,
      ),
    );
    expect((await readTask(asGabriel, first.id)).statusId).toBe(
      status("em progresso"),
    );
    expect((await readTask(asGabriel, second.id)).statusId).toBe(
      status("Contato"),
    );
  });

  test("a task restored into the project its own was merged into takes a status of that project's workflow", async () => {
    const { asGabriel, ops, sales, status } = await scene();
    const doing = await statusNamed(asGabriel, "Em progresso");
    const task = await createTask(asGabriel, {
      title: "Na lixeira",
      projectId: ops.id,
      statusId: doing.id,
    });
    expect((await deleteTask(asGabriel, task.id)).status).toBe(200);
    await okJson(
      await json(
        `/api/v1/projects/${ops.id}/merge`,
        "POST",
        { intoId: sales.id },
        asGabriel,
      ),
    );
    const restored = await okJson<Task>(
      await json(`${TASKS}/${task.id}/restore`, "POST", {}, asGabriel),
    );
    expect(restored.projectId).toBe(sales.id);
    expect(restored.statusId).toBe(status("em progresso"));
  });

  test("PUT /statuses replaces the default workflow's list and leaves another workflow alone", async () => {
    const { sales, workflow } = await scene();
    const admin = await createHuman({
      email: "admin@example.com",
      handle: "admin",
      role: "ADMIN",
    });
    const asAdmin = withCookie(await sessionCookieFor(admin));
    const current = await okJson<{ data: Status[] }>(
      await api("/api/v1/statuses", { headers: asAdmin }),
    );
    const renamed = current.data.map((status) => ({
      ...status,
      name: `${status.name}!`,
    }));
    await okJson(await json("/api/v1/statuses", "PUT", renamed, asAdmin));
    const ofSales = await statusesOf(asAdmin, sales.id);
    expect(ofSales.data.map((status) => status.name)).toEqual(
      SALES.map((status) => status.name),
    );
    expect(
      await prisma.taskStatus.count({ where: { workflowId: workflow.id } }),
    ).toBe(SALES.length);
  });

  test("the database refuses to commit a task on a status of another workflow, whichever row changed", async () => {
    const { asGabriel, ops, sales, status } = await scene();
    const task = await createTask(asGabriel, {
      title: "Guarda",
      projectId: ops.id,
    });
    await expect(
      Promise.resolve(
        prisma.task.update({
          where: { id: BigInt(task.id) },
          data: { statusId: BigInt(status("Contato")) },
        }),
      ),
    ).rejects.toThrow(/outside its project's workflow/);
    await expect(
      Promise.resolve(
        prisma.task.update({
          where: { id: BigInt(task.id) },
          data: { projectId: BigInt(sales.id) },
        }),
      ),
    ).rejects.toThrow(/outside its project's workflow/);
    const other = await createWorkflow("Outro", SALES);
    await expect(
      Promise.resolve(
        prisma.project.update({
          where: { id: BigInt(ops.id) },
          data: { workflowId: other.id },
        }),
      ),
    ).rejects.toThrow(/outside its project's workflow/);
    await expect(
      Promise.resolve(
        prisma.taskStatus.update({
          where: { id: BigInt(status("Lead")) },
          data: { workflowId: other.id },
        }),
      ),
    ).rejects.toThrow(/cannot change workflow/);
    // NOTE: the same moves, both rows in one transaction, commit: the check runs at commit.
    await prisma.$transaction([
      prisma.task.update({
        where: { id: BigInt(task.id) },
        data: { projectId: BigInt(sales.id) },
      }),
      prisma.task.update({
        where: { id: BigInt(task.id) },
        data: { statusId: BigInt(status("Contato")) },
      }),
    ]);
    expect((await readTask(asGabriel, task.id)).statusId).toBe(
      status("Contato"),
    );
  });

  test("the check reads the rows as they are at commit: a project moved A to B and back to A, with its tasks left on A, commits", async () => {
    const { asGabriel, sales, workflow, status } = await scene();
    await createTask(asGabriel, {
      title: "Fica",
      projectId: sales.id,
      statusId: status("Contato"),
    });
    const other = await createWorkflow("Outro", SALES);
    await prisma.$transaction([
      prisma.project.update({
        where: { id: BigInt(sales.id) },
        data: { workflowId: other.id },
      }),
      prisma.project.update({
        where: { id: BigInt(sales.id) },
        data: { workflowId: workflow.id },
      }),
    ]);
    expect(
      (
        await prisma.project.findUniqueOrThrow({
          where: { id: BigInt(sales.id) },
        })
      ).workflowId,
    ).toBe(workflow.id);
  });

  // NOTE: Codex r2 and r3 on #578: the two checks serialize on an advisory lock per project, shared
  // by a task's check and exclusive by the project's. The held transaction changes the workflow and
  // takes the exclusive lock the way its own check does at commit; a task landing there waits for
  // it, then reads the committed workflow and is refused.
  test("a task's check waits for a concurrent check of its project's workflow change and reads it committed", async () => {
    const { asGabriel, ops, sales, status } = await scene();
    const task = await createTask(asGabriel, {
      title: "Chega",
      projectId: ops.id,
    });
    const other = await createWorkflow("Outro", SALES);
    const change = holdTransaction(async (tx) => {
      await tx.project.update({
        where: { id: BigInt(sales.id) },
        data: { workflowId: other.id },
      });
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('task_status_workflow', ${BigInt(sales.id)}))`;
    });
    await change.held;
    const settled = prisma
      .$transaction([
        prisma.task.update({
          where: { id: BigInt(task.id) },
          data: { projectId: BigInt(sales.id) },
        }),
        prisma.task.update({
          where: { id: BigInt(task.id) },
          data: { statusId: BigInt(status("Contato")) },
        }),
      ])
      .then(
        () => "committed",
        (error: Error) => error.message,
      );
    await waitForLockWaiters(1);
    change.release();
    await change.done;
    expect(await settled).toMatch(/outside its project's workflow/);
  });

  test("a task's commit does not wait for an unrelated write that holds its project's row", async () => {
    const { asGabriel, ops } = await scene();
    const task = await createTask(asGabriel, {
      title: "Livre",
      projectId: ops.id,
    });
    const rename = holdTransaction((tx) =>
      tx.project.update({
        where: { id: BigInt(ops.id) },
        data: { title: "Operação 2" },
      }),
    );
    await rename.held;
    const doing = await statusNamed(asGabriel, "Em progresso");
    await prisma.task.update({
      where: { id: BigInt(task.id) },
      data: { statusId: BigInt(doing.id) },
    });
    rename.release();
    await rename.done;
  });
});
