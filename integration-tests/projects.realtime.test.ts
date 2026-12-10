import { afterAll, beforeAll, expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";
import { callTool } from "./helpers/mcp";
import {
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import { createProject, inboxOf } from "./helpers/tasks";

// NOTE: fazer-ai/projects#59 end to end, in the pattern of `tasks.realtime.test.ts`: real sockets on
// the real app receive `projects.changed` after the project write committed, and a socket whose
// user cannot see a private project never hears of it. `Bun.serve` needs Bun's own Response, and
// the `{ headers }` option of the WebSocket constructor is Bun's, so both are restored for this
// file only.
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

interface ProjectsChanged {
  type: "projects.changed";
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
  const events: ProjectsChanged[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data)) as { type: string };
    if (data.type === "projects.changed") {
      events.push(data as ProjectsChanged);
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
    match: (event: ProjectsChanged) => boolean,
  ): Promise<ProjectsChanged> => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const found = events.find(match);
      if (found) return found;
      await Promise.race([
        new Promise<void>((resolve) => waiters.push(resolve)),
        Bun.sleep(100),
      ]);
    }
    throw new Error("no matching projects.changed within 5s");
  };
  const of = (projectId: string) =>
    events.filter((event) => event.projectId === projectId);
  return { ws, opened, next, events, of };
}

async function people() {
  const gabriel = await createHuman({
    email: "gabriel@example.com",
    handle: "gabriel",
  });
  const maria = await createHuman({
    email: "maria@example.com",
    handle: "maria",
  });
  const outra = await createHuman({
    email: "outra@example.com",
    handle: "outra",
  });
  const admin = await createHuman({
    email: "admin@example.com",
    handle: "admin",
    role: "ADMIN",
  });
  const cookies = {
    gabriel: await sessionCookieFor(gabriel),
    maria: await sessionCookieFor(maria),
    outra: await sessionCookieFor(outra),
    admin: await sessionCookieFor(admin),
  };
  return { gabriel, maria, outra, admin, cookies };
}

describeIntegration("projects realtime", () => {
  test("another user's socket hears every structural write on a public project: create, rename, move, archive, unarchive, merge and delete", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const outra = subscribe(cookies.outra);
    await outra.opened;
    try {
      const parent = await createProject(asGabriel, { title: "Pai" });
      const created = await outra.next((e) => e.projectId === parent.id);
      expect(created).toEqual({
        type: "projects.changed",
        projectId: parent.id,
        action: "created",
      });
      const child = await createProject(asGabriel, { title: "Filho" });
      await outra.next((e) => e.projectId === child.id);

      const renamed = await json(
        `/api/v1/projects/${child.id}`,
        "PATCH",
        { title: "Filho renomeado" },
        asGabriel,
      );
      expect(renamed.status).toBe(200);
      await outra.next(
        (e) => e.projectId === child.id && e.action === "updated",
      );

      const moved = await json(
        `/api/v1/projects/${child.id}/move`,
        "POST",
        { parentId: parent.id },
        asGabriel,
      );
      expect(moved.status).toBe(200);
      await outra.next((e) => e.projectId === child.id && e.action === "moved");

      for (const verb of ["archive", "unarchive"] as const) {
        const res = await json(
          `/api/v1/projects/${child.id}/${verb}`,
          "POST",
          {},
          asGabriel,
        );
        expect(res.status).toBe(200);
        await outra.next(
          (e) => e.projectId === child.id && e.action === `${verb}d`,
        );
      }

      const target = await createProject(asGabriel, { title: "Destino" });
      const childBefore = outra.of(child.id).length;
      const merged = await json(
        `/api/v1/projects/${parent.id}/merge`,
        "POST",
        { intoId: target.id },
        asGabriel,
      );
      expect(merged.status).toBe(200);
      await outra.next(
        (e) => e.projectId === parent.id && e.action === "merged",
      );
      await outra.next(
        (e) => e.projectId === target.id && e.action === "updated",
      );
      // NOTE: the child the merge re-parented under the target.
      await outra.next(
        (e) =>
          e.projectId === child.id &&
          e.action === "moved" &&
          outra.of(child.id).indexOf(e) >= childBefore,
      );

      const lone = await createProject(asGabriel, { title: "Sozinho" });
      await outra.next((e) => e.projectId === lone.id);
      const deleted = await json(
        `/api/v1/projects/${lone.id}`,
        "DELETE",
        {},
        asGabriel,
      );
      expect(deleted.status).toBe(200);
      await outra.next(
        (e) => e.projectId === lone.id && e.action === "deleted",
      );
    } finally {
      outra.ws.close(1000, "test");
    }
  });

  test("a private project is heard by its owner, its members and an admin, never by anyone else, and whoever loses access hears it go", async () => {
    const { maria, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const sockets = {
      gabriel: subscribe(cookies.gabriel),
      maria: subscribe(cookies.maria),
      outra: subscribe(cookies.outra),
      admin: subscribe(cookies.admin),
    };
    await Promise.all(Object.values(sockets).map((socket) => socket.opened));
    // NOTE: the socket delivers in publish order, so once a later public project's event is in,
    // anything published about the private one before it would be in too.
    const marker = async (title: string) => {
      const project = await createProject(asGabriel, { title });
      await Promise.all(
        Object.values(sockets).map((socket) =>
          socket.next((e) => e.projectId === project.id),
        ),
      );
    };
    try {
      const secret = await createProject(asGabriel, {
        title: "Segredo",
        isPrivate: true,
        memberIds: [maria.id.toString()],
      });
      for (const who of ["gabriel", "maria", "admin"] as const) {
        await sockets[who].next(
          (e) => e.projectId === secret.id && e.action === "created",
        );
      }

      const renamed = await json(
        `/api/v1/projects/${secret.id}`,
        "PATCH",
        { title: "Segredo 2" },
        asGabriel,
      );
      expect(renamed.status).toBe(200);
      await sockets.maria.next(
        (e) => e.projectId === secret.id && e.action === "updated",
      );
      await marker("Marcador 1");
      expect(sockets.outra.of(secret.id)).toEqual([]);

      // NOTE: Maria is taken off: she has to hear it, or the project stays in her tree.
      const removed = await json(
        `/api/v1/projects/${secret.id}`,
        "PATCH",
        { removeMemberIds: [maria.id.toString()] },
        asGabriel,
      );
      expect(removed.status).toBe(200);
      await sockets.maria.next(
        (e) =>
          e.projectId === secret.id &&
          e.action === "updated" &&
          sockets.maria.of(secret.id).length === 3,
      );
      const archived = await json(
        `/api/v1/projects/${secret.id}/archive`,
        "POST",
        {},
        asGabriel,
      );
      expect(archived.status).toBe(200);
      await sockets.admin.next(
        (e) => e.projectId === secret.id && e.action === "archived",
      );
      await marker("Marcador 2");
      expect(sockets.maria.of(secret.id).map((e) => e.action)).toEqual([
        "created",
        "updated",
        "updated",
      ]);
      expect(sockets.outra.of(secret.id)).toEqual([]);

      // NOTE: made public, it is everyone's news.
      const opened = await json(
        `/api/v1/projects/${secret.id}`,
        "PATCH",
        { isPrivate: false },
        asGabriel,
      );
      expect(opened.status).toBe(200);
      await sockets.outra.next(
        (e) => e.projectId === secret.id && e.action === "updated",
      );
    } finally {
      for (const socket of Object.values(sockets)) socket.ws.close(1000, "t");
    }
  });

  // NOTE: Codex r2 on #140. A private project that changes parent changes the breadcrumb of the
  // public projects below it, for readers who cannot see it: each of those hears about its own
  // project, and never about the private one.
  // NOTE: fazer-ai/projects#204. A child of a private project inherits it, so the projects below
  // are seen through their own people: a child restricted to `outra`, and a grandchild inheriting it.
  test("a private project that moves or merges away announces the projects below it to whoever sees them, and never itself", async () => {
    const { outra: outraUser, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const outra = subscribe(cookies.outra);
    await outra.opened;
    try {
      const a = await createProject(asGabriel, { title: "A" });
      const b = await createProject(asGabriel, { title: "B" });
      const secret = await createProject(asGabriel, {
        title: "Segredo",
        isPrivate: true,
        parentId: a.id,
      });
      const child = await createProject(asGabriel, {
        title: "Filho restrito",
        parentId: secret.id,
        isPrivate: true,
        memberIds: [outraUser.id.toString()],
      });
      const grandchild = await createProject(asGabriel, {
        title: "Neto herdado",
        parentId: child.id,
      });
      await outra.next((e) => e.projectId === grandchild.id);
      const before = outra.events.length;

      const moved = await json(
        `/api/v1/projects/${secret.id}/move`,
        "POST",
        { parentId: b.id },
        asGabriel,
      );
      expect(moved.status).toBe(200);
      for (const id of [child.id, grandchild.id]) {
        await outra.next(
          (e) =>
            e.projectId === id &&
            e.action === "moved" &&
            outra.events.indexOf(e) >= before,
        );
      }

      // NOTE: merged away, its restricted child goes under the target and the grandchild's path with it.
      const target = await createProject(asGabriel, { title: "Destino" });
      await outra.next((e) => e.projectId === target.id);
      const beforeMerge = outra.events.length;
      const merged = await json(
        `/api/v1/projects/${secret.id}/merge`,
        "POST",
        { intoId: target.id },
        asGabriel,
      );
      expect(merged.status).toBe(200);
      await outra.next(
        (e) =>
          e.projectId === grandchild.id &&
          outra.events.indexOf(e) >= beforeMerge,
      );
      expect(outra.of(secret.id)).toEqual([]);
    } finally {
      outra.ws.close(1000, "test");
    }
  });

  // NOTE: fazer-ai/projects#204. A move into a private branch hides an inheriting project from the
  // people who saw it until then: they are told it moved (so their tree drops it), which only the
  // audience from before the write can reach.
  test("an inheriting project moved into a private branch is announced to who saw it before", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const outra = subscribe(cookies.outra);
    await outra.opened;
    try {
      const open = await createProject(asGabriel, { title: "Aberto" });
      const closed = await createProject(asGabriel, {
        title: "Fechado",
        isPrivate: true,
      });
      const p = await createProject(asGabriel, {
        title: "Herdeiro",
        parentId: open.id,
      });
      await outra.next((e) => e.projectId === p.id);
      const before = outra.events.length;
      const moved = await json(
        `/api/v1/projects/${p.id}/move`,
        "POST",
        { parentId: closed.id },
        asGabriel,
      );
      expect(moved.status).toBe(200);
      await outra.next(
        (e) =>
          e.projectId === p.id &&
          e.action === "moved" &&
          outra.events.indexOf(e) >= before,
      );
    } finally {
      outra.ws.close(1000, "test");
    }
  });

  // NOTE: Codex r1 on #140. The admins are read when the write runs, not kept as a topic joined on
  // open: an admin demoted while their socket is open stops hearing private projects at once.
  test("an admin demoted with their socket open stops hearing private projects", async () => {
    const { admin, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const chefe = await createHuman({
      email: "chefe@example.com",
      handle: "chefe",
      role: "ADMIN",
    });
    const asChefe = withCookie(await sessionCookieFor(chefe));
    const socket = subscribe(cookies.admin);
    await socket.opened;
    try {
      const secret = await createProject(asGabriel, {
        title: "Segredo",
        isPrivate: true,
      });
      await socket.next((e) => e.projectId === secret.id);

      const demoted = await json(
        `/api/admin/users/${admin.id}/role`,
        "PATCH",
        { role: "USER" },
        asChefe,
      );
      expect(demoted.status).toBe(200);
      const renamed = await json(
        `/api/v1/projects/${secret.id}`,
        "PATCH",
        { title: "Segredo 2" },
        asGabriel,
      );
      expect(renamed.status).toBe(200);
      const marker = await createProject(asGabriel, { title: "Marcador" });
      await socket.next((e) => e.projectId === marker.id);
      expect(socket.of(secret.id).map((e) => e.action)).toEqual(["created"]);
    } finally {
      socket.ws.close(1000, "test");
    }
  });

  test("someone's personal project is theirs alone: not even an admin hears of it", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const inbox = await inboxOf(asGabriel);
    const gabriel = subscribe(cookies.gabriel);
    const admin = subscribe(cookies.admin);
    await Promise.all([gabriel.opened, admin.opened]);
    try {
      const renamed = await json(
        `/api/v1/projects/${inbox}`,
        "PATCH",
        { title: "Meu" },
        asGabriel,
      );
      expect(renamed.status).toBe(200);
      await gabriel.next((e) => e.projectId === inbox);
      const marker = await createProject(asGabriel, { title: "Marcador" });
      await admin.next((e) => e.projectId === marker.id);
      expect(admin.of(inbox)).toEqual([]);
    } finally {
      gabriel.ws.close(1000, "test");
      admin.ws.close(1000, "test");
    }
  });

  test("a replayed write announces nothing, a no-op announces nothing, and the tab's own origin comes back on the event", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const outra = subscribe(cookies.outra);
    await outra.opened;
    try {
      const keyed = { ...asGabriel, "Idempotency-Key": "prt-1" };
      const first = await json(
        "/api/v1/projects",
        "POST",
        { title: "Uma vez" },
        keyed,
      );
      expect(first.status).toBe(201);
      const once = (await first.json()) as { id: string };
      await outra.next((e) => e.projectId === once.id);
      const replay = await json(
        "/api/v1/projects",
        "POST",
        { title: "Uma vez" },
        keyed,
      );
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      const noop = await json(
        `/api/v1/projects/${once.id}`,
        "PATCH",
        { title: "Uma vez" },
        asGabriel,
      );
      expect(noop.status).toBe(200);
      const fromTab = await createProject(
        { ...asGabriel, "X-Live-Origin": "tab-7" },
        { title: "Da aba" },
      );
      const echoed = await outra.next((e) => e.projectId === fromTab.id);
      expect(echoed.origin).toBe("tab-7");
      expect(outra.of(once.id)).toHaveLength(1);
      expect(outra.of(once.id)[0]?.origin).toBeUndefined();
    } finally {
      outra.ws.close(1000, "test");
    }
  });

  test("a project created by an agent over MCP reaches the sockets too", async () => {
    const { cookies } = await people();
    const { token } = await createKeyByCookie(cookies.gabriel, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    const outra = subscribe(cookies.outra);
    await outra.opened;
    try {
      const result = await callTool(token, "project_create", {
        title: "Do agente",
      });
      expect(result.isError).toBeFalsy();
      const created = (result.structuredContent as { created: { id: string } })
        .created;
      await outra.next(
        (e) => e.projectId === created.id && e.action === "created",
      );
    } finally {
      outra.ws.close(1000, "test");
    }
  });
});
