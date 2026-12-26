import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool, toolData } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  createProject,
  createTask,
  getTask,
  resetTaskFixtures,
  snapshotSeedStatuses,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#1239. task_get and the writes answered what the web app needs: an
// avatarUrl per person (a Google one is about 1,100 characters), the description twice, and every
// write the whole task before and after. An agent pays for each of them in context.

const PICTURE = `https://lh3.googleusercontent.com/a/${"x".repeat(1100)}=s96-c`;
const LONG = `${"Contexto longo da tarefa, com detalhe. ".repeat(40)}`;
const SHORT = "Ligar para o cliente e confirmar a data.";

async function setup() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
    name: "Gabriel",
  });
  await prisma.user.update({
    where: { id: gabriel.id },
    data: { googlePictureUrl: PICTURE },
  });
  const cookie = await sessionCookieFor(gabriel);
  const { token } = await createKeyByCookie(cookie, {
    name: "claude",
    scopes: ["read", "write"],
  });
  const asGabriel = withCookie(cookie);
  const project = await createProject(asGabriel, { title: "Operação" });
  return { gabriel, asGabriel, token, project };
}

function textOf(result: Awaited<ReturnType<typeof callTool>>): string {
  return result.content.find((c) => c.type === "text")?.text ?? "";
}

describeIntegration(
  "MCP answers without what an agent never reads (#1239)",
  () => {
    beforeAll(snapshotSeedStatuses);
    beforeEach(resetTaskFixtures);
    afterAll(resetTaskFixtures);

    test("task_get leaves out the avatars and the plain-text copy of the description, REST keeps them", async () => {
      const { gabriel, asGabriel, token, project } = await setup();
      const task = await createTask(asGabriel, {
        title: "Com dono e responsável",
        projectId: project.id,
        description: `**${SHORT}**`,
        assigneeIds: [String(gabriel.id)],
      });

      const result = await callTool(token, "task_get", { taskId: task.id });
      expect(result.isError).toBeFalsy();
      const read = result.structuredContent as Record<string, unknown>;
      expect(read.description).toBe(`**${SHORT}**`);
      expect("descriptionText" in read).toBe(false);
      expect(textOf(result)).not.toContain("avatarUrl");
      expect(textOf(result)).not.toContain("googleusercontent");

      const rest = (await (await getTask(asGabriel, task.id)).json()) as {
        descriptionText: string;
        assignees: Array<{ avatarUrl: string | null }>;
      };
      expect(rest.descriptionText).toBe(SHORT);
      expect(rest.assignees[0]?.avatarUrl).toContain("googleusercontent");
    });

    test("task_update answers the compact row and only what moved: a priority change never carries the long description", async () => {
      const { gabriel, asGabriel, token, project } = await setup();
      const task = await createTask(asGabriel, {
        title: "Descrição longa",
        projectId: project.id,
        description: LONG,
        assigneeIds: [String(gabriel.id)],
      });

      const result = await callTool(token, "task_update", {
        taskId: task.id,
        priority: 3,
      });
      expect(result.isError).toBeFalsy();
      const answer = result.structuredContent as Record<string, unknown>;
      expect(Object.keys(answer).sort()).toEqual([
        "changed",
        "task",
        "withoutAccess",
      ]);
      expect(answer.changed).toEqual({ priority: { before: 0, after: 3 } });
      const row = answer.task as Record<string, unknown>;
      expect(row.title).toBe("Descrição longa");
      expect(row.priority).toBe(3);
      expect(row.hasDescription).toBe(true);
      expect(textOf(result)).not.toContain("Contexto longo");
      expect(textOf(result)).not.toContain("avatarUrl");
    });

    test("a description edit is told by its lengths, not its text", async () => {
      const { asGabriel, token, project } = await setup();
      const task = await createTask(asGabriel, {
        title: "Reescrita",
        projectId: project.id,
        description: LONG,
      });

      const answer = await toolData<Record<string, unknown>>(
        token,
        "task_update",
        { taskId: task.id, description: `${LONG}Mais um parágrafo.` },
      );
      expect(answer.changed).toEqual({
        description: {
          before: { length: LONG.length },
          after: { length: LONG.length + "Mais um parágrafo.".length },
        },
      });
      expect(JSON.stringify(answer)).not.toContain("Contexto longo");
    });

    test("a list row carries a short description whole and a long one only as hasDescription", async () => {
      const { gabriel, asGabriel, token, project } = await setup();
      const mine = [String(gabriel.id)];
      const short = await createTask(asGabriel, {
        title: "Curta",
        projectId: project.id,
        description: SHORT,
        assigneeIds: mine,
      });
      const long = await createTask(asGabriel, {
        title: "Longa",
        projectId: project.id,
        description: LONG,
        assigneeIds: mine,
      });

      const page = await toolData<{ data: Array<Record<string, unknown>> }>(
        token,
        "views_mine",
        {},
      );
      const shortRow = page.data.find((r) => r.id === short.id);
      const longRow = page.data.find((r) => r.id === long.id);
      expect(shortRow?.description).toBe(SHORT);
      expect(shortRow?.hasDescription).toBe(true);
      expect(longRow?.hasDescription).toBe(true);
      expect(longRow && "description" in longRow).toBe(false);
    });

    test("a short description goes as written, its leading spaces included, since they are markdown", async () => {
      const { gabriel, asGabriel, token, project } = await setup();
      const code = "    - [ ] não é uma caixa, é código";
      const task = await createTask(asGabriel, {
        title: "Bloco de código",
        projectId: project.id,
        description: code,
        assigneeIds: [String(gabriel.id)],
      });
      const page = await toolData<{ data: Array<Record<string, unknown>> }>(
        token,
        "views_mine",
        {},
      );
      expect(page.data.find((r) => r.id === task.id)?.description).toBe(code);
    });

    test("a write between no description and an empty one is told, not answered as a no-op", async () => {
      const { asGabriel, token, project } = await setup();
      const task = await createTask(asGabriel, {
        title: "Sem descrição",
        projectId: project.id,
      });
      const answer = await toolData<{ changed: Record<string, unknown> }>(
        token,
        "task_update",
        { taskId: task.id, description: "" },
      );
      expect(answer.changed).toEqual({
        description: { before: { length: 0 }, after: { length: 0 } },
      });
    });

    test("task_create, task_complete, task_delete and task_restore answer the compact row", async () => {
      const { asGabriel, token, project } = await setup();
      const created = await toolData<{ task: Record<string, unknown> }>(
        token,
        "task_create",
        { title: "Nova", projectId: project.id, description: LONG },
      );
      expect(created.task.title).toBe("Nova");
      expect("description" in created.task).toBe(false);
      expect("links" in created.task).toBe(false);
      const id = created.task.id as string;

      const done = await toolData<Record<string, unknown>>(
        token,
        "task_complete",
        { taskId: id },
      );
      expect((done.task as { isOpen: boolean }).isOpen).toBe(false);
      expect(done.rolled).toBeNull();
      expect(Object.keys(done.changed as object)).toContain("isOpen");

      const deleted = await toolData<Record<string, unknown>>(
        token,
        "task_delete",
        { taskId: id, confirm: true },
      );
      expect(deleted.deleted).toBe(true);
      expect((deleted.task as { id: string }).id).toBe(id);

      const restored = await toolData<Record<string, unknown>>(
        token,
        "task_restore",
        { taskId: id },
      );
      expect(restored.restored).toBe(true);
      expect((restored.task as { title: string }).title).toBe("Nova");
      expect((await getTask(asGabriel, id)).status).toBe(200);
    });

    test("what a task write returns beside the task leaves out the avatars too: the comment of a request for changes", async () => {
      const { gabriel, asGabriel, token, project } = await setup();
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
      });
      await prisma.user.update({
        where: { id: ana.id },
        data: { googlePictureUrl: PICTURE },
      });
      const anaKey = await createKeyByCookie(await sessionCookieFor(ana), {
        name: "claude",
        scopes: ["read", "write"],
      });
      const task = await createTask(asGabriel, {
        title: "Para revisar",
        projectId: project.id,
        assigneeIds: [String(gabriel.id)],
      });
      const asked = await toolData<{ task: { review: { id: string } } }>(
        token,
        "task_review_request",
        { taskId: task.id, approverHandle: "ana" },
      );
      const result = await callTool(
        anaKey.token,
        "task_review_request_changes",
        {
          taskId: task.id,
          reviewId: asked.task.review.id,
          comment: "Falta o anexo.",
        },
      );
      expect(result.isError).toBeFalsy();
      const answer = result.structuredContent as {
        comment: { body: string; author: Record<string, unknown> };
      };
      expect(answer.comment.body).toBe("Falta o anexo.");
      expect(textOf(result)).not.toContain("avatarUrl");
    });

    test("task_comment answers the comment without its author's avatar", async () => {
      const { asGabriel, token, project } = await setup();
      const task = await createTask(asGabriel, {
        title: "Comentada",
        projectId: project.id,
      });
      const result = await callTool(token, "task_comment", {
        taskId: task.id,
        body: "Feito.",
      });
      expect(result.isError).toBeFalsy();
      const { created } = result.structuredContent as {
        created: { body: string; author: Record<string, unknown> };
      };
      expect(created.body).toBe("Feito.");
      expect(created.author.handle).toBeDefined();
      expect(textOf(result)).not.toContain("avatarUrl");
    });
  },
);
