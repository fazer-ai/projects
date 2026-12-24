import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { realtimeConfig } from "@/api/lib/realtime";
import { describeIntegration } from "@/tests/utils/integration-db";
import {
  createHuman,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createProject, createTask } from "./helpers/tasks";

// NOTE: The realtime contract of issue #6 end to end, in the pattern of docs/realtime.md: a real
// socket on the real app, subscribed by the server on open, receives `tasks.changed` after the
// write that caused it committed. `Bun.serve` needs Bun's own Response, and the `{ headers }`
// option of the WebSocket constructor is Bun's, so both are restored for this file only.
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
let served: { idleTimeout?: number; maxPayloadLength?: number } | undefined;

beforeAll(() => {
  (globalThis as { Response: typeof Response }).Response = BunResponse;
  const serve = spyOn(Bun, "serve");
  const listening = app.listen(0) as unknown as ListeningApp;
  served = (
    serve.mock.calls[0]?.[0] as unknown as
      | { websocket?: typeof served }
      | undefined
  )?.websocket;
  serve.mockRestore();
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
  return { ws, opened, next, events };
}

describeIntegration("tasks realtime", () => {
  // NOTE: fazer-ai/projects#1400. Elysia ignores these limits on the `.ws()` route. Without them Bun
  // pings a quiet socket only at 104 s, and a proxy that drops a silent connection at 60 s makes every
  // quiet tab reconnect each minute.
  test("the server Bun starts carries the app's WebSocket limits", () => {
    expect(served?.idleTimeout).toBe(realtimeConfig.idleTimeoutSec);
    expect(served?.idleTimeout).toBeLessThanOrEqual(60);
    expect(served?.maxPayloadLength).toBe(realtimeConfig.maxPayloadBytes);
  });

  test("a WebSocket subscriber receives tasks.changed with action created after POST /tasks, and updated after a PATCH", async () => {
    const gabriel = await createHuman({
      email: "gabriel@example.com",
      handle: "gabriel",
    });
    const cookie = await sessionCookieFor(gabriel);
    const asGabriel = withCookie(cookie);
    const socket = subscribe(cookie);
    await socket.opened;
    try {
      const project = await createProject(asGabriel, { title: "P" });
      const task = await createTask(asGabriel, {
        title: "ao vivo",
        projectId: project.id,
      });
      const created = await socket.next(
        (e) => e.taskId === task.id && e.action === "created",
      );
      expect(created).toEqual({
        type: "tasks.changed",
        taskId: task.id,
        projectId: project.id,
        action: "created",
      });

      const { json } = await import("./helpers/principals");
      const res = await json(
        `/api/v1/tasks/${task.id}`,
        "PATCH",
        { title: "mudou" },
        asGabriel,
      );
      expect(res.status).toBe(200);
      await socket.next((e) => e.taskId === task.id && e.action === "updated");
      // NOTE: a patch that changes nothing publishes nothing. The socket delivers in publish order,
      // and the no-op answered before the marker (another task) was even sent, so once the
      // marker's event is in, anything the no-op published would be in too.
      const other = await createTask(asGabriel, {
        title: "marcador",
        projectId: project.id,
      });
      await socket.next((e) => e.taskId === other.id && e.action === "created");
      const before = socket.events.length;
      const noop = await json(
        `/api/v1/tasks/${task.id}`,
        "PATCH",
        { title: "mudou" },
        asGabriel,
      );
      expect(noop.status).toBe(200);
      const marker = await json(
        `/api/v1/tasks/${other.id}`,
        "PATCH",
        { title: "marcado" },
        asGabriel,
      );
      expect(marker.status).toBe(200);
      await socket.next(
        (e) => e.taskId === other.id && socket.events.indexOf(e) >= before,
      );
      expect(socket.events.slice(before).map((e) => e.taskId)).toEqual([
        other.id,
      ]);

      // NOTE: a replayed create changed nothing, so it announces nothing either.
      const keyed = { ...asGabriel, "Idempotency-Key": "rt-1" };
      const body = { title: "uma vez", projectId: project.id };
      const first = await json("/api/v1/tasks", "POST", body, keyed);
      expect(first.status).toBe(201);
      const once = (await first.json()) as { id: string };
      await socket.next((e) => e.taskId === once.id && e.action === "created");
      const afterFirst = socket.events.length;
      const replay = await json("/api/v1/tasks", "POST", body, keyed);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      const probe = await json(
        `/api/v1/tasks/${task.id}`,
        "PATCH",
        { title: "sonda" },
        asGabriel,
      );
      expect(probe.status).toBe(200);
      await socket.next(
        (e) => e.taskId === task.id && socket.events.indexOf(e) >= afterFirst,
      );
      expect(socket.events.slice(afterFirst).map((e) => e.taskId)).toEqual([
        task.id,
      ]);

      // NOTE: the tab that made a write finds its own `X-Live-Origin` on the event (#102); a
      // request without one, like every write above, publishes no origin at all.
      expect(socket.events.some((e) => e.origin !== undefined)).toBe(false);
      const fromTab = await json(
        `/api/v1/tasks/${task.id}`,
        "PATCH",
        { title: "da aba" },
        { ...asGabriel, "X-Live-Origin": "tab-1" },
      );
      expect(fromTab.status).toBe(200);
      await socket.next((e) => e.taskId === task.id && e.origin === "tab-1");
    } finally {
      socket.ws.close(1000, "test");
    }
  });
});
