import { expect, test } from "bun:test";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { toolData, toolError } from "./helpers/mcp";
import { api, json } from "./helpers/principals";
import { requestChanges, requestReview, scene } from "./helpers/reviews";
import {
  agentWithKey,
  createProject,
  createTask,
  type Headers,
  okJson,
  type Task,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1126. A write that assigns or mentions someone who cannot see its project is
// kept, and its answer names them, so whoever wrote it knows they will not hear of it.

interface Named {
  id: string;
  handle: string;
  name: string | null;
  kind: string;
  as: string[];
}
type WithNamed<T = { id: string }> = T & { withoutAccess: Named[] };

const said = (answer: { withoutAccess: Named[] }) =>
  answer.withoutAccess.map((person) => [person.handle, person.as]);

const tokenOf = (headers: Headers) =>
  (headers.Authorization ?? "").replace(/^Bearer /, "");

async function write<T = { id: string }>(
  method: string,
  path: string,
  body: unknown,
  headers: Headers,
  key?: string,
): Promise<WithNamed<T>> {
  return okJson<WithNamed<T>>(
    await json(`/api/v1${path}`, method, body, {
      ...headers,
      ...(key && { "idempotency-key": key }),
    }),
    method === "POST" ? 201 : 200,
  );
}

// NOTE: a private project of Lucas that Ana sees and Gabriel does not.
async function secretScene() {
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
  return { ...ctx, secret, task };
}

describeIntegration("who has no access, told to whoever names them", () => {
  test("creating a task names who is assigned, mentioned or both, once each, and keeps the write", async () => {
    const ctx = await secretScene();
    const made = await write<Task>(
      "POST",
      "/tasks",
      {
        projectId: ctx.secret.id,
        title: "Nova",
        description: "Com @gabriel, @ana, @admin e @ninguem",
        assigneeIds: [ctx.gabriel.id.toString(), ctx.ana.id.toString()],
      },
      ctx.asLucas,
    );
    expect(made.withoutAccess).toEqual([
      {
        id: ctx.gabriel.id.toString(),
        handle: "gabriel",
        name: ctx.gabriel.name,
        kind: "HUMAN",
        as: ["assigned", "mentioned"],
      },
    ]);
    expect(made.assignees.map((person) => person.handle).sort()).toEqual([
      "ana",
      "gabriel",
    ]);
    expect(
      await prisma.notification.count({ where: { userId: ctx.gabriel.id } }),
    ).toBe(0);
  });

  test("a public project names nobody, and neither does a write that names nobody", async () => {
    const ctx = await secretScene();
    const open = await createProject(ctx.asLucas, { title: "Aberto" });
    const made = await write<Task>(
      "POST",
      "/tasks",
      {
        projectId: open.id,
        title: "Aberta",
        description: "@gabriel",
        assigneeIds: [ctx.gabriel.id.toString()],
      },
      ctx.asLucas,
    );
    expect(made.withoutAccess).toEqual([]);
    const plain = await write(
      "PATCH",
      `/tasks/${ctx.task.id}`,
      { title: "Outro nome" },
      ctx.asLucas,
    );
    expect(plain.withoutAccess).toEqual([]);
  });

  test("an update names only whom it adds, and its replay answers the same", async () => {
    const ctx = await secretScene();
    const path = `/tasks/${ctx.task.id}`;
    const added = await write(
      "PATCH",
      path,
      { addAssigneeIds: [ctx.gabriel.id.toString()] },
      ctx.asLucas,
      "atribui-gabriel",
    );
    expect(said(added)).toEqual([["gabriel", ["assigned"]]]);
    const mentioned = await write(
      "PATCH",
      path,
      { description: "@gabriel e @gabriel-agente" },
      ctx.asLucas,
    );
    expect(said(mentioned)).toEqual([
      ["gabriel", ["mentioned"]],
      ["gabriel-agente", ["mentioned"]],
    ]);
    const kept = await write(
      "PATCH",
      path,
      {
        description: "@gabriel e @gabriel-agente, revisado",
        addAssigneeIds: [ctx.gabriel.id.toString()],
      },
      ctx.asLucas,
    );
    expect(kept.withoutAccess).toEqual([]);
    const replay = await write(
      "PATCH",
      path,
      { addAssigneeIds: [ctx.gabriel.id.toString()] },
      ctx.asLucas,
      "atribui-gabriel",
    );
    expect(replay.withoutAccess).toEqual(added.withoutAccess);
  });

  test("a create replayed from a row recorded without the field answers an empty list", async () => {
    const ctx = await secretScene();
    const body = {
      projectId: ctx.secret.id,
      title: "De antes",
      assigneeIds: [ctx.gabriel.id.toString()],
    };
    const made = await write("POST", "/tasks", body, ctx.asLucas, "antiga");
    expect(said(made)).toEqual([["gabriel", ["assigned"]]]);
    const row = await prisma.idempotencyKey.findFirstOrThrow({
      where: { key: "antiga" },
    });
    const { withoutAccess: _, ...before } = decryptJson<WithNamed>(
      row.responseBody as string,
    );
    await prisma.idempotencyKey.update({
      where: { id: row.id },
      data: { responseBody: encryptJson(before) },
    });
    const replay = await write("POST", "/tasks", body, ctx.asLucas, "antiga");
    expect(replay.id).toBe(made.id);
    expect(replay.withoutAccess).toEqual([]);
  });

  test("comments, replies, edits and a project's thread name whom they mention", async () => {
    const ctx = await secretScene();
    const root = await write(
      "POST",
      `/tasks/${ctx.task.id}/comments`,
      { body: "Veja, @gabriel e @ana" },
      ctx.asLucas,
    );
    expect(said(root)).toEqual([["gabriel", ["mentioned"]]]);
    const reply = await write(
      "POST",
      `/comments/${root.id}/replies`,
      { body: "@gabriel-agente" },
      ctx.asLucas,
    );
    expect(said(reply)).toEqual([["gabriel-agente", ["mentioned"]]]);
    const same = await write(
      "PATCH",
      `/comments/${root.id}`,
      { body: "Veja de novo, @gabriel e @ana" },
      ctx.asLucas,
    );
    expect(same.withoutAccess).toEqual([]);
    const more = await write(
      "PATCH",
      `/comments/${root.id}`,
      { body: "Veja, @gabriel, @ana e @gabriel-agente" },
      ctx.asLucas,
    );
    expect(said(more)).toEqual([["gabriel-agente", ["mentioned"]]]);
    const onProject = await write(
      "POST",
      `/projects/${ctx.secret.id}/comments`,
      { body: "Aqui também, @gabriel" },
      ctx.asLucas,
    );
    expect(said(onProject)).toEqual([["gabriel", ["mentioned"]]]);
    // NOTE: what a thread reads back is the comment, not what one write said.
    const read = await okJson<{ data: object[] }>(
      await api(`/api/v1/tasks/${ctx.task.id}/comments`, {
        headers: ctx.asLucas,
      }),
    );
    expect(read.data[0]).not.toHaveProperty("withoutAccess");
  });

  test("a person of nowhere or deactivated stays plain text, with no hint", async () => {
    const ctx = await secretScene();
    await prisma.user.update({
      where: { id: ctx.gabriel.id },
      data: { deactivatedAt: new Date() },
    });
    const made = await write(
      "POST",
      `/tasks/${ctx.task.id}/comments`,
      { body: "@gabriel e @ninguem" },
      ctx.asLucas,
    );
    expect(made.withoutAccess).toEqual([]);
  });

  test("the people of a project: everyone, each with whether they see it, and a 404 for who does not", async () => {
    const ctx = await secretScene();
    interface Page {
      data: Array<{ handle: string; hasAccess: boolean }>;
      total: number;
    }
    const read = async (headers: Headers, id: string, query = "") =>
      api(`/api/v1/projects/${id}/people${query}`, { headers });
    const page = await okJson<Page>(await read(ctx.asLucas, ctx.secret.id));
    const all = await okJson<{ data: Array<{ handle: string }> }>(
      await api("/api/v1/people", { headers: ctx.asLucas }),
    );
    expect(page.data.map((person) => person.handle)).toEqual(
      all.data.map((person) => person.handle),
    );
    expect(
      Object.fromEntries(page.data.map((p) => [p.handle, p.hasAccess])),
    ).toEqual({
      admin: true,
      "admin-agente": true,
      ana: true,
      "ana-agente": true,
      gabriel: false,
      "gabriel-agente": false,
      lucas: true,
      "lucas-agente": true,
    });
    const one = await okJson<Page>(
      await read(ctx.asLucas, ctx.secret.id, "?q=gabriel&kind=HUMAN"),
    );
    expect(one.data.map((p) => [p.handle, p.hasAccess])).toEqual([
      ["gabriel", false],
    ]);
    const hidden = await read(ctx.asGabriel, ctx.secret.id);
    const missing = await read(ctx.asGabriel, "999999");
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(await hidden.json()).toEqual(await missing.json());
  });

  test("the MCP writes say the same beside their answer, and people_search marks access", async () => {
    const ctx = await secretScene();
    const bot = await agentWithKey(ctx.asLucas, "lucas-bot");
    const token = tokenOf(bot.headers);
    type Answer = Record<string, unknown> & { withoutAccess: Named[] };
    const args = {
      title: "Pelo agente",
      projectId: ctx.secret.id,
      assigneeHandles: ["gabriel"],
      idempotencyKey: "mcp-cria",
    };
    const made = await toolData<Answer>(token, "task_create", args);
    expect(said(made)).toEqual([["gabriel", ["assigned"]]]);
    expect(made.task).not.toHaveProperty("withoutAccess");
    const again = await toolData<Answer>(token, "task_create", args);
    expect(again.withoutAccess).toEqual(made.withoutAccess);
    const updated = await toolData<Answer>(token, "task_update", {
      taskId: ctx.task.id,
      description: "@gabriel",
    });
    expect(said(updated)).toEqual([["gabriel", ["mentioned"]]]);
    expect(updated.changed).not.toHaveProperty("withoutAccess");
    const comment = await toolData<Answer & { created: { id: string } }>(
      token,
      "task_comment",
      { taskId: ctx.task.id, body: "@gabriel" },
    );
    expect(said(comment)).toEqual([["gabriel", ["mentioned"]]]);
    expect(comment.created).not.toHaveProperty("withoutAccess");
    const edited = await toolData<Answer>(token, "comment_update", {
      commentId: comment.created.id,
      body: "@gabriel e @gabriel-agente",
    });
    expect(said(edited)).toEqual([["gabriel-agente", ["mentioned"]]]);
    const onProject = await toolData<Answer>(token, "project_comment", {
      projectId: ctx.secret.id,
      body: "@gabriel",
    });
    expect(said(onProject)).toEqual([["gabriel", ["mentioned"]]]);

    const people = await toolData<{ data: Array<Record<string, unknown>> }>(
      token,
      "people_search",
      { q: "gabriel", kind: "HUMAN", projectId: ctx.secret.id },
    );
    expect(people.data.map((p) => p.hasAccess)).toEqual([false]);
    const plain = await toolData<{ data: object[] }>(token, "people_search", {
      q: "gabriel",
    });
    expect(plain.data[0]).not.toHaveProperty("hasAccess");
    const outsider = await agentWithKey(ctx.asGabriel, "gabriel-bot");
    expect(
      (
        await toolError(tokenOf(outsider.headers), "people_search", {
          projectId: ctx.secret.id,
        })
      ).code,
    ).toBe("not_found");
  });

  test("asking for changes names whom its comment mentions", async () => {
    const ctx = await secretScene();
    const asked = await requestReview(ctx.asLucas, ctx.task.id, {
      approverId: ctx.ana.id.toString(),
    });
    expect(asked.status).toBe(201);
    const { comment } = await okJson<{ comment: WithNamed }>(
      await requestChanges(ctx.asAna, ctx.task.id, {
        comment: "Falta o @gabriel",
      }),
    );
    expect(said(comment)).toEqual([["gabriel", ["mentioned"]]]);
  });

  test("what was refused stays refused: an unknown assignee, and an approver without access", async () => {
    const ctx = await secretScene();
    const unknown = await json(
      `/api/v1/tasks/${ctx.task.id}`,
      "PATCH",
      { addAssigneeIds: ["999999"] },
      ctx.asLucas,
    );
    expect(unknown.status).toBe(422);
    const review = await requestReview(ctx.asLucas, ctx.task.id, {
      approverId: ctx.gabriel.id.toString(),
    });
    expect(review.status).toBe(422);
  });
});
