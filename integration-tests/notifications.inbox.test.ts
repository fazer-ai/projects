import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { runTickOnce } from "@/api/features/core/jobs/jobs.runtime";
import { runPlanner } from "@/api/features/core/jobs/jobs.service";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import { registerAppJobs } from "@/api/jobs";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { people, postTaskComment } from "./helpers/collaboration";
import { toolData, toolError } from "./helpers/mcp";
import { api, createKeyByCookie, json } from "./helpers/principals";
import { createProject, createTask, okJson } from "./helpers/tasks";

// NOTE: Criterion 2 of fazer-ai/projects#88, on the API side: the unread count moves live (a real
// socket receives `notifications.changed` the moment the dispatcher writes a notification, and when
// another tab reads one), reading one and "mark all read" do what they say, and REST and MCP answer
// the same list. The screen half (the bell, opening an item) is in the unit suite.

const app = (await import("@/app")).default;
const { setPublisher } = await import(
  "@/api/features/realtime/realtime.service"
);
const { BunWebSocket, BunResponse } = globalThis;
const happyResponse = globalThis.Response;

interface ListeningServer {
  port: number;
  publish(topic: string, data: string): unknown;
  stop(force: boolean): void;
}
let server: ListeningServer | null = null;

beforeAll(() => {
  registerAppJobs();
  (globalThis as { Response: typeof Response }).Response = BunResponse;
  const listening = app.listen(0) as unknown as { server: ListeningServer };
  server = listening.server;
  const bound = server;
  setPublisher((topic, data) => bound.publish(topic, data));
});

afterAll(() => {
  setPublisher(() => undefined);
  server?.stop(true);
  (globalThis as { Response: typeof Response }).Response = happyResponse;
});

function socketOf(cookie: string) {
  const WS = BunWebSocket as unknown as new (
    url: string,
    options?: { headers?: Record<string, string> },
  ) => WebSocket;
  const ws = new WS(`ws://localhost:${server?.port}/api/realtime/echo`, {
    headers: { Cookie: cookie },
  });
  let count = 0;
  const events: Array<{ type: string; created?: string[] }> = [];
  ws.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data)) as {
      type: string;
      created?: string[];
    };
    if (data.type === "notifications.changed") {
      count += 1;
      events.push(data);
    }
  });
  const opened = new Promise<void>((resolve) =>
    ws.addEventListener("open", () => resolve()),
  );
  const waitFor = async (atLeast: number) => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (count >= atLeast) return count;
      await Bun.sleep(20);
    }
    throw new Error(`expected ${atLeast} notifications.changed, got ${count}`);
  };
  return { ws, opened, waitFor, count: () => count, events };
}

interface Page {
  data: Array<{
    id: string;
    kind: string;
    path: string | null;
    readAt: string | null;
    task: { id: string; title: string } | null;
    actor: { handle: string } | null;
    excerpt: string | null;
  }>;
  total: number;
  unread: number;
  kindUnread?: number;
}

const list = async (headers: Record<string, string>, query = "") =>
  okJson<Page>(await api(`/api/v1/notifications${query}`, { headers }));
const unread = async (headers: Record<string, string>) =>
  (
    await okJson<{ unread: number }>(
      await api("/api/v1/notifications/counts", { headers }),
    )
  ).unread;

describeIntegration("the notification Inbox", () => {
  beforeEach(async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });

  test("the count arrives live, reading one lowers it, mark all read zeroes it, and every tab hears it", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    const cookie = asLucas.Cookie as string;
    const socket = socketOf(cookie);
    await socket.opened;
    try {
      const project = await createProject(asGabriel, { title: "Time" });
      const task = await createTask(asGabriel, {
        projectId: project.id,
        title: "Revisar",
        assigneeIds: [lucas.id.toString()],
      });
      expect(await unread(asLucas)).toBe(0);
      await dispatchPending(new Date());
      await socket.waitFor(1);
      expect(await unread(asLucas)).toBe(1);

      const res = await postTaskComment(asAna, task.id, {
        body: "@lucas olha isso",
      });
      expect(res.status).toBe(201);
      await dispatchPending(new Date());
      await socket.waitFor(2);
      const page = await list(asLucas);
      expect(page.unread).toBe(2);
      expect(page.data.map((n) => n.kind)).toEqual(["mention", "assignment"]);
      expect(page.data[0]).toEqual(
        expect.objectContaining({
          // NOTE: fazer-ai/projects#340: a mention lands on its comment.
          path: expect.stringMatching(new RegExp(`^/t/${task.id}#c-\\d+$`)),
          task: expect.objectContaining({ id: task.id, title: "Revisar" }),
          actor: expect.objectContaining({ handle: "ana" }),
          excerpt: "@lucas olha isso",
          readAt: null,
        }),
      );

      // NOTE: Opening an item marks that one read.
      const opened = page.data[0]?.id as string;
      const read = await okJson<{ updated: number; unread: number }>(
        await json(
          "/api/v1/notifications/read",
          "POST",
          { ids: [opened] },
          asLucas,
        ),
      );
      expect(read).toEqual({ updated: 1, unread: 1 });
      await socket.waitFor(3);
      expect(await unread(asLucas)).toBe(1);
      expect(
        (await list(asLucas, "?unread=true")).data.map((n) => n.id),
      ).not.toContain(opened);

      const all = await okJson<{ updated: number; unread: number }>(
        await json(
          "/api/v1/notifications/read",
          "POST",
          { all: true },
          asLucas,
        ),
      );
      expect(all).toEqual({ updated: 1, unread: 0 });
      expect(await unread(asLucas)).toBe(0);
      // NOTE: Idempotent: nothing left to read changes nothing.
      expect(
        await okJson<unknown>(
          await json(
            "/api/v1/notifications/read",
            "POST",
            { all: true },
            asLucas,
          ),
        ),
      ).toEqual({ updated: 0, unread: 0 });
    } finally {
      socket.ws.close(1000, "test");
    }
  });

  // NOTE: fazer-ai/projects#186: the event names the web notifications a commit created, which is
  // what a tab in the background raises an OS notification for; a read creates nothing and says so.
  test("notifications.changed names what the commit created, and a read names nothing", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const socket = socketOf(asLucas.Cookie as string);
    await socket.opened;
    try {
      const project = await createProject(asGabriel, { title: "Avisos" });
      await createTask(asGabriel, {
        projectId: project.id,
        title: "Conferir",
        assigneeIds: [lucas.id.toString()],
      });
      await dispatchPending(new Date());
      await socket.waitFor(1);
      const page = await list(asLucas);
      expect(socket.events[0]).toEqual({
        type: "notifications.changed",
        created: [page.data[0]?.id as string],
      });
      await okJson<unknown>(
        await json(
          "/api/v1/notifications/read",
          "POST",
          { all: true },
          asLucas,
        ),
      );
      await socket.waitFor(2);
      expect(socket.events[1]).toEqual({ type: "notifications.changed" });
    } finally {
      socket.ws.close(1000, "test");
    }
  });

  test("archiving takes a notification out of the list, filters by kind and unread work, and nobody reads another person's", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      projectId: project.id,
      title: "Relatório",
      assigneeIds: [lucas.id.toString()],
    });
    await postTaskComment(asAna, task.id, { body: "@lucas veja" });
    await dispatchPending(new Date());
    const page = await list(asLucas);
    expect(page.total).toBe(2);
    expect(
      (await list(asLucas, "?kind=assignment")).data.map((n) => n.kind),
    ).toEqual(["assignment"]);
    expect(
      (await api("/api/v1/notifications?kind=nope", { headers: asLucas }))
        .status,
    ).toBe(422);

    const [first] = page.data;
    // NOTE: Gabriel cannot read or archive Lucas's notification: the id is ignored. (Gabriel has
    // one of his own: Ana commented on his task.)
    expect(
      await okJson<unknown>(
        await json(
          "/api/v1/notifications/archive",
          "POST",
          { ids: [first?.id] },
          asGabriel,
        ),
      ),
    ).toEqual({ updated: 0, unread: 1 });
    expect((await list(asLucas)).total).toBe(2);
    const archived = await okJson<{ updated: number; unread: number }>(
      await json(
        "/api/v1/notifications/archive",
        "POST",
        { ids: [first?.id] },
        asLucas,
      ),
    );
    expect(archived).toEqual({ updated: 1, unread: 1 });
    expect((await list(asLucas)).data.map((n) => n.id)).not.toContain(
      first?.id,
    );
    expect(
      (await list(asLucas, "?archived=true")).data.map((n) => n.id),
    ).toEqual([first?.id as string]);
    // NOTE: it was unread, and archiving is the last word on it.
    expect(
      (
        await prisma.notification.findUniqueOrThrow({
          where: { id: BigInt(first?.id as string) },
        })
      ).readAt,
    ).not.toBeNull();
  });

  // NOTE: fazer-ai/projects#1408. The way back from read: the count and the filter follow, the row
  // keeps its place, the tabs are told and no notification is created or delivered again.
  test("a read notification goes back to unread in its place, over REST and MCP, never an archived one nor another person's", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    for (const title of ["um", "dois", "três"]) {
      await createTask(asGabriel, {
        projectId: project.id,
        title,
        assigneeIds: [lucas.id.toString()],
      });
    }
    await dispatchPending(new Date());
    const post = async (path: string, body: unknown, who = asLucas) =>
      okJson<{ updated: number; unread: number }>(
        await json(`/api/v1/notifications/${path}`, "POST", body, who),
      );
    const order = (await list(asLucas)).data.map((n) => n.id);
    const [newest, middle, oldest] = order as [string, string, string];
    await post("read", { all: true });
    const rows = await prisma.notification.count();
    const socket = socketOf(asLucas.Cookie as string);
    await socket.opened;
    try {
      expect(await post("unread", { ids: [middle] })).toEqual({
        updated: 1,
        unread: 1,
      });
      await socket.waitFor(1);
      expect(socket.events[0]).toEqual({ type: "notifications.changed" });
    } finally {
      socket.ws.close(1000, "test");
    }
    expect((await list(asLucas)).data.map((n) => n.id)).toEqual(order);
    expect((await list(asLucas, "?unread=true")).data.map((n) => n.id)).toEqual(
      [middle],
    );
    expect(await unread(asLucas)).toBe(1);
    expect(await post("unread", { ids: [middle] })).toEqual({
      updated: 0,
      unread: 1,
    });
    await dispatchPending(new Date());
    expect(await prisma.notification.count()).toBe(rows);

    await post("archive", { ids: [oldest] });
    expect(await post("unread", { ids: [oldest] })).toEqual({
      updated: 0,
      unread: 1,
    });
    expect((await post("unread", { ids: [newest] }, asGabriel)).updated).toBe(
      0,
    );
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    expect(
      await toolData<unknown>(key.token, "notifications_unread", {
        ids: [newest, oldest],
      }),
    ).toEqual({ updated: 1, unread: 2 });
    expect(await post("read", { ids: [middle] })).toEqual({
      updated: 1,
      unread: 1,
    });
    for (const body of [{}, { ids: [] }, { all: true }]) {
      expect(
        (await json("/api/v1/notifications/unread", "POST", body, asLucas))
          .status,
      ).toBe(422);
    }
  });

  // NOTE: fazer-ai/projects#186, Codex r5 on #189: a tab reads the notifications a
  // `notifications.changed` named by id, not by an offset another tab can shift.
  test("ids keeps only those of the caller's notifications, and a malformed or oversized list is a 422", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const task = await createTask(asGabriel, {
      projectId: project.id,
      title: "Relatório",
      assigneeIds: [lucas.id.toString()],
    });
    await postTaskComment(asAna, task.id, { body: "@lucas veja" });
    await dispatchPending(new Date());
    const all = (await list(asLucas)).data.map((n) => n.id);
    expect(all).toHaveLength(2);
    const [newest, oldest] = all as [string, string];
    expect(
      (await list(asLucas, `?ids=${oldest}`)).data.map((n) => n.id),
    ).toEqual([oldest]);
    expect(
      (
        await list(
          asLucas,
          `?unread=true&ids=${oldest},${newest},99999999999999999999`,
        )
      ).data.map((n) => n.id),
    ).toEqual([newest, oldest]);
    // NOTE: not the caller's: Gabriel asking for Lucas's ids gets none of them.
    expect((await list(asGabriel, `?ids=${oldest},${newest}`)).data).toEqual(
      [],
    );
    for (const bad of [
      "abc",
      `${oldest},`,
      Array.from({ length: 201 }, (_, i) => String(i + 1)).join(","),
    ]) {
      expect(
        (
          await api(`/api/v1/notifications?ids=${encodeURIComponent(bad)}`, {
            headers: asLucas,
          })
        ).status,
      ).toBe(422);
    }
  });

  test("REST and MCP answer the same list for the same person, and the MCP read marks through the same ledger", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    for (const title of ["um", "dois", "três"]) {
      await createTask(asGabriel, {
        projectId: project.id,
        title,
        assigneeIds: [lucas.id.toString()],
      });
    }
    await dispatchPending(new Date());
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    const rest = await list(asLucas, "?limit=2");
    const mcp = await toolData(key.token, "notifications_list", { limit: 2 });
    expect(mcp).toEqual(rest as unknown as Record<string, unknown>);

    const target = rest.data[0]?.id as string;
    expect(
      await toolData<unknown>(key.token, "notifications_read", {
        ids: [target],
      }),
    ).toEqual({ updated: 1, unread: 2 });
    expect(await unread(asLucas)).toBe(2);
    expect((await toolError(key.token, "notifications_read", {})).code).toBe(
      "invalid_arguments",
    );
  });

  // NOTE: Codex r1 on fazer-ai/projects#92: the Inbox shows only what the reading credential can
  // see now. An ADMIN person's session sees other people's private projects (the `admin` scope), so
  // a notification about one can exist; their agent's key without `admin` must not read its title,
  // project or excerpt, count it, or mark it read, over REST or MCP.
  test("the Inbox hides what the reading credential cannot see: an ADMIN's key without the admin scope misses private projects", async () => {
    const { admin, asAdmin, asGabriel } = await people();
    const hidden = await createProject(asGabriel, {
      title: "Diretoria",
      isPrivate: true,
    });
    const secret = await createTask(asGabriel, {
      projectId: hidden.id,
      title: "Demissões",
    });
    const open = await createProject(asGabriel, { title: "Time" });
    const visible = await createTask(asGabriel, {
      projectId: open.id,
      title: "Planejamento",
    });
    const row = (
      dedupeKey: string,
      entityType: "TASK" | "PROJECT" | null,
      entityId: string | null,
      title: string,
    ) => ({
      orgId: 1n,
      userId: admin.id,
      channel: "WEB" as const,
      kind: "mention" as const,
      dedupeKey,
      entityType,
      entityId: entityId === null ? null : BigInt(entityId),
      payload: {
        ...(entityId === null ? {} : { task: { id: entityId, title } }),
        excerpt: title,
      },
    });
    await prisma.notification.createMany({
      data: [
        row("test:secret-task", "TASK", secret.id, "Demissões"),
        row("test:secret-project", "PROJECT", hidden.id, "Diretoria"),
        row("test:visible", "TASK", visible.id, "Planejamento"),
        row("test:no-entity", null, null, "Agenda"),
      ],
    });

    // NOTE: The session carries the admin scope: all four.
    expect((await list(asAdmin)).total).toBe(4);
    expect(await unread(asAdmin)).toBe(4);

    const key = await createKeyByCookie(asAdmin.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    const bearer = { Authorization: `Bearer ${key.token}` };
    const rest = await list(bearer);
    expect(rest.total).toBe(2);
    expect(rest.unread).toBe(2);
    expect(rest.data.map((n) => n.excerpt).sort()).toEqual([
      "Agenda",
      "Planejamento",
    ]);
    expect(JSON.stringify(rest)).not.toContain("Demissões");
    expect(JSON.stringify(rest)).not.toContain("Diretoria");
    expect(await unread(bearer)).toBe(2);
    expect(
      await toolData<unknown>(key.token, "notifications_list", {}),
    ).toEqual(rest);

    // NOTE: Nor can the key touch them: mark all read and an explicit id skip the hidden rows.
    const all = await okJson<{ updated: number; unread: number }>(
      await json("/api/v1/notifications/read", "POST", { all: true }, bearer),
    );
    expect(all).toEqual({ updated: 2, unread: 0 });
    const secretRow = await prisma.notification.findUniqueOrThrow({
      where: { dedupeKey: "test:secret-task" },
    });
    expect(
      await toolData<unknown>(key.token, "notifications_read", {
        ids: [secretRow.id.toString()],
      }),
    ).toEqual({ updated: 0, unread: 0 });
    expect(
      await okJson<unknown>(
        await json(
          "/api/v1/notifications/archive",
          "POST",
          { ids: [secretRow.id.toString()] },
          bearer,
        ),
      ),
    ).toEqual({ updated: 0, unread: 0 });
    expect(
      (
        await prisma.notification.findUniqueOrThrow({
          where: { id: secretRow.id },
        })
      ).readAt,
    ).toBeNull();
    expect(await unread(asAdmin)).toBe(2);
  });

  test("the dispatcher runs as a self-rescheduling job the planner creates", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    await createTask(asGabriel, {
      projectId: project.id,
      title: "pelo job",
      assigneeIds: [lucas.id.toString()],
    });
    const t0 = new Date();
    await runPlanner({ now: t0 });
    const summary = await runTickOnce({ now: t0 });
    expect(summary.rescheduled).toBeGreaterThanOrEqual(1);
    expect(await unread(asLucas)).toBe(1);
    const job = await prisma.job.findUnique({
      where: {
        kind_dedupeKey: {
          kind: "notifications_dispatch",
          dedupeKey: "dispatch",
        },
      },
    });
    expect(job?.status).toBe("PENDING");
    expect(job?.runAt.getTime()).toBe(t0.getTime() + 1000);
  });

  // NOTE: fazer-ai/projects#228. Filtered to one kind, the Inbox said "Unread (12)" next to two rows,
  // and "Mark all read" marked every kind, the ones the filter hid included. The list now answers
  // the unread count of the kinds asked for (`kindUnread`), next to the whole one, and marking all
  // can be narrowed to kinds, over REST and MCP.
  test("filtered by kind, the unread count and mark all read follow the filter, over REST and MCP", async () => {
    const { lucas, asGabriel, asAna, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    for (const title of ["um", "dois"]) {
      const task = await createTask(asGabriel, {
        projectId: project.id,
        title,
        assigneeIds: [lucas.id.toString()],
      });
      await postTaskComment(asAna, task.id, { body: "@lucas veja" });
    }
    await dispatchPending(new Date());
    expect(await unread(asLucas)).toBe(4);

    const mentions = await list(asLucas, "?kind=mention");
    expect(mentions.total).toBe(2);
    expect(mentions.unread).toBe(4);
    expect(mentions.kindUnread).toBe(2);
    expect((await list(asLucas)).kindUnread).toBe(4);

    const marked = await okJson<{ updated: number; unread: number }>(
      await json(
        "/api/v1/notifications/read",
        "POST",
        { all: true, kinds: ["mention"] },
        asLucas,
      ),
    );
    expect(marked).toEqual({ updated: 2, unread: 2 });
    expect(
      (await list(asLucas, "?unread=true")).data.map((n) => n.kind),
    ).toEqual(["assignment", "assignment"]);
    expect(
      (
        await json(
          "/api/v1/notifications/read",
          "POST",
          { all: true, kinds: ["nope"] },
          asLucas,
        )
      ).status,
    ).toBe(422);

    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read", "write"],
    });
    const viaMcp = await toolData<unknown>(key.token, "notifications_list", {
      kinds: ["assignment"],
    });
    expect(viaMcp).toEqual(await list(asLucas, "?kind=assignment"));
    expect((viaMcp as Page).kindUnread).toBe(2);
    const [first] = (await list(asLucas, "?kind=assignment")).data;
    await postTaskComment(asAna, first?.task?.id as string, {
      body: "@lucas mais uma",
    });
    await dispatchPending(new Date());
    expect(await unread(asLucas)).toBe(3);
    expect(
      await toolData<unknown>(key.token, "notifications_read", {
        all: true,
        kinds: ["assignment"],
      }),
    ).toEqual({ updated: 2, unread: 1 });
    expect(
      (await list(asLucas, "?unread=true")).data.map((n) => n.kind),
    ).toEqual(["mention"]);
  });

  // NOTE: fazer-ai/projects#228. A task in the trash cannot be opened (its panel is a 404), yet its
  // notifications kept the bell lit and were marked by "Mark all read". They are left out like any
  // other entity the reader cannot open: not listed, not counted, not marked.
  test("a notification about a task in the trash is not listed, counted or marked", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    const kept = await createTask(asGabriel, {
      projectId: project.id,
      title: "fica",
      assigneeIds: [lucas.id.toString()],
    });
    const trashed = await createTask(asGabriel, {
      projectId: project.id,
      title: "lixeira",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatchPending(new Date());
    expect(await unread(asLucas)).toBe(2);

    expect(
      (await json(`/api/v1/tasks/${trashed.id}`, "DELETE", {}, asGabriel))
        .status,
    ).toBe(200);
    expect(
      (await api(`/api/v1/tasks/${trashed.id}`, { headers: asLucas })).status,
    ).toBe(404);

    expect(await unread(asLucas)).toBe(1);
    const page = await list(asLucas);
    expect(page.data.map((n) => n.task?.id)).toEqual([kept.id]);
    expect(page.unread).toBe(1);
    expect(
      await okJson<unknown>(
        await json(
          "/api/v1/notifications/read",
          "POST",
          { all: true },
          asLucas,
        ),
      ),
    ).toEqual({ updated: 1, unread: 0 });
    const row = await prisma.notification.findFirst({
      where: { userId: lucas.id, entityId: BigInt(trashed.id), channel: "WEB" },
    });
    expect(row?.readAt).toBeNull();
  });

  // NOTE: fazer-ai/projects#228, the same for a project in the trash and the tasks under it.
  test("a notification about a task in a project in the trash is not counted", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Some" });
    await createTask(asGabriel, {
      projectId: project.id,
      title: "dentro",
      assigneeIds: [lucas.id.toString()],
    });
    await dispatchPending(new Date());
    expect(await unread(asLucas)).toBe(1);
    await prisma.project.update({
      where: { id: BigInt(project.id) },
      data: { deletedAt: new Date() },
    });
    expect(await unread(asLucas)).toBe(0);
    expect((await list(asLucas)).data).toEqual([]);
  });

  // NOTE: fazer-ai/projects#228, a notification about the project itself, in the trash.
  test("a notification about a project in the trash is not counted", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Some" });
    await prisma.notification.create({
      data: {
        orgId: 1n,
        userId: lucas.id,
        channel: "WEB",
        kind: "assignment",
        dedupeKey: "test:project-entity",
        entityType: "PROJECT",
        entityId: BigInt(project.id),
        payload: {},
      },
    });
    expect(await unread(asLucas)).toBe(1);
    await prisma.project.update({
      where: { id: BigInt(project.id) },
      data: { deletedAt: new Date() },
    });
    expect(await unread(asLucas)).toBe(0);
  });

  // NOTE: fazer-ai/projects#228. The bell's panel lists eight, and newest first an unread one older
  // than eight read ones never reached it. `unreadFirst` puts the unread ones first, and pages across
  // the two parts without skipping or repeating one.
  test("unreadFirst lists the unread ones first, newest first, and pages across both parts", async () => {
    const { lucas, asGabriel, asLucas } = await people();
    const project = await createProject(asGabriel, { title: "Time" });
    for (const title of ["um", "dois", "três", "quatro"]) {
      await createTask(asGabriel, {
        projectId: project.id,
        title,
        assigneeIds: [lucas.id.toString()],
      });
    }
    await dispatchPending(new Date());
    const newest = (await list(asLucas)).data.map((n) => n.task?.title);
    expect(newest).toEqual(["quatro", "três", "dois", "um"]);
    const ids = (await list(asLucas)).data.map((n) => n.id);
    await json(
      "/api/v1/notifications/read",
      "POST",
      { ids: [ids[0], ids[2]] },
      asLucas,
    );

    const titles = async (query: string) =>
      (await list(asLucas, query)).data.map((n) => n.task?.title);
    expect(await titles("?unreadFirst=true")).toEqual([
      "três",
      "um",
      "quatro",
      "dois",
    ]);
    expect(await titles("?unreadFirst=true&limit=3")).toEqual([
      "três",
      "um",
      "quatro",
    ]);
    expect(await titles("?unreadFirst=true&limit=2&offset=1")).toEqual([
      "um",
      "quatro",
    ]);
    expect(await titles("?unreadFirst=true&limit=2&offset=3")).toEqual([
      "dois",
    ]);
    expect(await titles("?unreadFirst=true&unread=true")).toEqual([
      "três",
      "um",
    ]);
    const key = await createKeyByCookie(asLucas.Cookie as string, {
      name: "claude",
      scopes: ["read"],
    });
    expect(
      await toolData<unknown>(key.token, "notifications_list", {
        unreadFirst: true,
        limit: 3,
      }),
    ).toEqual(await list(asLucas, "?unreadFirst=true&limit=3"));
  });
});
