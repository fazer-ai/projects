import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { WS_CLOSE } from "@/api/lib/realtime";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { callTool } from "./helpers/mcp";
import {
  dropOtherOrganizations,
  openOrganization,
} from "./helpers/organizations";
import {
  createHuman,
  createKeyByCookie,
  json,
  sessionCookieFor,
  withCookie,
} from "./helpers/principals";
import {
  completeTask,
  createLabel,
  createProject,
  createTask,
  deleteTask,
  inboxOf,
  moveTask,
  patchTask,
  reopenTask,
} from "./helpers/tasks";

// NOTE: fazer-ai/projects#141 end to end, in the pattern of `projects.realtime.test.ts`: a task in a
// private or personal project is announced only to sockets whose user can see that project (its
// owner, its members and, for a private one, whoever is an owner or admin of its organization when the
// write runs, fazer-ai/projects#646), by the rule
// `projects.changed` follows since #140. A task in a public project is still everyone's news.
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

function subscribe(cookie: string, org?: string) {
  const WS = BunWebSocket as unknown as new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => WebSocket;
  const query =
    org === undefined ? "" : `?org=${encodeURIComponent(org)}&org_id=`;
  const ws = new WS(
    `ws://localhost:${server?.port}/api/realtime/echo${query}`,
    {
      headers: { Cookie: cookie },
    },
  );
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
  const ofProject = (projectId: string) =>
    events.filter((event) => event.projectId === projectId);
  return { ws, opened, next, events, ofTask, ofProject };
}

type Socket = ReturnType<typeof subscribe>;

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

async function openAll<K extends string>(
  cookies: Record<K, string>,
): Promise<Record<K, Socket>> {
  const sockets = Object.fromEntries(
    Object.entries<string>(cookies).map(([who, cookie]) => [
      who,
      subscribe(cookie),
    ]),
  ) as Record<K, Socket>;
  await Promise.all(
    Object.values<Socket>(sockets).map((socket) => socket.opened),
  );
  return sockets;
}

function closeAll(sockets: Record<string, Socket>) {
  for (const socket of Object.values(sockets)) socket.ws.close(1000, "test");
}

// NOTE: the socket delivers in publish order, so once a later task in a public project is in on
// every socket, anything published before it would be in too.
async function marker(
  asWriter: Record<string, string>,
  projectId: string,
  sockets: Record<string, Socket>,
) {
  const task = await createTask(asWriter, { title: "Marcador", projectId });
  await Promise.all(
    Object.values(sockets).map((socket) =>
      socket.next((e) => e.taskId === task.id),
    ),
  );
}

describeIntegration("tasks realtime audience", () => {
  // NOTE: whatever way a test leaves, organization 2 goes with it, or the next file that snapshots
  // the statuses would take organization 2's along.
  afterEach(() => dropOtherOrganizations());

  test("a task in a private project is heard by its owner, its members and an admin through every write, never by anyone else", async () => {
    const { maria, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [maria.id.toString()],
    });
    const sockets = await openAll(cookies);
    try {
      const task = await createTask(asGabriel, {
        title: "Tarefa secreta",
        projectId: secret.id,
      });
      expect(
        (await patchTask(asGabriel, task.id, { title: "Renomeada" })).status,
      ).toBe(200);
      expect((await completeTask(asGabriel, task.id)).status).toBe(200);
      expect((await reopenTask(asGabriel, task.id)).status).toBe(200);
      expect((await deleteTask(asGabriel, task.id)).status).toBe(200);
      for (const who of ["gabriel", "maria", "admin"] as const) {
        await sockets[who].next(
          (e) => e.taskId === task.id && e.action === "deleted",
        );
        expect(sockets[who].ofTask(task.id)).toEqual(
          ["created", "updated", "completed", "reopened", "deleted"].map(
            (action) => ({
              type: "tasks.changed",
              taskId: task.id,
              projectId: secret.id,
              action,
            }),
          ),
        );
      }
      await marker(asGabriel, open.id, sockets);
      expect(sockets.outra.ofTask(task.id)).toEqual([]);
      expect(sockets.outra.ofProject(secret.id)).toEqual([]);
    } finally {
      closeAll(sockets);
    }
  });

  test("a task in someone's personal project is theirs alone: not even an admin hears of it", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const inbox = await inboxOf(asGabriel);
    const open = await createProject(asGabriel, { title: "Aberto" });
    const sockets = await openAll({
      gabriel: cookies.gabriel,
      admin: cookies.admin,
      outra: cookies.outra,
    });
    try {
      const task = await createTask(asGabriel, {
        title: "Minha",
        projectId: inbox,
      });
      await sockets.gabriel.next((e) => e.taskId === task.id);
      await marker(asGabriel, open.id, sockets);
      expect(sockets.admin.ofProject(inbox)).toEqual([]);
      expect(sockets.outra.ofProject(inbox)).toEqual([]);
    } finally {
      closeAll(sockets);
    }
  });

  test("a move is heard by the readers of both projects, and nobody is told of a project they cannot see", async () => {
    const { gabriel, maria, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
      memberIds: [maria.id.toString()],
    });
    // NOTE: only Gabriel (and the admin) can see this one; Maria is a member of the first alone.
    const other = await createProject(asGabriel, {
      title: "Outro segredo",
      isPrivate: true,
      memberIds: [gabriel.id.toString()],
    });
    const sockets = await openAll(cookies);
    try {
      // NOTE: public -> private. The private project's readers hear it by its id; everyone else
      // hears that the task left the public project, and never the private id.
      const task = await createTask(asGabriel, {
        title: "Viajante",
        projectId: open.id,
      });
      expect((await moveTask(asGabriel, task.id, secret.id)).status).toBe(200);
      await sockets.outra.next(
        (e) => e.taskId === task.id && e.action === "moved",
      );
      expect(
        sockets.outra.ofTask(task.id).filter((e) => e.action === "moved"),
      ).toEqual([
        {
          type: "tasks.changed",
          taskId: task.id,
          projectId: open.id,
          action: "moved",
        },
      ]);
      for (const who of ["gabriel", "maria", "admin"] as const) {
        await sockets[who].next(
          (e) => e.taskId === task.id && e.action === "moved",
        );
      }
      // NOTE: the public project the task left is announced on the topic every socket joins, so
      // its readers hear that one too; it names a project everyone can see.
      await marker(asGabriel, open.id, sockets);
      for (const who of ["gabriel", "maria", "admin"] as const) {
        expect(
          sockets[who]
            .ofTask(task.id)
            .filter((e) => e.action === "moved")
            .map((e) => e.projectId)
            .sort(),
        ).toEqual([open.id, secret.id].sort());
      }

      // NOTE: private -> private with another audience. Maria can see only the project the task
      // left, so she hears it named by that one.
      expect((await moveTask(asGabriel, task.id, other.id)).status).toBe(200);
      await sockets.maria.next(
        (e) => e.taskId === task.id && e.projectId === secret.id,
      );
      await sockets.gabriel.next(
        (e) => e.taskId === task.id && e.projectId === other.id,
      );
      await marker(asGabriel, open.id, sockets);
      expect(sockets.maria.ofProject(other.id)).toEqual([]);
      expect(
        sockets.gabriel.ofTask(task.id).filter((e) => e.projectId === secret.id)
          .length,
      ).toBe(1);

      // NOTE: private -> public: everyone hears it by the public id, and the readers of the
      // private project it left are not told again under that one.
      expect((await moveTask(asGabriel, task.id, open.id)).status).toBe(200);
      await sockets.outra.next(
        (e) =>
          e.taskId === task.id &&
          e.projectId === open.id &&
          sockets.outra.ofTask(task.id).length === 3,
      );
      await marker(asGabriel, open.id, sockets);
      expect(sockets.outra.ofProject(secret.id)).toEqual([]);
      expect(sockets.outra.ofProject(other.id)).toEqual([]);
      expect(
        sockets.gabriel.ofTask(task.id).filter((e) => e.projectId === other.id),
      ).toHaveLength(1);
    } finally {
      closeAll(sockets);
    }
  });

  test("a replayed write and a refused one announce nothing", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const asOutra = withCookie(cookies.outra);
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const sockets = await openAll({
      gabriel: cookies.gabriel,
      outra: cookies.outra,
    });
    try {
      const keyed = { ...asGabriel, "Idempotency-Key": "aud-1" };
      const first = await json(
        "/api/v1/tasks",
        "POST",
        { title: "Uma vez", projectId: secret.id },
        keyed,
      );
      expect(first.status).toBe(201);
      const once = (await first.json()) as { id: string };
      const replay = await json(
        "/api/v1/tasks",
        "POST",
        { title: "Uma vez", projectId: secret.id },
        keyed,
      );
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      // NOTE: Outra cannot see the task, so her PATCH is refused and changes nothing.
      expect(
        (await patchTask(asOutra, once.id, { title: "Dela" })).status,
      ).toBe(404);
      await marker(asGabriel, open.id, sockets);
      expect(sockets.gabriel.ofTask(once.id).map((e) => e.action)).toEqual([
        "created",
      ]);
      expect(sockets.outra.ofTask(once.id)).toEqual([]);
    } finally {
      closeAll(sockets);
    }
  });

  test("an admin demoted with their socket open stops hearing tasks of private projects", async () => {
    const { admin, cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const chefe = await createHuman({
      email: "chefe@example.com",
      handle: "chefe",
      role: "ADMIN",
    });
    const asChefe = withCookie(await sessionCookieFor(chefe));
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const sockets = await openAll({ admin: cookies.admin });
    try {
      const before = await createTask(asGabriel, {
        title: "Antes",
        projectId: secret.id,
      });
      await sockets.admin.next((e) => e.taskId === before.id);
      const demoted = await json(
        `/api/admin/users/${admin.id}/role`,
        "PATCH",
        { role: "USER" },
        asChefe,
      );
      expect(demoted.status).toBe(200);
      const after = await createTask(asGabriel, {
        title: "Depois",
        projectId: secret.id,
      });
      await marker(asGabriel, open.id, sockets);
      expect(sockets.admin.ofTask(after.id)).toEqual([]);
    } finally {
      closeAll(sockets);
    }
  });

  // NOTE: fazer-ai/projects#646, docs/organizations.md section 10: a socket listens in the
  // organization its URL names, organization 1 when it names none, and only for a member of it.
  test("a socket opened in another organization hears nothing of this one, and one opened where the person is no member is closed", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    await openOrganization(2n, "org-b");
    const bia = await createHuman({ email: "bia@example.com", handle: "bia" });
    await prisma.organizationMember.deleteMany({ where: { userId: bia.id } });
    await prisma.organizationMember.create({
      data: { orgId: 2n, userId: bia.id, role: "owner" },
    });
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const biaCookie = await sessionCookieFor(bia);
    const outside = subscribe(biaCookie);
    const closed = await new Promise<number>((resolve) =>
      outside.ws.addEventListener("close", (event) =>
        resolve((event as CloseEvent).code),
      ),
    );
    expect(closed).toBe(WS_CLOSE.ORGANIZATION_LOST);
    const inB = subscribe(biaCookie, "org-b");
    await inB.opened;
    const sockets = await openAll({
      admin: cookies.admin,
      outra: cookies.outra,
    });
    try {
      const task = await createTask(asGabriel, {
        title: "Tarefa secreta",
        projectId: secret.id,
      });
      await sockets.admin.next((e) => e.taskId === task.id);
      await marker(asGabriel, open.id, sockets);
      expect(sockets.outra.ofTask(task.id)).toEqual([]);
      expect(inB.events).toEqual([]);
    } finally {
      closeAll(sockets);
      inB.ws.close(1000, "test");
    }
  });

  test("a deleted label and an agent's write over MCP follow the same rule", async () => {
    const { cookies } = await people();
    const asGabriel = withCookie(cookies.gabriel);
    const open = await createProject(asGabriel, { title: "Aberto" });
    const secret = await createProject(asGabriel, {
      title: "Segredo",
      isPrivate: true,
    });
    const { token } = await createKeyByCookie(cookies.gabriel, {
      name: "mcp",
      scopes: ["read", "write"],
    });
    const label = await createLabel(asGabriel, { title: "Etiqueta" });
    const tagged = await createTask(asGabriel, {
      title: "Etiquetada",
      projectId: secret.id,
      labelIds: [label.id],
    });
    const sockets = await openAll({
      gabriel: cookies.gabriel,
      outra: cookies.outra,
    });
    try {
      const removed = await json(
        `/api/v1/labels/${label.id}`,
        "DELETE",
        undefined,
        asGabriel,
      );
      expect(removed.status).toBe(200);
      await sockets.gabriel.next(
        (e) => e.taskId === tagged.id && e.action === "updated",
      );
      const result = await callTool(token, "task_create", {
        title: "Do agente",
        projectId: secret.id,
      });
      expect(result.isError).toBeFalsy();
      await sockets.gabriel.next(
        (e) => e.projectId === secret.id && e.action === "created",
      );
      await marker(asGabriel, open.id, sockets);
      expect(sockets.outra.ofProject(secret.id)).toEqual([]);
    } finally {
      closeAll(sockets);
    }
  });
});
