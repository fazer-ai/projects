import { afterAll, beforeAll, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { deleteLink, postLink } from "./helpers/collaboration";
import { callTool } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createProject, createTask } from "./helpers/tasks";

// NOTE: fazer-ai/projects#317 end to end, in the pattern of `comments.realtime.test.ts`: a link made
// or removed between two tasks, by anyone and over any route, is announced as `tasks.changed` with
// the action `links` for each of its ends, each to its own task's audience, after the commit, so a
// panel or a Gantt open elsewhere rereads it within one live round. Before, a link published
// nothing at all.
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
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data)) as { type: string };
    if (data.type === "tasks.changed") {
      events.push(data as TasksChanged);
      for (const wake of waiters.splice(0)) wake();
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
  return { ws, opened, next, events, ofTask };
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

const linksOf = (taskId: string, projectId: string): TasksChanged => ({
  type: "tasks.changed",
  taskId,
  projectId,
  action: "links",
});

describeIntegration("links realtime", () => {
  // NOTE: the issue's measurement: a second client links two tasks and then removes the link, and a
  // reader of both hears each end once per write, with no unrelated write after it.
  test("a link another client makes and removes reaches a reader of both tasks, each end once per write, after its commit", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const asLucas = withCookie(cookies.lucas);
    const project = await createProject(asGabriel, { title: "Time" });
    const other = await createProject(asGabriel, { title: "Outro" });
    const a = await createTask(asGabriel, {
      title: "A",
      projectId: project.id,
    });
    const b = await createTask(asGabriel, { title: "B", projectId: other.id });
    const reader = subscribe(cookies.gabriel);
    await reader.opened;
    try {
      const made = await postLink(asLucas, a.id, {
        kind: "BLOCKS",
        toTaskId: b.id,
      });
      expect(made.status).toBe(201);
      const { id } = (await made.json()) as { id: string };
      await reader.next((e) => e.taskId === b.id);
      await reader.next((e) => e.taskId === a.id);
      expect(reader.ofTask(a.id)).toEqual([linksOf(a.id, project.id)]);
      expect(reader.ofTask(b.id)).toEqual([linksOf(b.id, other.id)]);

      expect((await deleteLink(asLucas, b.id, id)).status).toBe(200);
      await marker(asGabriel, project.id, [reader]);
      expect(reader.ofTask(a.id)).toEqual([
        linksOf(a.id, project.id),
        linksOf(a.id, project.id),
      ]);
      expect(reader.ofTask(b.id)).toEqual([
        linksOf(b.id, other.id),
        linksOf(b.id, other.id),
      ]);
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  test("a link that already existed, a replay and a refused link announce nothing", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const asLucas = withCookie(cookies.lucas);
    const project = await createProject(asGabriel, { title: "Time" });
    const a = await createTask(asGabriel, {
      title: "A",
      projectId: project.id,
    });
    const b = await createTask(asGabriel, {
      title: "B",
      projectId: project.id,
    });
    const keyed = { ...asLucas, "Idempotency-Key": "link-rt-1" };
    const first = await postLink(keyed, a.id, {
      kind: "SUBTASK_OF",
      toTaskId: b.id,
    });
    expect(first.status).toBe(201);
    const reader = subscribe(cookies.gabriel);
    await reader.opened;
    try {
      const replay = await postLink(keyed, a.id, {
        kind: "SUBTASK_OF",
        toTaskId: b.id,
      });
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      // NOTE: the same link in its inverse spelling already exists.
      const again = await postLink(asLucas, b.id, {
        kind: "PARENT_OF",
        toTaskId: a.id,
      });
      expect(again.status).toBe(200);
      // NOTE: closes a SUBTASK_OF cycle.
      const cycle = await postLink(asLucas, b.id, {
        kind: "SUBTASK_OF",
        toTaskId: a.id,
      });
      expect(cycle.status).toBe(422);
      await marker(asGabriel, project.id, [reader]);
      expect(reader.events.filter((e) => e.action === "links")).toEqual([]);
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  test("the tab that linked finds its own origin on the event; an agent's link over MCP is heard too", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const project = await createProject(asGabriel, { title: "Time" });
    const a = await createTask(asGabriel, {
      title: "A",
      projectId: project.id,
    });
    const b = await createTask(asGabriel, {
      title: "B",
      projectId: project.id,
    });
    const c = await createTask(asGabriel, {
      title: "C",
      projectId: project.id,
    });
    const { token } = await createKeyByCookie(cookies.lucas, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    const reader = subscribe(cookies.gabriel);
    await reader.opened;
    try {
      const fromTab = await postLink(
        { ...asGabriel, "X-Live-Origin": "tab-1" },
        a.id,
        { kind: "RELATED", toTaskId: b.id },
      );
      expect(fromTab.status).toBe(201);
      await reader.next(
        (e) =>
          e.taskId === b.id && e.action === "links" && e.origin === "tab-1",
      );
      const result = await callTool(token, "task_link", {
        taskId: a.id,
        kind: "BLOCKS",
        toTaskId: c.id,
      });
      expect(result.isError).toBeFalsy();
      await reader.next((e) => e.taskId === c.id);
      await marker(asGabriel, project.id, [reader]);
      expect(reader.ofTask(c.id)).toEqual([linksOf(c.id, project.id)]);
      expect(reader.ofTask(a.id).filter((e) => e.origin === undefined)).toEqual(
        [linksOf(a.id, project.id)],
      );
    } finally {
      reader.ws.close(1000, "test");
    }
  });

  // NOTE: each end is told to its own task's audience: a reader who sees one end hears about that
  // task, and never the id of the other one.
  test("a link to a task of a private project is heard about that end only by its members", async () => {
    const { lucas, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [lucas.id.toString()],
    });
    const visible = await createTask(asGabriel, {
      title: "Aberta",
      projectId: open.id,
    });
    const hidden = await createTask(asGabriel, {
      title: "Secreta",
      projectId: secret.id,
    });
    const member = subscribe(cookies.gabriel);
    const outsider = subscribe(cookies.outra);
    await Promise.all([member.opened, outsider.opened]);
    try {
      const made = await postLink(withCookie(cookies.lucas), visible.id, {
        kind: "RELATED",
        toTaskId: hidden.id,
      });
      expect(made.status).toBe(201);
      await member.next((e) => e.taskId === hidden.id);
      await marker(asGabriel, open.id, [member, outsider]);
      expect(member.ofTask(hidden.id)).toEqual([linksOf(hidden.id, secret.id)]);
      expect(member.ofTask(visible.id)).toEqual([linksOf(visible.id, open.id)]);
      expect(outsider.ofTask(visible.id)).toEqual([
        linksOf(visible.id, open.id),
      ]);
      expect(outsider.events.some((e) => e.taskId === hidden.id)).toBe(false);
      expect(outsider.events.some((e) => e.projectId === secret.id)).toBe(
        false,
      );
    } finally {
      member.ws.close(1000, "test");
      outsider.ws.close(1000, "test");
    }
  });
});
