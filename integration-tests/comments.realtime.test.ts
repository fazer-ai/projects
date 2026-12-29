import { afterAll, beforeAll, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  deleteComment,
  follow,
  patchComment,
  postProjectComment,
  postTaskComment,
  reactTo,
  unfollow,
  unreact,
} from "./helpers/collaboration";
import { callTool } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createProject, createTask } from "./helpers/tasks";

// NOTE: fazer-ai/projects#313 end to end, in the pattern of `tasks.realtime.test.ts`: a comment
// written on a task, edited or deleted, by anyone and over any route, is announced to the task's
// audience as `tasks.changed` with the action `comments`, after its commit, so a panel open
// elsewhere rereads it within one live round. Before, a comment published nothing at all.
const app = (await import("@/app")).default;
const { setPublisher } = await import(
  "@/api/features/realtime/realtime.service"
);
const { BunWebSocket, BunResponse } = globalThis;
const happyResponse = globalThis.Response;

interface ListeningApp {
  server: {
    port: number;
    publish(topic: string, data: string): unknown;
    stop(force: boolean): void;
  };
}
let server: ListeningApp["server"] | null = null;

beforeAll(() => {
  (globalThis as { Response: typeof Response }).Response = BunResponse;
  const listening = app.listen(0) as unknown as ListeningApp;
  server = listening.server;
  if (!server?.port) throw new Error("Failed to start test server");
  const bound = server;
  setPublisher((topic, data) => bound.publish(topic, data));
});

afterAll(() => {
  setPublisher(() => undefined);
  server?.stop(true);
  (globalThis as { Response: typeof Response }).Response = happyResponse;
});

interface TasksChanged {
  type: "tasks.changed";
  taskId: string;
  projectId: string;
  action: string;
  origin?: string;
}

function subscribe(cookie: string) {
  const WS = BunWebSocket as unknown as new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => WebSocket;
  const ws = new WS(`ws://localhost:${server?.port}/api/realtime/echo`, {
    headers: { Cookie: cookie },
  });
  const events: TasksChanged[] = [];
  const projectEvents: { projectId: string; action: string }[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data)) as { type: string };
    if (data.type === "tasks.changed") {
      events.push(data as TasksChanged);
      for (const wake of waiters.splice(0)) wake();
    }
    if (data.type === "projects.changed") {
      const { projectId, action } = data as unknown as {
        projectId: string;
        action: string;
      };
      projectEvents.push({ projectId, action });
    }
  });
  const opened = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("WebSocket did not open within 5s")),
      5_000,
    );
    ws.addEventListener("open", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  const next = async (
    match: (event: TasksChanged) => boolean,
  ): Promise<TasksChanged> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const found = events.find(match);
      if (found) return found;
      await Promise.race([
        new Promise<void>((resolve) => waiters.push(resolve)),
        Bun.sleep(100),
      ]);
    }
    throw new Error("no matching tasks.changed within 5s");
  };
  const ofTask = (taskId: string) =>
    events.filter((event) => event.taskId === taskId);
  return { ws, opened, next, events, projectEvents, ofTask };
}

type Socket = ReturnType<typeof subscribe>;

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const lucas = await createHuman({
    email: "lucas@example.com",
    handle: "lucas",
  });
  const outra = await createHuman({
    email: "outra@example.com",
    handle: "outra",
  });
  return {
    gabriel,
    lucas,
    outra,
    cookies: {
      gabriel: await sessionCookieFor(gabriel),
      lucas: await sessionCookieFor(lucas),
      outra: await sessionCookieFor(outra),
    },
  };
}

// NOTE: the socket delivers in publish order, so once a later task's event is in, anything
// published before it would be in too.
async function marker(
  asWriter: Record<string, string>,
  projectId: string,
  sockets: Socket[],
) {
  const task = await createTask(asWriter, { title: "Marcador", projectId });
  await Promise.all(
    sockets.map((socket) => socket.next((e) => e.taskId === task.id)),
  );
}

const commentsOf = (taskId: string, projectId: string): TasksChanged => ({
  type: "tasks.changed",
  taskId,
  projectId,
  action: "comments",
});

describeIntegration("comments realtime", () => {
  // NOTE: the issue's measurement: a second client comments on a task, and the reader with the task
  // open hears it with no unrelated write after it.
  test("a comment another client posts, edits and deletes reaches a reader of the task, once per write, after its commit", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const asLucas = withCookie(cookies.lucas);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "Comentada",
      projectId: project.id,
    });
    const reader = subscribe(cookies.gabriel);
    await reader.opened;
    try {
      const posted = await postTaskComment(asLucas, task.id, {
        body: "de outro cliente",
      });
      expect(posted.status).toBe(201);
      const { id } = (await posted.json()) as { id: string };
      await reader.next((e) => e.taskId === task.id);
      expect(reader.ofTask(task.id)).toEqual([commentsOf(task.id, project.id)]);

      expect(
        (await patchComment(asLucas, id, { body: "editado" })).status,
      ).toBe(200);
      expect((await deleteComment(asLucas, id)).status).toBe(200);
      await marker(asGabriel, project.id, [reader]);
      expect(reader.ofTask(task.id)).toEqual(
        Array.from({ length: 3 }, () => commentsOf(task.id, project.id)),
      );
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  // NOTE: fazer-ai/projects#1564. A project's thread reads its list again with its comments.
  test("a follower of a project's thread added or removed reaches a reader of the project, and a repeat announces nothing", async () => {
    const { lucas, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const project = await createProject(asGabriel, { title: "Time" });
    const reader = subscribe(cookies.lucas);
    await reader.opened;
    try {
      const id = lucas.id.toString();
      const path = `/api/v1/projects/${project.id}`;
      for (const [route, method] of [
        [`${path}/subscribers/${id}`, "PUT"],
        [`${path}/subscribers/${id}`, "PUT"],
        [`${path}/subscribers/${id}`, "DELETE"],
        [`${path}/subscribers/${id}`, "DELETE"],
        [`${path}/subscription`, "PUT"],
        [`${path}/subscription`, "DELETE"],
      ] as const)
        expect((await json(route, method, {}, asGabriel)).status).toBe(200);
      await marker(asGabriel, project.id, [reader]);
      expect(
        reader.projectEvents.filter((event) => event.action === "comments"),
      ).toEqual(
        Array.from({ length: 4 }, () => ({
          projectId: project.id,
          action: "comments",
        })),
      );
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  // NOTE: fazer-ai/projects#736. Who follows the task is on its panel too.
  test("a follower added or removed reaches a reader of the task, and a repeat announces nothing", async () => {
    const { lucas, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "Seguida",
      projectId: project.id,
    });
    const reader = subscribe(cookies.lucas);
    await reader.opened;
    try {
      const id = lucas.id.toString();
      for (const write of [follow, follow, unfollow, unfollow])
        expect((await write(asGabriel, task.id, id)).status).toBe(200);
      await marker(asGabriel, project.id, [reader]);
      expect(reader.ofTask(task.id).map((event) => event.action)).toEqual([
        "subscribers",
        "subscribers",
      ]);
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  // NOTE: fazer-ai/projects#407 made a project's thread live: its comments and reactions go out as
  // `projects.changed` with the action `comments`, never as a task's event.
  test("an edit that keeps the body and a replay announce nothing; a project's comment is a projects.changed", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const asLucas = withCookie(cookies.lucas);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "Comentada",
      projectId: project.id,
    });
    const reader = subscribe(cookies.gabriel);
    await reader.opened;
    try {
      const keyed = { ...asLucas, "Idempotency-Key": "comment-rt-1" };
      const first = await postTaskComment(keyed, task.id, { body: "uma vez" });
      expect(first.status).toBe(201);
      const { id } = (await first.json()) as { id: string };
      const replay = await postTaskComment(keyed, task.id, { body: "uma vez" });
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(
        (await patchComment(asLucas, id, { body: "uma vez" })).status,
      ).toBe(200);
      expect(
        (await postProjectComment(asLucas, project.id, { body: "no projeto" }))
          .status,
      ).toBe(201);
      await marker(asGabriel, project.id, [reader]);
      expect(reader.ofTask(task.id)).toEqual([commentsOf(task.id, project.id)]);
      expect(
        reader.events
          .filter((e) => e.action === "comments")
          .map((e) => e.taskId),
      ).toEqual([task.id]);
      expect(
        reader.projectEvents.filter((e) => e.action === "comments"),
      ).toEqual([{ projectId: project.id, action: "comments" }]);
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  test("the tab that commented finds its own origin on the event; an agent's comment over MCP is heard too", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "Comentada",
      projectId: project.id,
    });
    const { token } = await createKeyByCookie(cookies.lucas, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    const reader = subscribe(cookies.gabriel);
    await reader.opened;
    try {
      const fromTab = await postTaskComment(
        { ...asGabriel, "X-Live-Origin": "tab-1" },
        task.id,
        { body: "da aba" },
      );
      expect(fromTab.status).toBe(201);
      await reader.next(
        (e) =>
          e.taskId === task.id &&
          e.action === "comments" &&
          e.origin === "tab-1",
      );
      const before = reader.ofTask(task.id).length;
      const result = await callTool(token, "task_comment", {
        taskId: task.id,
        body: "do agente",
      });
      expect(result.isError).toBeFalsy();
      await reader.next(
        (e) => e.taskId === task.id && reader.ofTask(task.id).length > before,
      );
      expect(reader.ofTask(task.id).slice(before)).toEqual([
        commentsOf(task.id, project.id),
      ]);
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  // NOTE: comment_update and comment_delete (fazer-ai/projects#265) write through the same service
  // as PATCH and DELETE, so an agent's edit or deletion is heard like a person's.
  test("an agent's edit and deletion of a comment over MCP are heard, once each", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "Comentada",
      projectId: project.id,
    });
    const { token } = await createKeyByCookie(cookies.lucas, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    const created = await callTool(token, "task_comment", {
      taskId: task.id,
      body: "do agente",
    });
    expect(created.isError).toBeFalsy();
    const { id } = (created.structuredContent as { created: { id: string } })
      .created;
    const reader = subscribe(cookies.gabriel);
    await reader.opened;
    try {
      const edited = await callTool(token, "comment_update", {
        commentId: id,
        body: "editado pelo agente",
      });
      expect(edited.isError).toBeFalsy();
      const deleted = await callTool(token, "comment_delete", {
        commentId: id,
      });
      expect(deleted.isError).toBeFalsy();
      await marker(asGabriel, project.id, [reader]);
      expect(reader.ofTask(task.id)).toEqual(
        Array.from({ length: 2 }, () => commentsOf(task.id, project.id)),
      );
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  test("a comment on a task of a private project is heard by its members, never by anyone else", async () => {
    const { lucas, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [lucas.id.toString()],
    });
    const task = await createTask(asGabriel, {
      title: "Secreta",
      projectId: secret.id,
    });
    const member = subscribe(cookies.gabriel);
    const outsider = subscribe(cookies.outra);
    await Promise.all([member.opened, outsider.opened]);
    try {
      const posted = await postTaskComment(withCookie(cookies.lucas), task.id, {
        body: "só para o time",
      });
      expect(posted.status).toBe(201);
      await member.next((e) => e.taskId === task.id);
      await marker(asGabriel, open.id, [member, outsider]);
      expect(member.ofTask(task.id)).toEqual([commentsOf(task.id, secret.id)]);
      expect(outsider.ofTask(task.id)).toEqual([]);
    } finally {
      member.ws.close(1000, "test");
      outsider.ws.close(1000, "test");
    }
  });

  // NOTE: asking for changes on a review writes a comment in the task's thread, and the write already
  // announces `updated` for the task, which every reader answers with a reread of every view, the
  // panel's comments included. A `comments` event on top would only cost a second reread.
  test("asking for changes on a review announces the task's own `updated`, and no `comments` on top", async () => {
    const { gabriel, lucas, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const asLucas = withCookie(cookies.lucas);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asLucas, {
      title: "Revisada",
      projectId: project.id,
      assigneeIds: [lucas.id.toString()],
    });
    const asked = await json(
      `/api/v1/tasks/${task.id}/review`,
      "POST",
      { approverId: gabriel.id.toString() },
      asLucas,
    );
    expect(asked.status).toBe(201);
    const { task: inReview } = (await asked.json()) as {
      task: { review: { id: string } };
    };
    const reader = subscribe(cookies.lucas);
    await reader.opened;
    try {
      const changes = await json(
        `/api/v1/tasks/${task.id}/review/request-changes`,
        "POST",
        { reviewId: inReview.review.id, comment: "falta o anexo" },
        asGabriel,
      );
      expect(changes.status).toBe(200);
      await marker(asGabriel, project.id, [reader]);
      expect(reader.ofTask(task.id).map((e) => e.action)).toEqual(["updated"]);
    } finally {
      reader.ws.close(1000, "test");
    }
  });
  test("a reaction is announced like the comment it is on, once per change, and a repeat announces nothing", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const asLucas = withCookie(cookies.lucas);
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      title: "Reagida",
      projectId: project.id,
    });
    const onTask = (await (
      await postTaskComment(asGabriel, task.id, { body: "na tarefa" })
    ).json()) as { id: string };
    const onProject = (await (
      await postProjectComment(asGabriel, project.id, { body: "no projeto" })
    ).json()) as { id: string };
    const reader = subscribe(cookies.gabriel);
    await reader.opened;
    try {
      expect((await reactTo(asLucas, onTask.id, "👍")).status).toBe(200);
      expect((await reactTo(asLucas, onTask.id, "👍")).status).toBe(200);
      expect((await unreact(asLucas, onTask.id, "👍")).status).toBe(200);
      expect((await reactTo(asLucas, onProject.id, "🎉")).status).toBe(200);
      await marker(asGabriel, project.id, [reader]);
      expect(reader.ofTask(task.id)).toEqual([
        commentsOf(task.id, project.id),
        commentsOf(task.id, project.id),
      ]);
      expect(
        reader.projectEvents.filter((e) => e.action === "comments"),
      ).toEqual([{ projectId: project.id, action: "comments" }]);
    } finally {
      reader.ws.close(1000, "test");
    }
  });
});
