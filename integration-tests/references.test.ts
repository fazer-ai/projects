import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { people } from "./helpers/collaboration";
import { api } from "./helpers/principals";
import {
  agentWithKey,
  completeTask,
  createProject,
  createTask,
  deleteTask,
  type Headers,
  okJson,
  patchTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
  statusNamed,
} from "./helpers/tasks";

interface References {
  tasks: Array<{
    id: string;
    title: string;
    projectId: string;
    closed: "DONE" | "CANCELED" | null;
  }>;
  projects: Array<{ id: string; title: string; kind: string }>;
}

async function references(
  headers: Headers,
  query: string,
): Promise<References> {
  return (
    await okJson<{ data: References }>(
      await api(`/api/v1/references?${query}`, { headers }),
    )
  ).data;
}

// NOTE: fazer-ai/projects#571.
describeIntegration("GET /references through the real app", () => {
  beforeAll(snapshotSeedStatuses);
  beforeEach(resetTaskFixtures);
  afterAll(resetTaskFixtures);

  test("a reader is told only the tasks and projects they see, and hidden, trashed and nonexistent ids are absent alike", async () => {
    const { asGabriel, asLucas } = await people();
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const visible = await createTask(asGabriel, {
      title: "Revisar contrato",
      projectId: open.id,
    });
    const hidden = await createTask(asGabriel, {
      title: "Demissão do Fulano",
      projectId: secret.id,
    });
    const trashed = await createTask(asGabriel, {
      title: "Apagada",
      projectId: open.id,
    });
    expect((await deleteTask(asGabriel, trashed.id)).status).toBe(200);

    const ids = [visible.id, hidden.id, trashed.id, "999999999"].join(",");
    const projects = [open.id, secret.id, "999999999"].join(",");

    const asOwner = await references(
      asGabriel,
      `tasks=${ids}&projects=${projects}`,
    );
    expect(asOwner.tasks.map((t) => t.title)).toEqual([
      "Revisar contrato",
      "Demissão do Fulano",
    ]);
    expect(asOwner.projects.map((p) => p.title)).toEqual(["Aberto", "Segredo"]);

    const res = await api(
      `/api/v1/references?tasks=${ids}&projects=${projects}`,
      { headers: asLucas },
    );
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(body).data).toEqual({
      tasks: [
        {
          id: visible.id,
          title: "Revisar contrato",
          projectId: open.id,
          closed: null,
        },
      ],
      projects: [{ id: open.id, title: "Aberto", kind: "STANDARD" }],
    });
    expect(body).not.toContain("Demissão");
    expect(body).not.toContain("Segredo");
    expect(body).not.toContain(hidden.id);
  });

  test("an agent reads as its owner", async () => {
    const { asGabriel, asLucas } = await people();
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const task = await createTask(asGabriel, {
      title: "Só do Gabriel",
      projectId: secret.id,
    });
    const { headers: gabrielsAgent } = await agentWithKey(asGabriel, "g-bot");
    const { headers: lucasAgent } = await agentWithKey(asLucas, "l-bot");
    expect((await references(gabrielsAgent, `tasks=${task.id}`)).tasks).toEqual(
      [
        {
          id: task.id,
          title: "Só do Gabriel",
          projectId: secret.id,
          closed: null,
        },
      ],
    );
    expect((await references(lucasAgent, `tasks=${task.id}`)).tasks).toEqual(
      [],
    );
  });

  test("a completed task is DONE and one in a cancelled status is CANCELED", async () => {
    const { asGabriel } = await people();
    const project = await createProject(asGabriel, { title: "P" });
    const done = await createTask(asGabriel, {
      title: "Feita",
      projectId: project.id,
    });
    const canceled = await createTask(asGabriel, {
      title: "Desistida",
      projectId: project.id,
    });
    expect((await completeTask(asGabriel, done.id)).status).toBe(200);
    const cancelado = await statusNamed(asGabriel, "Cancelado");
    expect(
      (await patchTask(asGabriel, canceled.id, { statusId: cancelado.id }))
        .status,
    ).toBe(200);
    // NOTE: a row stamped done in an open status (data from before the rule, an import) is DONE too.
    const stamped = await createTask(asGabriel, {
      title: "Carimbada",
      projectId: project.id,
    });
    await prisma.task.update({
      where: { id: BigInt(stamped.id) },
      data: { doneAt: new Date() },
    });
    const answer = await references(
      asGabriel,
      `tasks=${done.id},${canceled.id},${stamped.id}`,
    );
    expect(answer.tasks.map((t) => [t.title, t.closed])).toEqual([
      ["Feita", "DONE"],
      ["Desistida", "CANCELED"],
      ["Carimbada", "DONE"],
    ]);
  });

  test("more than 100 ids of a kind, or a list that is not ids, is a 422; an id past the bigint range is just absent", async () => {
    const { asGabriel } = await people();
    const many = Array.from({ length: 101 }, (_, i) => String(i + 1)).join(",");
    expect(
      (await api(`/api/v1/references?tasks=${many}`, { headers: asGabriel }))
        .status,
    ).toBe(422);
    expect(
      (await api("/api/v1/references?tasks=1,abc", { headers: asGabriel }))
        .status,
    ).toBe(422);
    expect(
      await references(asGabriel, "tasks=99999999999999999999999"),
    ).toEqual({ tasks: [], projects: [] });
  });
});
