import { expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { api } from "./helpers/principals";
import {
  cancelReview,
  requestReview,
  scene,
  taskOfLucas,
} from "./helpers/reviews";
import {
  agentWithKey,
  createProject,
  createTask,
  type Headers,
  okJson,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#273. Who the panel offers as the approver of a task is asked of the task:
// only who could be one (sees the task, and is neither the one asking nor an agent of theirs), so a
// person outside a private project is never offered, and the reader's own agent never takes a slot.

interface PeoplePage {
  data: Array<{ id: string; handle: string; kind: string }>;
  total: number;
  limit: number;
  offset: number;
}

async function approvers(
  headers: Headers,
  taskId: string,
  query = "",
): Promise<PeoplePage> {
  return okJson<PeoplePage>(
    await api(`/api/v1/tasks/${taskId}/review/approvers${query}`, { headers }),
  );
}

const handles = (page: PeoplePage) => page.data.map((person) => person.handle);

describeIntegration("who can be asked to review a task (#273)", () => {
  test("on a private project, only who sees it: its people, the admins and their agents, never the one asking", async () => {
    const ctx = await scene();
    const secret = await createProject(ctx.asLucas, {
      title: "Privado",
      isPrivate: true,
      memberIds: [ctx.ana.id.toString()],
    });
    const task = await createTask(ctx.asLucas, {
      projectId: secret.id,
      title: "Só do time",
    });
    const all = await approvers(ctx.asLucas, task.id);
    expect(handles(all)).toEqual([
      "admin",
      "admin-agente",
      "ana",
      "ana-agente",
    ]);
    expect(all.total).toBe(4);
    expect(
      handles(await approvers(ctx.asLucas, task.id, "?kind=HUMAN")),
    ).toEqual(["admin", "ana"]);
    expect(
      handles(await approvers(ctx.asLucas, task.id, "?kind=AGENT")),
    ).toEqual(["admin-agente", "ana-agente"]);
    expect(handles(await approvers(ctx.asLucas, task.id, "?q=ana"))).toEqual([
      "ana",
      "ana-agente",
    ]);

    // NOTE: every one offered is one the request accepts, and the one left out is refused.
    for (const person of all.data) {
      const asked = await requestReview(ctx.asLucas, task.id, {
        approverId: person.id,
      });
      expect(asked.status).toBe(201);
      expect((await cancelReview(ctx.asLucas, task.id)).status).toBe(200);
    }
    const outside = await requestReview(ctx.asLucas, task.id, {
      approverId: ctx.gabriel.id.toString(),
    });
    expect(outside.status).toBe(422);
  });

  test("access that comes from a parent counts, and a personal project offers nobody", async () => {
    const ctx = await scene();
    const parent = await createProject(ctx.asLucas, {
      title: "Pai",
      isPrivate: true,
      memberIds: [ctx.gabriel.id.toString()],
    });
    const child = await createProject(ctx.asLucas, {
      title: "Filho",
      parentId: parent.id,
    });
    const task = await createTask(ctx.asLucas, {
      projectId: child.id,
      title: "Herdada",
    });
    expect(handles(await approvers(ctx.asLucas, task.id))).toEqual([
      "admin",
      "admin-agente",
      "gabriel",
      "gabriel-agente",
    ]);

    const personal = await createTask(ctx.asLucas, { title: "Pessoal" });
    const none = await approvers(ctx.asLucas, personal.id);
    expect(none.data).toEqual([]);
    expect(none.total).toBe(0);
  });

  test("the reader's own agent takes no slot: a page of agents is full of others", async () => {
    const ctx = await scene();
    // NOTE: sorts ahead of every other agent by handle, so it would be the first of a page.
    await agentWithKey(ctx.asLucas, "aaa-lucas");
    const task = await taskOfLucas(ctx);
    const page = await approvers(ctx.asLucas, task.id, "?kind=AGENT&limit=2");
    expect(handles(page)).toEqual(["admin-agente", "ana-agente"]);
    expect(page.total).toBe(3);
    expect(
      handles(await approvers(ctx.asLucas, task.id, "?kind=HUMAN")),
    ).toEqual(["admin", "ana", "gabriel"]);
  });

  test("an agent asking leaves out itself, and may ask its owner", async () => {
    const ctx = await scene();
    const bot = await agentWithKey(ctx.asLucas, "lucas-bot");
    const task = await taskOfLucas(ctx);
    const page = await approvers(bot.headers, task.id);
    expect(handles(page)).not.toContain("lucas-bot");
    expect(handles(page)).toContain("lucas");
    expect(handles(page)).toContain("lucas-agente");
  });

  test("a deactivated person is not offered, and a task the reader cannot see is a 404", async () => {
    const ctx = await scene();
    await prisma.user.update({
      where: { id: ctx.ana.id },
      data: { deactivatedAt: new Date() },
    });
    const task = await taskOfLucas(ctx);
    const page = await approvers(ctx.asLucas, task.id);
    expect(handles(page)).not.toContain("ana");
    expect(handles(page)).not.toContain("ana-agente");

    const secret = await createProject(ctx.asLucas, {
      title: "Privado",
      isPrivate: true,
    });
    const hidden = await createTask(ctx.asLucas, {
      projectId: secret.id,
      title: "Só do Lucas",
    });
    const res = await api(`/api/v1/tasks/${hidden.id}/review/approvers`, {
      headers: ctx.asGabriel,
    });
    expect(res.status).toBe(404);
  });
});
