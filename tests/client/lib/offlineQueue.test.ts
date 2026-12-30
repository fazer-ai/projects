/// <reference lib="dom" />

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { todayFilter, upcomingFilter } from "@/shared/view-filters";
import { stubModule } from "@/tests/utils/stub-module";
import { MIDDAY } from "../utils/middayClock";

// NOTE: fazer-ai/projects#434. With no connection the task writes are kept, with the key they were
// made with, shown as made, and replayed in order once a request gets through: an edit carries the
// version it was made on, a 409 leaves it failed with the server's task, a task created offline
// takes its real id into the writes behind it, and logout drops the lot.

const offline = { on: false };
const NETWORK = {
  data: null,
  error: { status: 503, value: new TypeError("Failed to fetch") },
};
// NOTE: what an online field save answers, when a test needs the task.
let patchAnswer: Record<string, unknown> | null = null;
let completeAnswer: Record<string, unknown> | null = null;
// NOTE: a field save held until the test lets it answer.
let patchHold: Promise<void> | null = null;
let patchSent: (() => void) | null = null;
// NOTE: a body cut off after the headers: Eden rejects with the fetch's own error.
let cut: Error | null = null;
const eden = (answer: () => unknown) => async () => {
  if (cut) {
    const error = cut;
    cut = null;
    throw error;
  }
  return offline.on ? NETWORK : { data: answer(), error: null };
};

const tasksRoute = Object.assign(
  (_: { id: string }) => ({
    patch: async () => {
      patchSent?.();
      await patchHold;
      return eden(() => patchAnswer ?? { id: "12" })();
    },
    complete: { post: eden(() => completeAnswer ?? { id: "12" }) },
    reopen: { post: eden(() => ({ id: "12" })) },
    comments: { post: eden(() => ({ id: "c1" })) },
  }),
  {
    post: async (body: Record<string, unknown>) => {
      posted.push(body);
      during?.();
      return offline.on
        ? NETWORK
        : { data: { ...TASK, id: "99" }, error: null };
    },
  },
);
const posted: Record<string, unknown>[] = [];
// NOTE: the bodies a reply or a comment edit went with, online.
const commentBodies: Record<string, unknown>[] = [];
let during: (() => void) | null = null;

interface Sent {
  path: string;
  method: string;
  key: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
}
const sent: Sent[] = [];
let server: (req: Sent) => Response | Promise<Response> | "offline" = () =>
  Response.json({}, { status: 200 });

await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        tasks: tasksRoute,
        projects: (_: { id: string }) => ({
          comments: { post: eden(() => ({ id: "c2" })) },
        }),
        comments: (_: { id: string }) => ({
          replies: {
            post: async (body: Record<string, unknown>) => {
              commentBodies.push(body);
              return eden(() => ({ id: "c3", parentId: "40" }))();
            },
          },
          patch: async (body: Record<string, unknown>) => {
            commentBodies.push(body);
            return eden(() => ({ id: "40" }))();
          },
        }),
      },
    },
  },
  appRequest: async (path: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    const req = {
      path,
      method: String(init.method),
      key: headers["idempotency-key"] as string,
      body: init.method === "GET" ? {} : JSON.parse(String(init.body)),
      signal: init.signal ?? undefined,
    };
    const answer = server(req);
    if (answer === "offline") throw new TypeError("Failed to fetch");
    sent.push(req);
    return answer;
  },
});

const { boardFilter } = await import("@/client/lib/taskBoard");

const cache = await import("@/client/lib/offlineCache");
const users = new Map<string, Map<string, unknown>>();
let failList = false;
let failRemove = false;
// NOTE: runs once a list's entries are taken, as a read kept right after it would.
let afterList: (() => void) | null = null;
// NOTE: runs once, at the first touch of `key` (a read answered, or right before a rewrite's
// transaction), as an answer another read keeps in between would.
let afterGet: { key: string; run: () => void } | null = null;
function touched(key: string) {
  if (afterGet?.key !== key) return;
  const { run } = afterGet;
  afterGet = null;
  run();
}
let failPut = false;
// NOTE: runs once, right after a queue entry is kept, as another tab signing in meanwhile would.
let afterPut: (() => void) | null = null;
cache.setAnswerStoreForTests({
  async get(user, key) {
    const value = users.get(user)?.get(key);
    touched(key);
    return value as never;
  },
  // NOTE: like IndexedDB's, one step: nothing lands between the read and the write.
  async rewrite(user, key, change) {
    touched(key);
    const next = change(users.get(user)?.get(key) as never);
    if (!next) return;
    const map = users.get(user) ?? new Map();
    map.set(key, next);
    users.set(user, map);
  },
  async put(user, key, value) {
    if (failPut && key.startsWith("#")) throw new Error("quota");
    const map = users.get(user) ?? new Map();
    map.set(key, value);
    users.set(user, map);
    if (afterPut && key.startsWith("#q/")) {
      const run = afterPut;
      afterPut = null;
      run();
    }
  },
  async drop(user) {
    users.delete(user);
  },
  async list(user, prefix) {
    if (failList) throw new Error("no disk");
    const entries = [...(users.get(user)?.entries() ?? [])]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    afterList?.();
    return entries as never;
  },
  async remove(user, key) {
    if (failRemove) throw new Error("no disk");
    users.get(user)?.delete(key);
  },
});

const queue = await import("@/client/lib/offlineQueue");
const tasks = await import("@/client/lib/tasks");

const TASK = {
  id: "12",
  title: "Contrato",
  description: null,
  priority: 0,
  statusId: "1",
  status: { id: "1", name: "To do", category: "TODO" },
  isOpen: true,
  doneAt: null,
  dueAt: null,
  startAt: null,
  allDay: false,
  labels: [],
  assignees: [],
  updatedAt: "2026-10-15T10:00:00.000Z",
};

function seed(path: string, body: unknown) {
  const map = users.get("7") ?? new Map();
  map.set(`GET ${path} `, {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(body),
    savedAt: Date.now(),
  });
  users.set("7", map);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// NOTE: the kept lists these tests read offline are the ones a screen the issue names draws, served
// only while that screen is open (fazer-ai/projects#433).
let releaseScreen: (() => void) | undefined;

beforeEach(async () => {
  // NOTE: fazer-ai/projects#1277. What another test file left in the cache's module state (a write it
  // saw confirmed a moment ago) goes too: the afterEach below only clears what this file made, and
  // `setOfflineUser` keeps the state of the person already signed in.
  await cache.clearOfflineData();
  releaseScreen = cache.serveScreenFromCopy();
  // NOTE: the queue reads the snapshots too (`setKnownTask`): none is left from another test.
  (await import("@/client/lib/taskMutations")).resetTaskMutationsForTests();
  localStorage.clear();
  users.clear();
  sent.length = 0;
  posted.length = 0;
  commentBodies.length = 0;
  during = null;
  cut = null;
  patchAnswer = null;
  patchHold = null;
  patchSent = null;
  afterList = null;
  afterGet = null;
  afterPut = null;
  completeAnswer = null;
  offline.on = false;
  failList = false;
  failRemove = false;
  failPut = false;
  server = () => Response.json({}, { status: 200 });
  queue.resetOfflineQueueForTests();
  await cache.setOfflineUser("7");
  seed("/api/v1/tasks/12", TASK);
  seed("/api/v1/me", { user: { id: "7", handle: "ana", name: "Ana" } });
  seed("/api/v1/projects/tree?includeArchived=false", {
    data: [
      { id: "1", title: "Pessoal", kind: "PERSONAL", children: [] },
      { id: "5", title: "Comercial", kind: "TEAM", children: [] },
    ],
  });
  seed("/api/v1/statuses?all=true", [
    { id: "1", name: "To do", category: "TODO" },
    { id: "2", name: "Done", category: "DONE" },
  ]);
});

afterEach(async () => {
  setSystemTime();
  releaseScreen?.();
  await cache.clearOfflineData();
});

describe("the offline write queue", () => {
  // NOTE: fazer-ai/projects#887 (Codex r15 on #895). Another tab's suspension signal fences the queue
  // too: an enqueue or a replay in flight is of an identity that is gone, and writes nothing back.
  test("fencing the offline writes moves the queue's identity", () => {
    const before = queue.offlineIdentity();
    cache.fenceOfflineWrites();
    expect(queue.offlineIdentity()).toBe(before + 1);
  });

  test("an edit with no connection is kept with its key and the version it was made on, and shows as made", async () => {
    offline.on = true;
    const answer = await tasks.patchTask("12", { title: "Contrato 2" }, "k1");
    expect(answer.title).toBe("Contrato 2");
    expect(queue.isQueuedResult(answer)).toBe(true);
    const [write] = queue.queuedWritesNow();
    // NOTE: the request went out once under k1 and may have landed; the queued one carries a
    // precondition k1 did not, so it has a key of its own (Codex r1 on #438).
    expect(write?.key).not.toBe("k1");
    expect(write).toMatchObject({
      kind: "patch",
      path: "/api/v1/tasks/12",
      body: { title: "Contrato 2", ifUpdatedAt: TASK.updatedAt },
      state: "pending",
    });
    // NOTE: the copy read offline carries the change while it waits.
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const shown = await (await read("http://localhost/api/v1/tasks/12")).json();
    expect(shown.title).toBe("Contrato 2");
  });

  test("a task never read on this device is not queued: the failure stands", async () => {
    offline.on = true;
    await expect(tasks.patchTask("55", { title: "x" })).rejects.toThrow();
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("the replay goes in order with each write's own key, and an edit behind a complete is made on what the complete answered", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kc");
    await tasks.patchTask("12", { title: "depois" }, "kp");
    const keys = queue.queuedWritesNow().map((w) => w.key);
    expect(keys).toEqual(["kc", "kp"]);
    server = (req) =>
      req.path.endsWith("/complete")
        ? Response.json({
            task: {
              ...TASK,
              isOpen: false,
              updatedAt: "2026-10-15T11:00:00.000Z",
            },
            rolled: null,
          })
        : Response.json({ ...TASK, title: "depois" });
    await queue.replayQueue();
    expect(sent.map((s) => [s.method, s.path, s.key])).toEqual([
      ["POST", "/api/v1/tasks/12/complete", "kc"],
      ["PATCH", "/api/v1/tasks/12", "kp"],
    ]);
    expect(sent[1]?.body.ifUpdatedAt).toBe("2026-10-15T11:00:00.000Z");
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("while writes wait on a task, a new one goes behind them even with the connection back", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "a" }, "k1");
    offline.on = false;
    await tasks.patchTask("12", { priority: 3 }, "k2");
    expect(queue.queuedWritesNow().map((w) => w.key)).toEqual([
      expect.any(String),
      "k2",
    ]);
  });

  test("a 409 leaves the edit not saved with the server's task; Keep the server's drops it, Save mine sends it on that version", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "k1");
    const current = {
      ...TASK,
      title: "deles",
      updatedAt: "2026-10-15T12:00:00.000Z",
    };
    server = () =>
      Response.json({ error: "changed", current }, { status: 409 });
    await queue.replayQueue();
    const [failed] = queue.queuedWritesNow();
    expect(failed?.state).toBe("failed");
    expect(failed?.failure?.current?.title).toBe("deles");
    server = () => Response.json({ ...current, title: "meu" });
    await queue.redoWrite(String(failed?.key), "k1b");
    expect(sent.at(-1)).toMatchObject({
      key: "k1b",
      body: { title: "meu", ifUpdatedAt: current.updatedAt },
    });
    expect(queue.queuedWritesNow()).toEqual([]);

    offline.on = true;
    await tasks.patchTask("12", { title: "outro" }, "k2");
    server = () =>
      Response.json({ error: "changed", current }, { status: 409 });
    await queue.replayQueue();
    await queue.dismissWrite(String(queue.queuedWritesNow()[0]?.key));
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a refusal stays with its reason and the next write goes on; no answer stops the pass and keeps the rest", async () => {
    offline.on = true;
    await tasks.reopenTask("12", "kr");
    await tasks.postComment("12", "oi", "kc");
    let calls = 0;
    server = () => {
      calls += 1;
      return calls === 1
        ? Response.json({ error: "Not undoable" }, { status: 422 })
        : "offline";
    };
    await queue.replayQueue();
    expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
      ["kr", "failed"],
      ["kc", "pending"],
    ]);
    expect(queue.queuedWritesNow()[0]?.failure?.message).toBe("Not undoable");
  });

  test("a 5xx or a 429 stops the pass and keeps the write to send again", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "a" }, "k1");
    await tasks.patchTask("12", { priority: 2 }, "k2");
    const [first = "", second = ""] = queue.queuedWritesNow().map((w) => w.key);
    for (const status of [503, 429]) {
      sent.length = 0;
      server = () => Response.json({ error: "busy" }, { status });
      await queue.replayQueue();
      expect(sent.map((s) => s.key)).toEqual([first]);
      expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
        [first, "pending"],
        [second, "pending"],
      ]);
    }
  });

  test("a task created offline takes its real id into the writes queued on it", async () => {
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kt");
    expect(String(made.id)).toStartWith("offline-");
    await tasks.postComment(String(made.id), "primeiro", "kc");
    server = (req) =>
      req.path === "/api/v1/tasks"
        ? Response.json({ ...TASK, id: "99", title: "Nova" }, { status: 201 })
        : Response.json({ id: "c1" }, { status: 201 });
    await queue.replayQueue();
    expect(sent.map((s) => [s.path, s.key])).toEqual([
      ["/api/v1/tasks", "kt"],
      ["/api/v1/tasks/99/comments", "kc"],
    ]);
  });

  // NOTE: fazer-ai/projects#1126.
  test("whom an offline write names without access is told once the write is sent", async () => {
    const { withoutAccessAt } = await import("@/client/lib/noAccess");
    const bruno = { id: "8", handle: "bruno", name: "Bruno", kind: "HUMAN" };
    offline.on = true;
    await tasks.patchTask("12", { addAssigneeIds: ["8"] } as never, "kp");
    await tasks.postComment("12", "@bruno", "kc");
    expect(withoutAccessAt("assignees:12")).toEqual([]);
    server = (req) =>
      req.method === "PATCH"
        ? Response.json({
            ...TASK,
            withoutAccess: [{ ...bruno, as: ["assigned"] }],
          })
        : Response.json(
            { id: "c88", withoutAccess: [{ ...bruno, as: ["mentioned"] }] },
            { status: 201 },
          );
    await queue.replayQueue();
    expect(withoutAccessAt("assignees:12").map((p) => p.id)).toEqual(["8"]);
    expect(withoutAccessAt("description:12")).toEqual([]);
    expect(withoutAccessAt("comment:c88").map((p) => p.id)).toEqual(["8"]);
    // NOTE: a page that has just loaded replays before it knows who is signed in.
    const { clearPostedComments } = await import("@/client/lib/postedComments");
    clearPostedComments();
    expect(withoutAccessAt("comment:c88").map((p) => p.id)).toEqual(["8"]);
    await cache.setOfflineUser("9");
    expect(withoutAccessAt("comment:c88")).toEqual([]);
  });

  test("the tab that wrote is told whom the write names when another tab sent it", async () => {
    const { withoutAccessAt } = await import("@/client/lib/noAccess");
    const { pageOrganizationId } = await import(
      "@/client/lib/pageOrganization"
    );
    const named = (owner: string, id: string) => ({
      kind: "named",
      owner,
      on: "comment",
      answer: {
        id,
        withoutAccess: [
          { id: "8", handle: "bruno", name: "Bruno", as: ["mentioned"] },
        ],
      },
      organization: pageOrganizationId(),
    });
    const other = new BroadcastChannel("projects-offline-queue");
    const heard: unknown[] = [];
    other.onmessage = (event: MessageEvent) => heard.push(event.data);
    other.postMessage(named("7", "c90"));
    other.postMessage(named("9", "c91"));
    offline.on = true;
    await tasks.postComment("12", "@bruno", "kc");
    server = () =>
      Response.json(
        { id: "c92", withoutAccess: named("7", "c92").answer.withoutAccess },
        { status: 201 },
      );
    await queue.replayQueue();
    await new Promise((resolve) => setTimeout(resolve, 30));
    other.close();
    expect(withoutAccessAt("comment:c90").map((p) => p.id)).toEqual(["8"]);
    expect(withoutAccessAt("comment:c91")).toEqual([]);
    expect(heard).toContainEqual(named("7", "c92"));
  });

  test("a comment waiting shows in the thread's copy with the local time", async () => {
    seed("/api/v1/tasks/12/comments", {
      data: [],
      total: 0,
      limit: 20,
      offset: 0,
    });
    offline.on = true;
    const made = await tasks.postComment("12", "pendente", "kc");
    expect(queue.isQueuedResult(made)).toBe(true);
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/tasks/12/comments")
    ).json();
    expect(page.data.map((c: { body: string }) => c.body)).toEqual([
      "pendente",
    ]);
  });

  test("logout drops the queue with the copy", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "x" }, "k1");
    await settle();
    expect(queue.queuedWritesNow()).toHaveLength(1);
    await cache.clearOfflineData();
    await settle();
    expect(queue.queuedWritesNow()).toEqual([]);
    expect(users.has("7")).toBe(false);
  });

  // NOTE: Codex r1 on #438, finding by finding.
  test("a replay stops once someone else is signed in, and writes nothing about the answer it waited on", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "a" }, "k1");
    await tasks.completeTask("12", "kc");
    let finish: (r: Response) => void = () => {};
    server = () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      });
    const pass = queue.replayQueue();
    await settle();
    localStorage.setItem("@app:offline-user", "8");
    finish(Response.json({ ...TASK, title: "a" }));
    await pass;
    expect(sent).toHaveLength(1);
    expect(
      [...(users.get("8")?.keys() ?? [])].filter((k) => k.startsWith("#")),
    ).toEqual([]);
    expect(
      [...(users.get("7")?.keys() ?? [])].filter((k) => k.startsWith("#q/")),
    ).toHaveLength(2);
  });

  test("an edit made behind a refused write is not sent, and one behind a landed write keeps its version across passes", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "a" }, "k1");
    await tasks.patchTask("12", { title: "b" }, "k2");
    server = () =>
      Response.json(
        { error: "changed", current: { ...TASK, title: "deles" } },
        { status: 409 },
      );
    await queue.replayQueue();
    expect(sent).toHaveLength(1);
    expect(queue.queuedWritesNow().map((w) => w.failure?.status)).toEqual([
      409, 424,
    ]);

    for (const write of [...queue.queuedWritesNow()])
      await queue.dismissWrite(write.key);
    sent.length = 0;
    await tasks.patchTask("12", { title: "c" }, "k3");
    await tasks.patchTask("12", { title: "d" }, "k4");
    let calls = 0;
    server = () => {
      calls += 1;
      return calls === 1
        ? Response.json({
            ...TASK,
            title: "c",
            updatedAt: "2026-10-15T11:00:00.000Z",
          })
        : Response.json({ error: "busy" }, { status: 503 });
    };
    await queue.replayQueue();
    // NOTE: a new page: the version comes from disk.
    queue.resetOfflineQueueForTests();
    server = () => Response.json({ ...TASK, title: "d" });
    await queue.replayQueue();
    expect(sent.map((s) => s.body.ifUpdatedAt)).toEqual([
      TASK.updatedAt,
      "2026-10-15T11:00:00.000Z",
      "2026-10-15T11:00:00.000Z",
    ]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a write that did not reach the disk is not acknowledged: the failure stands", async () => {
    offline.on = true;
    failPut = true;
    await expect(tasks.patchTask("12", { title: "x" }, "k1")).rejects.toThrow();
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("two tabs adding writes keep both", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "tab a" }, "ka");
    // NOTE: another tab: its own memory, the same store.
    queue.resetOfflineQueueForTests();
    await tasks.postComment("12", "tab b", "kb");
    queue.resetOfflineQueueForTests();
    await tasks.postComment("12", "again", "kc");
    expect(
      queue.queuedWritesNow().map((w) => w.local.title ?? w.local.body),
    ).toEqual(["tab a", "tab b", "again"]);
  });

  test("a 409 whose task already holds the edit is the first attempt having landed", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "x", priority: 2 }, "k1");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            title: "x",
            priority: 2,
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a success that cannot be read keeps the write and stops", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kc");
    await tasks.postComment("12", "oi", "kx");
    server = () => new Response("<html>proxy</html>", { status: 200 });
    await queue.replayQueue();
    expect(sent).toHaveLength(1);
    expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
      ["kc", "pending"],
      ["kx", "pending"],
    ]);
  });

  // NOTE: Codex r50 on #438.
  test("a kept list the queue changed is not held back by a write confirmed after it was read", async () => {
    seed("/api/v1/tasks/search", { data: [], total: 0 });
    const users7 = users.get("7");
    const kept = users7?.get("GET /api/v1/tasks/search ") as object;
    users7?.delete("GET /api/v1/tasks/search ");
    const search = { filter: { field: "project", op: "eq", value: "5" } };
    users7?.set(`POST /api/v1/tasks/search ${JSON.stringify(search)}`, {
      ...kept,
      sentAt: Date.now() - 1000,
      savedAt: Date.now() - 1000,
    });
    // NOTE: a write confirmed online after that read.
    await cache.offlineCaching((async () =>
      Response.json({ ok: true })) as unknown as typeof fetch)(
      "http://localhost/api/v1/views",
      { method: "POST", body: "{}" },
    );
    offline.on = true;
    await tasks.createTask({ title: "Nova", projectId: "5" } as never, "kt");
    const answer = await cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)("http://localhost/api/v1/tasks/search", {
      method: "POST",
      body: JSON.stringify(search),
    });
    expect(answer.headers.has(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBe(false);
    expect(
      (await answer.json()).data.map((t: { title: string }) => t.title),
    ).toEqual(["Nova"]);
  });

  // NOTE: Codex r56 on #438.
  test("a task created offline shows every edit waiting on it in the lists, another tab's included", async () => {
    offline.on = true;
    const made = (await tasks.createTask(
      { title: "Nova", projectId: "5" } as never,
      "kc",
    )) as unknown as Record<string, unknown>;
    await tasks.patchTask(String(made.id), { title: "Renomeada" }, "kt");
    // NOTE: another tab's edit, made on the create's task, without the rename.
    const map = users.get("7") ?? new Map();
    const [entryKey, entry] = [...map.entries()].find(
      ([key, value]) =>
        key.startsWith("#") &&
        typeof (value as { body?: unknown }).body === "string" &&
        JSON.parse((value as { body: string }).body).kind === "create",
    ) as [string, { body: string }];
    const create = JSON.parse(entry.body);
    const other = {
      ...create,
      id: "other-tab",
      key: "kp",
      kind: "patch",
      method: "PATCH",
      path: `/api/v1/tasks/${made.id}`,
      body: { priority: 2 },
      local: { ...create.local, priority: 2 },
      after: null,
      at: create.at + 10_000,
    };
    map.set(
      entryKey.replace(
        /\d{15}\/.*$/,
        `${String(other.at).padStart(15, "0")}/other-tab`,
      ),
      {
        ...entry,
        body: JSON.stringify(other),
      },
    );
    const tab = new BroadcastChannel("projects-offline-queue");
    tab.postMessage("changed");
    await new Promise((resolve) => setTimeout(resolve, 30));
    tab.close();
    expect(queue.queuedWritesNow()).toHaveLength(3);
    const read = cache.offlineCaching((async () =>
      Response.json({ data: [], total: 0 })) as unknown as typeof fetch);
    const rows = (
      await (
        await read("http://localhost/api/v1/tasks/search", {
          method: "POST",
          body: JSON.stringify({
            filter: { field: "project", op: "eq", value: "5" },
          }),
        })
      ).json()
    ).data as { title: string; priority: number }[];
    expect(rows).toEqual([
      expect.objectContaining({ title: "Renomeada", priority: 2 }),
    ]);
  });

  test("a task created offline shows only in the reads that would hold it", async () => {
    offline.on = true;
    await tasks.createTask({ title: "Nova", projectId: "5" } as never, "kt");
    const read = cache.offlineCaching((async () =>
      Response.json({ data: [], total: 0 })) as unknown as typeof fetch);
    const titles = async (path: string, body?: unknown) =>
      (
        await (
          await read(`http://localhost${path}`, {
            method: body ? "POST" : "GET",
            body: body ? JSON.stringify(body) : undefined,
          })
        ).json()
      ).data.map((t: { title: string }) => t.title);
    const project = (id: string) => ({ field: "project", op: "eq", value: id });
    expect(
      await titles("/api/v1/tasks/search", { filter: project("5") }),
    ).toEqual(["Nova"]);
    expect(
      await titles("/api/v1/tasks/search", { filter: project("6") }),
    ).toEqual([]);
    expect(
      await titles("/api/v1/tasks/search", {
        filter: {
          and: [project("5"), { field: "text", op: "contains", value: "x" }],
        },
      }),
    ).toEqual([]);
    expect(
      await titles("/api/v1/tasks/search", {
        filter: project("5"),
        offset: 50,
      }),
    ).toEqual([]);
    expect(await titles("/api/v1/views/mine")).toEqual(["Nova"]);
    expect(
      await titles(
        `/api/v1/views/mine?filter=${encodeURIComponent(JSON.stringify(project("5")))}`,
      ),
    ).toEqual([]);
  });

  test("a task created offline opens from the queue, and from its real id once saved", async () => {
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kt");
    const asked: string[] = [];
    const read = cache.offlineCaching((async (input: string) => {
      asked.push(new URL(input).pathname);
      return Response.json({
        ...TASK,
        id: "99",
        title: "do servidor",
        data: [],
      });
    }) as unknown as typeof fetch);
    const get = async (path: string) =>
      (await read(`http://localhost${path}`)).json();
    expect((await get(`/api/v1/tasks/${made.id}`)).title).toBe("Nova");
    expect((await get(`/api/v1/tasks/${made.id}/links`)).data).toEqual([]);
    expect(asked).toEqual([]);
    server = () =>
      Response.json({ ...TASK, id: "99", title: "Nova" }, { status: 201 });
    await queue.replayQueue();
    expect((await get(`/api/v1/tasks/${made.id}`)).title).toBe("do servidor");
    expect(asked).toEqual(["/api/v1/tasks/99"]);
  });

  test("today and tomorrow go as the dates they meant when the task was made", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: {
        id: "7",
        handle: "ana",
        name: "Ana",
        timezone: "America/Sao_Paulo",
      },
    });
    const day = (shift: number) => {
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      const d = new Date(`${today}T12:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() + shift);
      return d.toISOString().slice(0, 10);
    };
    await tasks.createTask({ title: "a", dueAt: "amanhã" } as never, "k1");
    expect(posted[0]?.dueAt).toBe(day(1));
    offline.on = true;
    await tasks.createTask({ title: "b", dueAt: "today" } as never, "k2");
    expect(posted[1]?.dueAt).toBe(day(0));
    expect(queue.queuedWritesNow()[0]?.body.dueAt).toBe(day(0));
  });

  test("a task created offline shows with the status, labels and people it was made with", async () => {
    seed("/api/v1/statuses?all=true", [
      { id: "1", name: "To do", category: "TODO" },
      { id: "3", name: "Doing", category: "IN_PROGRESS" },
    ]);
    seed("/api/v1/labels", [{ id: "l1", title: "urgente" }]);
    offline.on = true;
    const made = (await tasks.createTask(
      {
        title: "Nova",
        statusId: "3",
        labelIds: ["l1"],
        assigneeIds: ["7"],
        priority: 2,
      } as never,
      "kt",
    )) as unknown as Record<string, unknown>;
    expect(made.statusId).toBe("3");
    expect((made.status as { id: string }).id).toBe("3");
    expect(made.labels).toEqual([{ id: "l1", title: "urgente" }]);
    expect((made.assignees as { id: string }[]).map((a) => a.id)).toEqual([
      "7",
    ]);
    expect(made.priority).toBe(2);
  });

  test("Keep the server's hands the server's task to the screens", async () => {
    const told: unknown[] = [];
    const stop = queue.onServerTask((task) => told.push(task));
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "k1");
    server = () =>
      Response.json(
        { error: "changed", current: { ...TASK, title: "deles" } },
        { status: 409 },
      );
    await queue.replayQueue();
    await queue.dismissWrite(String(queue.queuedWritesNow()[0]?.key));
    stop();
    // NOTE: once when the 409 comes back, once when the person keeps it.
    expect(told).toEqual([
      { ...TASK, title: "deles" },
      { ...TASK, title: "deles" },
    ]);
  });

  // NOTE: Codex r2 on #438.
  test("a completion kept offline answers what complete answers, in the DONE status; a reopen goes back to the default one", async () => {
    offline.on = true;
    const done = (await tasks.completeTask("12", "kc")) as unknown as {
      task: Record<string, unknown>;
      rolled: unknown;
    };
    expect(done.rolled).toBeNull();
    expect(done.task).toMatchObject({ isOpen: false, statusId: "2" });
    const back = (await tasks.reopenTask("12", "kr")) as unknown as Record<
      string,
      unknown
    >;
    expect(back).toMatchObject({ isOpen: true, statusId: "1", doneAt: null });
  });

  test("a task created offline carries a zone, the one sent or the person's", async () => {
    seed("/api/v1/me", {
      user: {
        id: "7",
        handle: "ana",
        name: "Ana",
        timezone: "America/Sao_Paulo",
      },
    });
    offline.on = true;
    const made = (await tasks.createTask(
      { title: "a", dueAt: "2026-12-01" } as never,
      "k1",
    )) as unknown as Record<string, unknown>;
    expect(made.timezone).toBe("America/Sao_Paulo");
    expect(made.allDay).toBe(true);
    const sent = (await tasks.createTask(
      { title: "b", timezone: "Europe/Lisbon" } as never,
      "k2",
    )) as unknown as Record<string, unknown>;
    expect(sent.timezone).toBe("Europe/Lisbon");
  });

  test("Postpone's tomorrow goes as a date, in the body and on the screen", async () => {
    seed("/api/v1/me", {
      user: {
        id: "7",
        handle: "ana",
        name: "Ana",
        timezone: "America/Sao_Paulo",
      },
    });
    offline.on = true;
    const shown = await tasks.patchTask(
      "12",
      { dueAt: "tomorrow" } as never,
      "k1",
    );
    const [write] = queue.queuedWritesNow();
    expect(String(write?.body.dueAt)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(Number.isNaN(Date.parse(String(shown.dueAt)))).toBe(false);
  });

  // NOTE: Codex r104 on #438.
  test("tomorrow goes as a date where the browser formats a date month first", async () => {
    const Real = Intl.DateTimeFormat;
    class MonthFirst extends Real {
      override format(): string {
        return "10/18/2026";
      }
    }
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "Europe/Lisbon" },
    });
    Intl.DateTimeFormat = MonthFirst as typeof Intl.DateTimeFormat;
    try {
      offline.on = true;
      await tasks.patchTask("12", { dueAt: "tomorrow" } as never, "k1");
      const [write] = queue.queuedWritesNow();
      expect(String(write?.body.dueAt)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    } finally {
      Intl.DateTimeFormat = Real;
    }
  });

  test("another tab signing someone else in takes this tab's queue off the screens", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "k1");
    expect(queue.queuedWritesNow()).toHaveLength(1);
    localStorage.setItem("@app:offline-user", "8");
    window.dispatchEvent(
      new StorageEvent("storage", { key: "@app:offline-user", newValue: "8" }),
    );
    await settle();
    await settle();
    expect(queue.queuedWritesNow()).toEqual([]);
    const read = cache.offlineCaching((async () =>
      Response.json({ ...TASK })) as unknown as typeof fetch);
    expect(
      (await (await read("http://localhost/api/v1/tasks/12")).json()).title,
    ).toBe(TASK.title);
  });

  test("My tasks' All, with its open, mine and active-project pills, shows a task created offline", async () => {
    offline.on = true;
    await tasks.createTask({ title: "Nova" }, "kt");
    const read = cache.offlineCaching((async () =>
      Response.json({ data: [], total: 0 })) as unknown as typeof fetch);
    const { activeProjectFilter, mineFilter, openFilter } = await import(
      "@/shared/view-filters"
    );
    const filter = { and: [openFilter(), mineFilter(), activeProjectFilter()] };
    const page = await (
      await read(
        `http://localhost/api/v1/views/mine?filter=${encodeURIComponent(JSON.stringify(filter))}&offset=0`,
      )
    ).json();
    expect(page.data.map((t: { title: string }) => t.title)).toEqual(["Nova"]);
  });

  test("a write to a created task's real id waits behind the writes queued on its temporary id", async () => {
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kt");
    await tasks.completeTask(String(made.id), "kc");
    let calls = 0;
    server = () => {
      calls += 1;
      return calls === 1
        ? Response.json({ ...TASK, id: "99", title: "Nova" }, { status: 201 })
        : Response.json({ error: "busy" }, { status: 503 });
    };
    await queue.replayQueue();
    expect(queue.realIdOf(String(made.id))).toBe("99");
    offline.on = false;
    sent.length = 0;
    await tasks.reopenTask("99", "kr");
    expect(sent).toEqual([]);
    expect(queue.queuedWritesNow().map((w) => w.key)).toEqual(["kc", "kr"]);
  });

  test("a comment waiting is added after the last page only, and the server's total stays", async () => {
    offline.on = true;
    await tasks.postComment("12", "pendente", "kc");
    const pages: Record<string, unknown> = {
      "0": {
        data: Array.from({ length: 20 }, (_, i) => ({ id: `a${i}` })),
        total: 40,
        offset: 0,
        limit: 20,
      },
      "20": {
        data: Array.from({ length: 20 }, (_, i) => ({ id: `b${i}` })),
        total: 40,
        offset: 20,
        limit: 20,
      },
    };
    const read = cache.offlineCaching((async (input: string) =>
      Response.json(
        pages[new URL(input).searchParams.get("offset") ?? "0"],
      )) as unknown as typeof fetch);
    const first = await (
      await read("http://localhost/api/v1/tasks/12/comments?offset=0")
    ).json();
    expect(first.data).toHaveLength(20);
    const last = await (
      await read("http://localhost/api/v1/tasks/12/comments?offset=20")
    ).json();
    expect(last.data).toHaveLength(21);
    expect(last.total).toBe(40);
  });

  test("a 5xx or 429 schedules the next pass, after Retry-After when there is one", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "a" }, "k1");
    const delays: number[] = [];
    const original = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return original(fn, 1_000_000);
    }) as typeof setTimeout;
    try {
      server = () =>
        new Response(JSON.stringify({ error: "slow down" }), {
          status: 429,
          headers: { "retry-after": "7" },
        });
      await queue.replayQueue();
    } finally {
      globalThis.setTimeout = original;
    }
    expect(delays).toContain(7000);
  });

  test("a date edit sets allDay as the server does, and a whole day is noon in the task's zone", async () => {
    seed("/api/v1/tasks/12", {
      ...TASK,
      allDay: true,
      timezone: "Pacific/Auckland",
    });
    offline.on = true;
    const day = await tasks.patchTask(
      "12",
      { dueAt: "2026-12-01" } as never,
      "k1",
    );
    expect(day.allDay).toBe(true);
    expect(day.dueAt).toBe("2026-11-30T23:00:00.000Z");
    const timed = await tasks.patchTask(
      "12",
      { dueAt: "2026-12-01T15:00:00-03:00" } as never,
      "k2",
    );
    expect(timed.allDay).toBe(false);
  });

  // NOTE: Codex r3 on #438.
  const spyTimers = async (run: () => Promise<void>) => {
    const delays: number[] = [];
    const original = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      delays.push(ms ?? 0);
      return original(fn, 1_000_000);
    }) as typeof setTimeout;
    try {
      await run();
    } finally {
      globalThis.setTimeout = original;
    }
    return delays;
  };

  test("a 409 that says the first request is still running keeps the write and its key, and tries again", async () => {
    offline.on = true;
    await tasks.postComment("12", "oi", "kc");
    server = () =>
      Response.json(
        { error: "A request with this key is in progress" },
        { status: 409 },
      );
    const delays = await spyTimers(() => queue.replayQueue());
    expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
      ["kc", "pending"],
    ]);
    expect(delays.length).toBeGreaterThan(0);
  });

  // NOTE: fazer-ai/projects#1317. A reply and an edit name the task they were written on, so a thread a
  // merge or its undo moved meanwhile is refused instead of written in front of another audience; a
  // queued reply the server refuses that way is a refusal with its reason, never sent again.
  test("a reply and an edit carry the task they were written on, and a queued reply refused as moved stays refused with where it went", async () => {
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "online",
      "ko",
    );
    await tasks.editComment("40", "editado", "ke", "12");
    expect(commentBodies).toEqual([
      { body: "online", taskId: "12" },
      { body: "editado", taskId: "12" },
    ]);

    offline.on = true;
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "offline",
      "kq",
    );
    server = () =>
      Response.json(
        {
          error: "This conversation is on task #70 now",
          code: "comment_moved",
          taskId: "70",
        },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(sent.map((req) => req.body)).toEqual([
      { body: "offline", taskId: "12" },
    ]);
    expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
      ["kq", "failed"],
    ]);
    expect(queue.queuedWritesNow()[0]?.failure?.message).toBe(
      "This conversation is on task #70 now",
    );
  });

  // NOTE: fazer-ai/projects#1242 (Codex r3 on #1346). A linked create whose task was merged before
  // the replay is refused with `code: "merged"`: not the ledger's "still running", so it fails for
  // the person to dismiss and the writes queued behind it still go.
  test("a linked create refused because its task was merged since stays refused, and the writes behind it are sent", async () => {
    offline.on = true;
    await tasks.createLinkedTask("12", "PARENT_OF", { title: "Filha" }, "kl");
    await tasks.postComment("12", "depois", "kc");
    server = (req) =>
      req.path === "/api/v1/tasks"
        ? Response.json(
            { error: "This task was merged into another", code: "merged" },
            { status: 409 },
          )
        : Response.json({ id: "c1" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(sent.map((req) => [req.path, req.key])).toEqual([
      ["/api/v1/tasks", "kl"],
      ["/api/v1/tasks/12/comments", "kc"],
    ]);
    expect(sent[0]?.body.links).toEqual([{ kind: "SUBTASK_OF", taskId: "12" }]);
    expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
      ["kl", "failed"],
    ]);
    expect(queue.queuedWritesNow()[0]?.failure?.message).toBe(
      "This task was merged into another",
    );
  });

  // NOTE: fazer-ai/projects#1498.
  describe("a linked create refused because its task was merged", () => {
    const refused = async (links: { kind: string; taskId: string }[]) => {
      offline.on = true;
      const made = (await queue.queueCreate(
        { title: "Filha", priority: 2, links },
        "kl",
      )) as { id: string };
      server = () =>
        Response.json({ error: "x", code: "merged" }, { status: 409 });
      offline.on = false;
      await queue.replayQueue();
      await tasks.patchTask(made.id, { title: "Filha 2" } as never, "kp");
      sent.length = 0;
    };
    const created = () =>
      Response.json({ ...TASK, id: "99", title: "Filha 2" }, { status: 201 });

    test("goes out without the link under a new key, with what was changed on it", async () => {
      await refused([{ kind: "SUBTASK_OF", taskId: "12" }]);
      server = created;
      await queue.createWithoutMergedLink("kl", "kn");
      expect(sent.map(({ method, key, body }) => [method, key, body])).toEqual([
        ["POST", "kn", { title: "Filha 2", priority: 2 }],
      ]);
      expect(queue.queuedWritesNow()).toEqual([]);
    });

    test("keeps its links to the tasks that were not merged", async () => {
      await refused([
        { kind: "SUBTASK_OF", taskId: "12" },
        { kind: "RELATED", taskId: "13" },
        { kind: "RELATED", taskId: "14" },
      ]);
      server = (req) =>
        req.method === "POST"
          ? created()
          : req.path === "/api/v1/tasks/14"
            ? Response.json({ error: "x" }, { status: 404 })
            : Response.json({
                ...TASK,
                merged: req.path === "/api/v1/tasks/12",
              });
      await queue.createWithoutMergedLink("kl", "kn");
      expect(sent.find((req) => req.method === "POST")?.body.links).toEqual([
        { kind: "RELATED", taskId: "13" },
        { kind: "RELATED", taskId: "14" },
      ]);
    });

    test("sends nothing and stays refused while its linked tasks cannot be read", async () => {
      await refused([
        { kind: "SUBTASK_OF", taskId: "12" },
        { kind: "RELATED", taskId: "13" },
      ]);
      server = () => Response.json({ error: "x" }, { status: 503 });
      await expect(queue.createWithoutMergedLink("kl", "kn")).rejects.toThrow();
      expect(sent.every((req) => req.method === "GET")).toBe(true);
      expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
        ["kl", "failed"],
      ]);
    });

    test("refused for another reason, it stays with the new one and no longer offers it", async () => {
      await refused([{ kind: "SUBTASK_OF", taskId: "12" }]);
      server = () => Response.json({ error: "Não pode" }, { status: 422 });
      await queue.createWithoutMergedLink("kl", "kn");
      const [write] = queue.queuedWritesNow();
      expect(write?.failure).toMatchObject({
        status: 422,
        message: "Não pode",
      });
      expect(write?.body.title).toBe("Filha 2");
      sent.length = 0;
      await queue.createWithoutMergedLink("kn", "ko");
      expect(sent).toEqual([]);
    });

    test("one whose first send had no answer goes out under the new key too", async () => {
      offline.on = true;
      await queue.queueCreate(
        { title: "Filha", links: [{ kind: "RELATED", taskId: "12" }] },
        "kl",
        undefined,
        true,
      );
      server = () =>
        Response.json({ error: "x", code: "merged" }, { status: 409 });
      offline.on = false;
      await queue.replayQueue();
      sent.length = 0;
      server = created;
      await queue.createWithoutMergedLink("kl", "kn");
      expect(sent.map((req) => req.key)).toEqual(["kn"]);
    });

    test("a kept copy of a linked task is no answer: nothing is sent", async () => {
      await refused([
        { kind: "SUBTASK_OF", taskId: "12" },
        { kind: "RELATED", taskId: "13" },
      ]);
      server = () =>
        Response.json(TASK, {
          headers: { "X-Offline-Cached-At": "2026-12-01T00:00:00.000Z" },
        });
      await expect(queue.createWithoutMergedLink("kl", "kn")).rejects.toThrow();
      expect(sent.every((req) => req.method === "GET")).toBe(true);
      expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
        ["kl", "failed"],
      ]);
    });
  });

  // NOTE: fazer-ai/projects#1512.
  test("an edit, a completion, a reopen and a comment on a task merged since stay refused, and what is behind them is sent", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kc");
    await tasks.reopenTask("12", "kr");
    await tasks.postComment("12", "tarde", "km");
    await tasks.postComment("13", "depois", "kd");
    server = (req) =>
      req.path.includes("/tasks/12/")
        ? Response.json(
            { error: "This task was merged into another", code: "merged" },
            { status: 409 },
          )
        : Response.json({ id: "c1" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(sent.map((req) => req.key)).toContain("kd");
    expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
      ["kc", "failed"],
      ["kr", "failed"],
      ["km", "failed"],
    ]);
  });

  test("a write that cannot go behind the waiting ones fails instead of overtaking them", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kc");
    offline.on = false;
    failPut = true;
    await expect(tasks.reopenTask("12", "kr")).rejects.toThrow();
    expect(sent).toEqual([]);
  });

  test("a success that cannot be read schedules the next pass", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kc");
    server = () => new Response("<html>proxy</html>", { status: 200 });
    const delays = await spyTimers(() => queue.replayQueue());
    expect(delays.length).toBeGreaterThan(0);
    expect(queue.queuedWritesNow()).toHaveLength(1);
  });

  // NOTE: Codex r49 on #438.
  test("a comment written offline has its reactions, an empty list", async () => {
    offline.on = true;
    const made = await tasks.postComment("12", "oi", "kc");
    expect((made as { reactions?: unknown }).reactions).toEqual([]);
  });

  test("a comment that replayed is the server's in the threads that showed it", async () => {
    const posted = await import("@/client/lib/postedComments");
    posted.clearPostedComments();
    offline.on = true;
    const made = await tasks.postComment("12", "oi", "kc");
    const key = posted.threadKey({ type: "TASK", id: "12" });
    posted.keepPosted(key, { comment: made, at: 1 }, posted.postedSession());
    server = () =>
      Response.json({ ...made, id: "c1", reactions: [] }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(posted.postedIn(key).map((entry) => entry.comment.id)).toEqual([
      "c1",
    ]);
    posted.clearPostedComments();
  });

  test("a replay does not put its task over a newer one kept meanwhile", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    const newer = {
      ...TASK,
      title: "Outro",
      updatedAt: "2026-10-15T12:00:00.000Z",
    };
    afterGet = {
      key: "GET /api/v1/tasks/12 ",
      run: () => seed("/api/v1/tasks/12", newer),
    };
    server = () =>
      Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get("GET /api/v1/tasks/12 ") as {
      body: string;
    };
    expect(JSON.parse(kept.body).updatedAt).toBe(newer.updatedAt);
  });

  // NOTE: Codex r51 on #438.
  test("a comment another tab replayed is the server's in this tab's threads", async () => {
    const posted = await import("@/client/lib/postedComments");
    posted.clearPostedComments();
    const key = posted.threadKey({ type: "TASK", id: "12" });
    posted.keepPosted(
      key,
      { comment: { id: "tmp:kc" } as never, at: 1 },
      posted.postedSession(),
    );
    const other = new BroadcastChannel("projects-offline-queue");
    other.postMessage({
      kind: "posted",
      owner: "7",
      from: "tmp:kc",
      comment: { id: "c1" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    other.close();
    expect(posted.postedIn(key).map((entry) => entry.comment.id)).toEqual([
      "c1",
    ]);
    posted.clearPostedComments();
  });

  test("a refused comment the person drops leaves the threads", async () => {
    const posted = await import("@/client/lib/postedComments");
    posted.clearPostedComments();
    offline.on = true;
    const made = await tasks.postComment("12", "oi", "kc");
    const key = posted.threadKey({ type: "TASK", id: "12" });
    posted.keepPosted(key, { comment: made, at: 1 }, posted.postedSession());
    server = () => Response.json({ error: "No access" }, { status: 422 });
    offline.on = false;
    await queue.replayQueue();
    offline.on = true;
    await queue.dismissWrite("kc");
    expect(posted.postedIn(key)).toEqual([]);
  });

  // NOTE: fazer-ai/projects#478. The replay's own answer goes through the app's fetcher, as in the app.
  const confirmedOnline = (answer: () => Response) => () =>
    cache.offlineCaching((async () => answer()) as unknown as typeof fetch)(
      "http://localhost/api/v1/tasks/12",
      { method: "PATCH", body: "{}" },
    );
  const failingRead = (path: string) =>
    cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)(`http://localhost${path}`);

  // NOTE: fazer-ai/projects#478.
  test("a kept list the replay rewrote is not held as behind the write it carries", async () => {
    seed("/api/v1/views/mine", { data: [{ ...TASK }] });
    const users7 = users.get("7");
    const kept = users7?.get("GET /api/v1/views/mine ") as object;
    users7?.set("GET /api/v1/views/mine ", {
      ...kept,
      sentAt: Date.now() - 1000,
      savedAt: Date.now() - 1000,
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    server = confirmedOnline(() =>
      Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      }),
    );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const answer = await failingRead("/api/v1/views/mine");
    expect(answer.headers.has(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBe(false);
    expect(
      (await answer.json()).data.map((t: { title: string }) => t.title),
    ).toEqual(["Meu"]);
  });

  // NOTE: fazer-ai/projects#478.
  test("a kept list the replay rewrote is still behind a write confirmed after the replay", async () => {
    seed("/api/v1/views/mine", { data: [{ ...TASK }] });
    const users7 = users.get("7");
    const kept = users7?.get("GET /api/v1/views/mine ") as object;
    users7?.set("GET /api/v1/views/mine ", {
      ...kept,
      sentAt: Date.now() - 1000,
      savedAt: Date.now() - 1000,
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    server = confirmedOnline(() =>
      Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      }),
    );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    // NOTE: another write confirmed online, which the list does not carry.
    await new Promise((resolve) => setTimeout(resolve, 2));
    await cache.offlineCaching((async () =>
      Response.json({ ok: true })) as unknown as typeof fetch)(
      "http://localhost/api/v1/views",
      { method: "POST", body: "{}" },
    );
    const answer = await failingRead("/api/v1/views/mine");
    expect(answer.headers.has(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBe(true);
  });

  // NOTE: fazer-ai/projects#478.
  test("a task's copy the replay rewrote is not held as behind the write it carries", async () => {
    seed("/api/v1/tasks/12", { ...TASK });
    const users7 = users.get("7");
    const kept = users7?.get("GET /api/v1/tasks/12 ") as object;
    users7?.set("GET /api/v1/tasks/12 ", {
      ...kept,
      sentAt: Date.now() - 1000,
      savedAt: Date.now() - 1000,
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    server = confirmedOnline(() =>
      Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      }),
    );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const answer = await failingRead("/api/v1/tasks/12");
    expect(answer.headers.has(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBe(false);
    expect((await answer.json()).title).toBe("Meu");
  });

  // NOTE: Codex r1 on #510.
  test("a kept list the replay rewrote is still behind a write confirmed before the replay, since it was read", async () => {
    seed("/api/v1/views/mine", { data: [{ ...TASK }] });
    const users7 = users.get("7");
    const kept = users7?.get("GET /api/v1/views/mine ") as object;
    users7?.set("GET /api/v1/views/mine ", {
      ...kept,
      sentAt: Date.now() - 1000,
      savedAt: Date.now() - 1000,
    });
    // NOTE: a write confirmed online after that read, which the list does not carry.
    await cache.offlineCaching((async () =>
      Response.json({ ok: true })) as unknown as typeof fetch)(
      "http://localhost/api/v1/views",
      { method: "POST", body: "{}" },
    );
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    server = confirmedOnline(() =>
      Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      }),
    );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const answer = await failingRead("/api/v1/views/mine");
    expect(answer.headers.has(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBe(true);
  });

  // NOTE: Codex r1 on #510.
  test("a write confirmed in the same millisecond as the replay is not carried by the replay's copy", async () => {
    seed("/api/v1/views/mine", { data: [{ ...TASK }] });
    const users7 = users.get("7");
    const kept = users7?.get("GET /api/v1/views/mine ") as object;
    const now = Date.now();
    users7?.set("GET /api/v1/views/mine ", {
      ...kept,
      sentAt: now - 1000,
      savedAt: now - 1000,
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    const realNow = Date.now;
    Date.now = () => now;
    try {
      server = async () => {
        // NOTE: another write confirmed in the same tick as the replay's.
        await cache.offlineCaching((async () =>
          Response.json({ ok: true })) as unknown as typeof fetch)(
          "http://localhost/api/v1/views",
          { method: "POST", body: "{}" },
        );
        return confirmedOnline(() =>
          Response.json({
            ...TASK,
            title: "Meu",
            updatedAt: "2026-10-15T11:00:00.000Z",
          }),
        )();
      };
      offline.on = false;
      await queue.replayQueue();
    } finally {
      Date.now = realNow;
    }
    expect(queue.queuedWritesNow()).toEqual([]);
    const answer = await failingRead("/api/v1/views/mine");
    expect(answer.headers.has(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBe(true);
  });

  // NOTE: fazer-ai/projects#478.
  test("a kept list the replay did not rewrite stays behind the write the replay confirmed", async () => {
    const map = users.get("7") ?? new Map();
    map.set("GET /api/v1/views/mine ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [{ ...TASK, id: "13", title: "Outra" }] }),
      savedAt: Date.now() - 1000,
      sentAt: Date.now() - 1000,
    });
    users.set("7", map);
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    server = confirmedOnline(() =>
      Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      }),
    );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const answer = await failingRead("/api/v1/views/mine");
    expect(answer.headers.has(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBe(true);
  });

  test("a read the queue does not change keeps its mark of a write confirmed after it", async () => {
    const map = users.get("7") ?? new Map();
    map.set("GET /api/v1/views/mine ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [{ ...TASK, id: "13", title: "Outra" }] }),
      savedAt: Date.now() - 1000,
      sentAt: Date.now() - 1000,
    });
    users.set("7", map);
    await cache.offlineCaching((async () =>
      Response.json({ ok: true })) as unknown as typeof fetch)(
      "http://localhost/api/v1/views",
      { method: "POST", body: "{}" },
    );
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    const answer = await cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)("http://localhost/api/v1/views/mine");
    expect(answer.headers.has(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBe(true);
  });

  // NOTE: Codex r75 on #438.
  test("a replayed comment stays out of a thread read after it went", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 0 });
    offline.on = true;
    await tasks.postComment("12", "oi", "kc");
    const key = "GET /api/v1/tasks/12/comments?limit=200&offset=0 ";
    server = () => {
      // NOTE: saved, then deleted; the thread read since has it not.
      const later = Date.now() + 5;
      users.get("7")?.set(key, {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: [], total: 0, limit: 200, offset: 0 }),
        savedAt: later,
        sentAt: later,
      });
      return Response.json(
        { id: "c1", body: "oi", reactions: [] },
        { status: 201 },
      );
    };
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get(key) as { body: string };
    expect(JSON.parse(kept.body).data).toEqual([]);
  });

  // NOTE: Codex r76 on #438.
  test("an older page of a thread with a comment waiting is not answered by the queue", async () => {
    offline.on = true;
    await tasks.postComment("12", "oi", "kc");
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    await expect(
      read("http://localhost/api/v1/tasks/12/comments?limit=200&offset=200"),
    ).rejects.toThrow();
  });

  // NOTE: Codex r77 on #438.
  test("a comment sent once with no answer stays out of a thread read since", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 0 });
    offline.on = true;
    await tasks.postComment("12", "oi", "kc");
    server = () => "offline";
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // NOTE: it landed, was deleted, and the thread read since has it not.
    const key = "GET /api/v1/tasks/12/comments?limit=200&offset=0 ";
    users.get("7")?.set(key, {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [], total: 0, limit: 200, offset: 0 }),
      savedAt: Date.now(),
      sentAt: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    server = () =>
      // NOTE: the key's ledger answers it.
      Response.json(
        { id: "c1", body: "oi", reactions: [] },
        { status: 201, headers: { "idempotent-replayed": "true" } },
      );
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const kept = users.get("7")?.get(key) as { body: string };
    expect(JSON.parse(kept.body).data).toEqual([]);
  });

  test("a comment that replayed tells its thread to reread", async () => {
    const told: unknown[] = [];
    const stop = queue.onCommentReplayed((target) => told.push(target));
    offline.on = true;
    await tasks.postComment("12", "oi", "kc");
    server = () => Response.json({ id: "c1" }, { status: 201 });
    await queue.replayQueue();
    stop();
    expect(told).toEqual([{ type: "TASK", id: "12" }]);
  });

  test.each(["/api/v1/people", "/api/v1/projects/5/people"])(
    "an assignee comes from the people lists the picker kept, whatever their query (%s)",
    async (path) => {
      const map = users.get("7") ?? new Map();
      map.set(`GET ${path}?kind=HUMAN&limit=50 `, {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: [{ id: "9", handle: "lucas", name: "Lucas" }],
        }),
        savedAt: Date.now(),
      });
      users.set("7", map);
      offline.on = true;
      const shown = await tasks.patchTask(
        "12",
        { assigneeIds: ["9"] } as never,
        "k1",
      );
      expect((shown.assignees as { id: string }[]).map((a) => a.id)).toEqual([
        "9",
      ]);
    },
  );

  // NOTE: Codex r4 on #438.
  test("a write whose request fails after someone else signed in is not queued for them", async () => {
    users.set(
      "8",
      new Map([
        [
          "GET /api/v1/me ",
          {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              user: { id: "8", handle: "bia", name: "Bia" },
            }),
            savedAt: Date.now(),
          },
        ],
      ]),
    );
    offline.on = true;
    during = () => localStorage.setItem("@app:offline-user", "8");
    await expect(tasks.createTask({ title: "de A" }, "k1")).rejects.toThrow();
    expect(queue.queuedWritesNow()).toEqual([]);
    expect(
      [...(users.get("8")?.keys() ?? [])].filter((k) => k.startsWith("#")),
    ).toEqual([]);
  });

  test("a task seen only in a list is completed offline from that list's copy", async () => {
    users.get("7")?.delete("GET /api/v1/tasks/12 ");
    const map = users.get("7") ?? new Map();
    map.set("GET /api/v1/views/mine?offset=0 ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [{ ...TASK, title: "da lista" }],
        total: 1,
      }),
      savedAt: Date.now(),
    });
    users.set("7", map);
    offline.on = true;
    const done = (await tasks.completeTask("12", "kc")) as unknown as {
      task: Record<string, unknown>;
    };
    expect(done.task.title).toBe("da lista");
    expect(queue.queuedWritesNow()).toHaveLength(1);
  });

  test("a write added while the last one is being removed is sent in the same reconnect", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "a" }, "k1");
    const store = users.get("7") as Map<string, unknown>;
    const originalDelete = store.delete.bind(store);
    let added: Promise<unknown> | null = null;
    store.delete = (key: string) => {
      if (key.startsWith("#q/") && !added)
        added = tasks.patchTask("12", { title: "b" }, "k2");
      return originalDelete(key);
    };
    server = (req) =>
      Response.json({
        ...TASK,
        ...req.body,
        updatedAt: `2026-10-15T1${sent.length}:00:00.000Z`,
      });
    await queue.replayQueue();
    await added;
    for (let i = 0; i < 10 && queue.queuedWritesNow().length > 0; i++)
      await settle();
    expect(sent.map((s) => s.body.title)).toEqual(["a", "b"]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a replayed write leaves the server's task as its copy, so the next offline edit starts from it", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "a" }, "k1");
    server = () =>
      Response.json({
        ...TASK,
        title: "a",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    await queue.replayQueue();
    await tasks.patchTask("12", { title: "b" }, "k2");
    expect(queue.queuedWritesNow()[0]?.body.ifUpdatedAt).toBe(
      "2026-10-15T11:00:00.000Z",
    );
  });

  // NOTE: Codex r5 on #438.
  test("adding and removing labels and people offline shows on the task", async () => {
    seed("/api/v1/tasks/12", {
      ...TASK,
      labels: [{ id: "l1", title: "a" }],
      assignees: [{ id: "7", handle: "ana" }],
    });
    seed("/api/v1/labels", [
      { id: "l1", title: "a" },
      { id: "l2", title: "b" },
    ]);
    offline.on = true;
    const shown = await tasks.patchTask(
      "12",
      {
        addLabelIds: ["l2"],
        removeLabelIds: ["l1"],
        removeAssigneeIds: ["7"],
      } as never,
      "k1",
    );
    expect((shown.labels as { id: string }[]).map((l) => l.id)).toEqual(["l2"]);
    expect(shown.assignees).toEqual([]);
  });

  test("a 409 whose task already has the labels added and removed is the first attempt having landed", async () => {
    offline.on = true;
    await tasks.patchTask(
      "12",
      { addLabelIds: ["l2"], occurrence: null } as never,
      "k1",
    );
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            labels: [{ id: "l2" }],
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a refusal hands the screens the server's task, or asks them to reread", async () => {
    const told: unknown[] = [];
    const stop = queue.onServerTask((task) => told.push(task));
    offline.on = true;
    await tasks.reopenTask("12", "kr");
    server = () => Response.json({ error: "Not undoable" }, { status: 422 });
    await queue.replayQueue();
    stop();
    expect(told).toEqual([null]);
  });

  // NOTE: Codex r6 on #438.
  test("a create offline takes its project from the tree the sidebar kept, and is refused without one", async () => {
    offline.on = true;
    const made = (await tasks.createTask(
      { title: "Nova", projectId: "5" } as never,
      "k1",
    )) as unknown as Record<string, unknown>;
    expect(made.project).toMatchObject({ id: "5", title: "Comercial" });
    await expect(
      tasks.createTask({ title: "Sem", projectId: "77" } as never, "k2"),
    ).rejects.toThrow();
  });

  test("a draft retried under its key after the day turned sends the dates it was first sent with", async () => {
    seed("/api/v1/me", {
      user: {
        id: "7",
        handle: "ana",
        name: "Ana",
        timezone: "America/Sao_Paulo",
      },
    });
    await tasks.createTask({ title: "a", dueAt: "today" } as never, "kd");
    const first = posted[0]?.dueAt;
    const RealDate = Date;
    const later = RealDate.now() + 2 * 24 * 60 * 60 * 1000;
    globalThis.Date = class extends RealDate {
      constructor(...args: unknown[]) {
        super(...((args.length ? args : [later]) as [number]));
      }
      static override now() {
        return later;
      }
    } as DateConstructor;
    try {
      await tasks.createTask({ title: "a", dueAt: "today" } as never, "kd");
    } finally {
      globalThis.Date = RealDate;
    }
    expect(posted[1]?.dueAt).toBe(first);
  });

  // NOTE: Codex r7 on #438.
  test("a write made by one person is not kept once someone else is signed in when the queue takes it", async () => {
    users.set(
      "8",
      new Map([
        [
          "GET /api/v1/tasks/12 ",
          {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(TASK),
            savedAt: Date.now(),
          },
        ],
      ]),
    );
    localStorage.setItem("@app:offline-user", "8");
    expect(
      await queue.queuePatch("12", { title: "de A" }, "k1", true, "7"),
    ).toBeNull();
    expect(
      [...(users.get("8")?.keys() ?? [])].filter((k) => k.startsWith("#")),
    ).toEqual([]);
  });

  test("a task with a comment waiting counts it, so its thread is read", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 0 });
    offline.on = true;
    await tasks.postComment("12", "primeiro", "kc");
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const task = await (await read("http://localhost/api/v1/tasks/12")).json();
    expect(task.commentsCount).toBe(1);
  });

  // NOTE: Codex r8 on #438.
  test("an edit behind a completion is a conflict when someone changed its field in between", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kc");
    await tasks.patchTask("12", { title: "meu" }, "kp");
    server = (req) =>
      req.path.endsWith("/complete")
        ? Response.json({
            task: {
              ...TASK,
              title: "de outro",
              isOpen: false,
              updatedAt: "2026-10-15T11:00:00.000Z",
            },
            rolled: null,
          })
        : Response.json({ ...TASK, title: "meu" });
    await queue.replayQueue();
    expect(sent.map((s) => s.path)).toEqual(["/api/v1/tasks/12/complete"]);
    const [left] = queue.queuedWritesNow();
    expect(left?.failure?.status).toBe(409);
    expect(left?.failure?.current?.title).toBe("de outro");
  });

  test("an edit loaded before the write it was made after still goes second", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kc");
    await tasks.patchTask("12", { title: "depois" }, "kp");
    // NOTE: two tabs in one tick: the same `at`, and ids that sort the edit first.
    const store = users.get("7") as Map<string, { body: string }>;
    for (const [key, value] of [...store.entries()]) {
      if (!key.startsWith("#q/")) continue;
      const write = JSON.parse(value.body);
      store.delete(key);
      write.at = 1;
      write.id = write.kind === "patch" ? "a" : "b";
      store.set(`#q/000000000000001/${write.id}`, {
        ...value,
        body: JSON.stringify(write),
      });
      if (write.kind === "patch") write.after = "b";
    }
    const patchKey = "#q/000000000000001/a";
    const patch = JSON.parse(store.get(patchKey)?.body ?? "{}");
    patch.after = "b";
    store.set(patchKey, {
      ...(store.get(patchKey) as { body: string }),
      body: JSON.stringify(patch),
    });
    queue.resetOfflineQueueForTests();
    server = (req) =>
      req.path.endsWith("/complete")
        ? Response.json({
            task: {
              ...TASK,
              isOpen: false,
              updatedAt: "2026-10-15T11:00:00.000Z",
            },
            rolled: null,
          })
        : Response.json({ ...TASK, title: "depois" });
    await queue.replayQueue();
    expect(sent.map((s) => s.path)).toEqual([
      "/api/v1/tasks/12/complete",
      "/api/v1/tasks/12",
    ]);
    expect(sent[1]?.body.ifUpdatedAt).toBe("2026-10-15T11:00:00.000Z");
  });

  // NOTE: Codex r31 on #438.
  test("a date edit is made on the version the row showed, not a newer one only a read brought", async () => {
    const {
      changeDates,
      patchFields,
      recordTaskRead,
      resetTaskMutationsForTests,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    seed("/api/v1/tasks/12", {
      ...TASK,
      updatedAt: "2026-10-15T12:00:00.000Z",
    });
    await patchFields("12", { priority: 1 });
    recordTaskRead("12", {
      ...TASK,
      updatedAt: "2026-10-15T12:00:00.000Z",
    } as never);
    offline.on = true;
    await changeDates(TASK as never, { dueAt: "2026-10-20" });
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T10:00:00.000Z");
  });

  const day = (shift: number) =>
    new Date(Date.now() + shift * 86_400_000).toISOString().slice(0, 10);
  function seedTodayAndUpcoming(task: Record<string, unknown>) {
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    seed("/api/v1/tasks/12", task);
    seed("/api/v1/views/mine/today", {
      overdue: [],
      today: [{ ...task, reason: "due" }],
      inProgress: [],
      awaitingReview: [],
      waiting: [],
      counts: {
        overdue: 0,
        today: 1,
        todayTotal: 1,
        inProgress: 0,
        awaitingReview: 0,
        waiting: 0,
      },
    });
    seed("/api/v1/views/mine/upcoming", {
      days: [
        { date: day(1), tasks: [] },
        { date: day(2), tasks: [] },
      ],
      total: 0,
    });
  }
  const readOffline = async (path: string) => {
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    return (await read(`http://localhost${path}`)).json();
  };

  test("someone else's task assigned to me comes into a kept Upcoming when postponed there", async () => {
    setSystemTime(MIDDAY);
    seedTodayAndUpcoming({
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "9",
      review: null,
      projectId: "5",
      dueAt: `${day(0)}T12:00:00.000Z`,
    });
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kot");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
  });

  // NOTE: Codex r81 on #438.
  test("a task created offline for tomorrow shows in a kept Upcoming", async () => {
    setSystemTime(MIDDAY);
    seedTodayAndUpcoming({ ...TASK, dueAt: null });
    offline.on = true;
    const made = (await tasks.createTask(
      { title: "Nova", projectId: "5", dueAt: day(1) } as never,
      "kn",
    )) as { id: string };
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      made.id,
    ]);
  });

  // NOTE: fazer-ai/projects#1499: the screens send their view's own filter with the read.
  describe("a task created offline, on the screens' own reads", () => {
    const screen = async (
      view: "today" | "upcoming",
      query: { text?: string } = {},
    ) => {
      const filter = boardFilter(
        view === "today" ? todayFilter() : upcomingFilter(),
        { show: "open", mine: false, text: query.text ?? "" },
      );
      const path = `/api/v1/views/mine/${view}?filter=${encodeURIComponent(JSON.stringify(filter))}`;
      const bare = users.get("7")?.get(`GET /api/v1/views/mine/${view} `) as {
        body: string;
      };
      seed(path, JSON.parse(bare.body));
      return readOffline(path);
    };
    const titles = (rows: { title: string }[]) => rows.map((t) => t.title);

    test("due today it is in Today, counted, and out of Next 7 days", async () => {
      setSystemTime(MIDDAY);
      seedTodayAndUpcoming({ ...TASK, dueAt: `${day(0)}T12:00:00.000Z` });
      offline.on = true;
      await tasks.createTask({ title: "Nova", dueAt: "today" } as never, "kd");
      const today = await screen("today");
      expect(titles(today.today)).toContain("Nova");
      expect(today.counts).toMatchObject({ today: 2, todayTotal: 2 });
      const upcoming = await screen("upcoming");
      expect(upcoming.days.flatMap((d: { tasks: [] }) => d.tasks)).toEqual([]);
    });

    test("due tomorrow it is on its day, counted, and out of Today", async () => {
      setSystemTime(MIDDAY);
      seedTodayAndUpcoming({ ...TASK, dueAt: `${day(0)}T12:00:00.000Z` });
      offline.on = true;
      await tasks.createTask(
        { title: "Nova", dueAt: "tomorrow" } as never,
        "km",
      );
      const upcoming = await screen("upcoming");
      expect(titles(upcoming.days[0].tasks)).toEqual(["Nova"]);
      expect(upcoming.total).toBe(1);
      expect(titles((await screen("today")).today)).not.toContain("Nova");
    });

    test("a search on the screen, someone else's task and one with no date stay out", async () => {
      setSystemTime(MIDDAY);
      seedTodayAndUpcoming({ ...TASK, dueAt: `${day(0)}T12:00:00.000Z` });
      seed("/api/v1/people", {
        data: [{ id: "9", handle: "lucas", name: "Lucas" }],
      });
      offline.on = true;
      await tasks.createTask({ title: "Nova", dueAt: "today" } as never, "k1");
      await tasks.createTask({ title: "Sem data" } as never, "k2");
      await tasks.createTask(
        { title: "De outra", dueAt: "today", assigneeIds: ["9"] } as never,
        "k3",
      );
      expect(titles((await screen("today")).today)).toEqual([
        TASK.title,
        "Nova",
      ]);
      expect(titles((await screen("today", { text: "x" })).today)).toEqual([
        TASK.title,
      ]);
    });

    test("a task waiting on a review, or completed, does not come in with its new date", async () => {
      setSystemTime(MIDDAY);
      const later = {
        ...TASK,
        assignees: [{ id: "7", handle: "ana", name: "Ana" }],
        createdById: "7",
        projectId: "5",
        dueAt: `${day(3)}T12:00:00.000Z`,
      };
      const empty = (task: Record<string, unknown>) => {
        seedTodayAndUpcoming(task);
        const kept = users.get("7")?.get("GET /api/v1/views/mine/today ") as {
          body: string;
        };
        seed("/api/v1/views/mine/today", {
          ...JSON.parse(kept.body),
          today: [],
        });
      };
      empty({ ...later, review: { id: "1" } });
      offline.on = true;
      await tasks.patchTask("12", { dueAt: day(0) }, "kv");
      expect((await screen("today")).today).toEqual([]);
      await tasks.patchTask("12", { dueAt: day(1) }, "kw");
      expect(titles((await screen("upcoming")).days[0].tasks)).toEqual([
        TASK.title,
      ]);
      await tasks.completeTask("12", "kc");
      expect((await screen("upcoming")).days[0].tasks).toEqual([]);
    });

    test("refused, it stays in Today", async () => {
      setSystemTime(MIDDAY);
      seedTodayAndUpcoming({ ...TASK, dueAt: `${day(0)}T12:00:00.000Z` });
      offline.on = true;
      await tasks.createTask({ title: "Nova", dueAt: "today" } as never, "kr");
      server = () => Response.json({ error: "Não pode" }, { status: 422 });
      offline.on = false;
      await queue.replayQueue();
      expect(queue.queuedWritesNow()[0]?.state).toBe("failed");
      expect(titles((await screen("today")).today)).toContain("Nova");
    });
  });

  test("a task completed offline leaves a kept Upcoming", async () => {
    const mine = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      dueAt: `${day(1)}T12:00:00.000Z`,
    };
    seedTodayAndUpcoming(mine);
    seed("/api/v1/views/mine/upcoming", {
      days: [
        { date: day(1), tasks: [mine] },
        { date: day(2), tasks: [] },
      ],
      total: 1,
    });
    offline.on = true;
    await tasks.completeTask("12", "kc");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks).toEqual([]);
    expect(upcoming.total).toBe(0);
  });

  test("a status change into done made offline answers a task marked as waiting", async () => {
    const { completeWithStatus, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    offline.on = true;
    const result = await completeWithStatus("12", "2", null, TASK.updatedAt);
    expect(queue.isQueuedResult(result.task)).toBe(true);
  });

  // NOTE: Codex r58 on #438.
  test("a replayed postpone does not bring the task into an Upcoming read since without it", async () => {
    const mine = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      dueAt: `${day(0)}T12:00:00.000Z`,
    };
    seedTodayAndUpcoming(mine);
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kru");
    server = () => {
      // NOTE: someone moved it out after the postpone; the task and the Upcoming read since say so.
      const later = Date.now() + 5;
      users.get("7")?.set("GET /api/v1/tasks/12 ", {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...mine,
          dueAt: `${day(9)}T12:00:00.000Z`,
          updatedAt: "2026-10-15T12:00:00.000Z",
        }),
        savedAt: later,
        sentAt: later,
      });
      users.get("7")?.set("GET /api/v1/views/mine/upcoming ", {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          days: [
            { date: day(1), tasks: [] },
            { date: day(2), tasks: [] },
          ],
          total: 0,
        }),
        savedAt: later,
        sentAt: later,
      });
      return Response.json({
        ...mine,
        dueAt: `${day(1)}T12:00:00.000Z`,
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    };
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get("GET /api/v1/views/mine/upcoming ") as {
      body: string;
    };
    expect(JSON.parse(kept.body).days[0].tasks).toEqual([]);
  });

  // NOTE: Codex r59 on #438.
  test("a replayed completion leaves an open list read while it was out", async () => {
    const { activeProjectFilter, mineFilter, openFilter } = await import(
      "@/shared/view-filters"
    );
    const filter = { and: [openFilter(), mineFilter(), activeProjectFilter()] };
    const path = `/api/v1/views/mine?filter=${encodeURIComponent(JSON.stringify(filter))}`;
    seed(path, { data: [{ ...TASK, due: "noDate" }], total: 1 });
    offline.on = true;
    await tasks.completeTask("12", "kcl");
    server = () => {
      // NOTE: a read sent after the completion went, answered before it committed: still open.
      const later = Date.now() + 5;
      users.get("7")?.set(`GET ${path} `, {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: [{ ...TASK, due: "noDate" }], total: 1 }),
        savedAt: later,
        sentAt: later,
      });
      return Response.json({
        task: { ...TASK, isOpen: false, updatedAt: "2026-10-15T11:00:00.000Z" },
        rolled: null,
      });
    };
    offline.on = false;
    await queue.replayQueue();
    const page = await readOffline(path);
    expect(page.data).toEqual([]);
    expect(page.total).toBe(0);
  });

  test("a write goes nowhere while the queue kept here cannot be read", async () => {
    await queue.refreshQueue();
    failList = true;
    await expect(
      tasks.patchTask("12", { title: "Direto" }, "kdir"),
    ).rejects.toThrow();
    failList = false;
    expect(sent).toEqual([]);
  });

  // NOTE: Codex r61 on #438.
  test("a list a replay rewrote is dated no earlier than the replay's request", async () => {
    seed("/api/v1/views/mine", { data: [{ ...TASK }], total: 1 });
    const kept = users.get("7")?.get("GET /api/v1/views/mine ") as {
      sentAt?: number;
    };
    kept.sentAt = 1;
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    const before = Date.now();
    server = () =>
      Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    const after = users.get("7")?.get("GET /api/v1/views/mine ") as {
      sentAt: number;
      body: string;
    };
    expect(JSON.parse(after.body).data[0].title).toBe("Meu");
    expect(after.sentAt).toBeGreaterThanOrEqual(before);
  });

  test("a replayed postpone does not bring a task refused since into a kept Upcoming", async () => {
    const mine = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      dueAt: `${day(0)}T12:00:00.000Z`,
    };
    seedTodayAndUpcoming(mine);
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kru");
    server = () => {
      const later = Date.now() + 5;
      users.get("7")?.set("GET /api/v1/tasks/12 ", {
        status: 404,
        contentType: null,
        body: "",
        savedAt: later,
        sentAt: later,
        gone: true,
      });
      return Response.json({
        ...mine,
        dueAt: `${day(1)}T12:00:00.000Z`,
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    };
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get("GET /api/v1/views/mine/upcoming ") as {
      body: string;
    };
    expect(JSON.parse(kept.body).days[0].tasks).toEqual([]);
  });

  test("a replayed create is not counted again in a long list read after it went", async () => {
    offline.on = true;
    await tasks.createTask({ title: "Nova", projectId: "5" } as never, "kc");
    const search = { filter: { field: "project", op: "eq", value: "5" } };
    const key = `POST /api/v1/tasks/search ${JSON.stringify(search)}`;
    server = () => {
      const later = Date.now() + 5;
      users.get("7")?.set(key, {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: [{ ...TASK, id: "40", projectId: "5" }],
          total: 251,
          limit: 1,
          offset: 0,
        }),
        savedAt: later,
        sentAt: later,
      });
      return Response.json(
        { ...TASK, id: "99", title: "Nova", projectId: "5" },
        { status: 201 },
      );
    };
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get(key) as { body: string };
    expect(JSON.parse(kept.body).total).toBe(251);
  });

  // NOTE: Codex r62 on #438.
  test("a read sent while a replay was out, answering after it, keeps the newer task", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    let answerRead: (response: Response) => void = () => {};
    let reading: Promise<Response> | null = null;
    server = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      reading = cache.offlineCaching(
        (() =>
          new Promise<Response>((resolve) => {
            answerRead = resolve;
          })) as unknown as typeof fetch,
      )("http://localhost/api/v1/tasks/12");
      return Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    };
    offline.on = false;
    await queue.replayQueue();
    answerRead(
      Response.json({
        ...TASK,
        title: "Do colega",
        updatedAt: "2026-10-15T12:00:00.000Z",
      }),
    );
    await reading;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const kept = users.get("7")?.get("GET /api/v1/tasks/12 ") as {
      body: string;
    };
    expect(JSON.parse(kept.body).title).toBe("Do colega");
  });

  test("keeping the server's task moved to another project takes it out of the first one's list", async () => {
    const search = { filter: { field: "project", op: "eq", value: "5" } };
    const key = `POST /api/v1/tasks/search ${JSON.stringify(search)}`;
    users.get("7")?.set(key, {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [{ ...TASK, projectId: "5" }],
        total: 1,
      }),
      savedAt: Date.now(),
      sentAt: Date.now(),
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            projectId: "6",
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    const [write] = queue.queuedWritesNow();
    await queue.dismissWrite(String(write?.key));
    const kept = users.get("7")?.get(key) as { body: string };
    expect(JSON.parse(kept.body).data).toEqual([]);
  });

  // NOTE: Codex r63 on #438.
  test("a replayed reassignment takes the task out of a kept Today", async () => {
    const mine = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      dueAt: `${day(0)}T12:00:00.000Z`,
    };
    seedTodayAndUpcoming(mine);
    // NOTE: Today's answer carries its total too (Codex r64 on #438).
    const seeded = users.get("7")?.get("GET /api/v1/views/mine/today ") as {
      body: string;
    };
    seeded.body = JSON.stringify({ ...JSON.parse(seeded.body), total: 1 });
    offline.on = true;
    await tasks.patchTask("12", { assigneeIds: ["9"] } as never, "kra");
    server = () =>
      Response.json({
        ...mine,
        assignees: [{ id: "9", handle: "lucas", name: "Lucas" }],
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get("GET /api/v1/views/mine/today ") as {
      body: string;
    };
    const today = JSON.parse(kept.body);
    expect(today.today).toEqual([]);
    expect(today.counts.today).toBe(0);
    expect(today.counts.todayTotal).toBe(0);
    expect(today.total).toBe(0);
  });

  test("a replayed reopen superseded by a newer completion stays out of a kept open list", async () => {
    const { activeProjectFilter, mineFilter, openFilter } = await import(
      "@/shared/view-filters"
    );
    const filter = { and: [openFilter(), mineFilter(), activeProjectFilter()] };
    const path = `/api/v1/views/mine?filter=${encodeURIComponent(JSON.stringify(filter))}`;
    seed(path, { data: [], total: 0 });
    seed("/api/v1/tasks/12", { ...TASK, isOpen: false, createdById: "7" });
    offline.on = true;
    await tasks.reopenTask("12", "kro");
    server = () => {
      const later = Date.now() + 5;
      users.get("7")?.set("GET /api/v1/tasks/12 ", {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...TASK,
          createdById: "7",
          isOpen: false,
          updatedAt: "2026-10-15T12:00:00.000Z",
        }),
        savedAt: later,
        sentAt: later,
      });
      return Response.json({
        ...TASK,
        createdById: "7",
        projectId: "5",
        isOpen: true,
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    };
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get(`GET ${path} `) as { body: string };
    expect(JSON.parse(kept.body).data).toEqual([]);
  });

  // NOTE: Codex r66 on #438.
  test("a replayed reopen leaves a whole open list read since without it", async () => {
    const { activeProjectFilter, mineFilter, openFilter } = await import(
      "@/shared/view-filters"
    );
    const filter = { and: [openFilter(), mineFilter(), activeProjectFilter()] };
    const path = `/api/v1/views/mine?filter=${encodeURIComponent(JSON.stringify(filter))}`;
    seed(path, { data: [], total: 0 });
    seed("/api/v1/tasks/12", { ...TASK, isOpen: false, createdById: "7" });
    offline.on = true;
    await tasks.reopenTask("12", "kro");
    server = () => {
      // NOTE: someone completed it again; the open list read after the reopen went says so.
      const later = Date.now() + 5;
      users.get("7")?.set(`GET ${path} `, {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: [], total: 0 }),
        savedAt: later,
        sentAt: later,
      });
      return Response.json({
        ...TASK,
        createdById: "7",
        projectId: "5",
        isOpen: true,
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    };
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get(`GET ${path} `) as { body: string };
    expect(JSON.parse(kept.body)).toMatchObject({ data: [], total: 0 });
  });

  // NOTE: Codex r67 on #438.
  test("a create sent once with no answer is not counted again in a long list read since", async () => {
    offline.on = true;
    await tasks.createTask({ title: "Nova", projectId: "5" } as never, "kc");
    // NOTE: the first send goes, and its answer is lost.
    server = () => "offline";
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const search = { filter: { field: "project", op: "eq", value: "5" } };
    const key = `POST /api/v1/tasks/search ${JSON.stringify(search)}`;
    users.get("7")?.set(key, {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [{ ...TASK, id: "40", projectId: "5" }],
        total: 251,
        limit: 1,
        offset: 0,
      }),
      savedAt: Date.now(),
      sentAt: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    server = () =>
      Response.json(
        { ...TASK, id: "99", title: "Nova", projectId: "5" },
        { status: 201, headers: { "idempotent-replayed": "true" } },
      );
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const kept = users.get("7")?.get(key) as { body: string };
    expect(JSON.parse(kept.body).total).toBe(251);
  });

  // NOTE: Codex r70 on #438.
  test("a replayed postpone stays out of an Upcoming read after it went, with no newer task copy", async () => {
    const mine = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      dueAt: `${day(0)}T12:00:00.000Z`,
    };
    seedTodayAndUpcoming(mine);
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kru");
    server = () => {
      const later = Date.now() + 5;
      users.get("7")?.set("GET /api/v1/views/mine/upcoming ", {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          days: [
            { date: day(1), tasks: [] },
            { date: day(2), tasks: [] },
          ],
          total: 0,
        }),
        savedAt: later,
        sentAt: later,
      });
      return Response.json({
        ...mine,
        dueAt: `${day(1)}T12:00:00.000Z`,
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    };
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get("GET /api/v1/views/mine/upcoming ") as {
      body: string;
    };
    expect(JSON.parse(kept.body).days[0].tasks).toEqual([]);
  });

  // NOTE: Codex r82 on #438.
  test("a task reopened offline comes back into a kept Upcoming", async () => {
    setSystemTime(MIDDAY);
    const done = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      dueAt: `${day(1)}T12:00:00.000Z`,
      statusId: "2",
      status: { id: "2", name: "Done", category: "DONE" },
      isOpen: false,
      doneAt: "2026-10-15T10:00:00.000Z",
    };
    seedTodayAndUpcoming(done);
    offline.on = true;
    await tasks.reopenTask("12", "kro");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
  });

  test("a replayed create keeps its task in the kept Upcoming it showed in", async () => {
    setSystemTime(MIDDAY);
    seedTodayAndUpcoming({ ...TASK });
    offline.on = true;
    await tasks.createTask(
      { title: "Nova", projectId: "5", dueAt: day(1) } as never,
      "kcu",
    );
    server = () =>
      Response.json(
        {
          ...TASK,
          id: "99",
          title: "Nova",
          projectId: "5",
          assignees: [{ id: "7", handle: "ana", name: "Ana" }],
          createdById: "7",
          review: null,
          dueAt: `${day(1)}T12:00:00.000Z`,
        },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const kept = users.get("7")?.get("GET /api/v1/views/mine/upcoming ") as {
      body: string;
    };
    expect(
      JSON.parse(kept.body).days[0].tasks.map((t: { id: string }) => t.id),
    ).toEqual(["99"]);
  });

  test("a reopen answered by its first send's ledger stays out of an Upcoming read since", async () => {
    const mine = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      dueAt: `${day(1)}T12:00:00.000Z`,
      isOpen: false,
    };
    seedTodayAndUpcoming(mine);
    offline.on = true;
    await tasks.reopenTask("12", "krl");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const at = Date.now();
    users.get("7")?.set("GET /api/v1/views/mine/upcoming ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        days: [
          { date: day(1), tasks: [] },
          { date: day(2), tasks: [] },
        ],
        total: 0,
      }),
      savedAt: at,
      sentAt: at,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    server = () =>
      Response.json(
        { ...mine, isOpen: true },
        { headers: { "idempotent-replayed": "true" } },
      );
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get("GET /api/v1/views/mine/upcoming ") as {
      body: string;
    };
    expect(JSON.parse(kept.body).days[0].tasks).toEqual([]);
  });

  // NOTE: Codex r84 on #438.
  test("a create run on its replay goes into a list read before it, after a first send that never reached the server", async () => {
    seed("/api/v1/views/mine", { data: [], total: 0 });
    offline.on = true;
    await tasks.createTask({ title: "Nova", projectId: "5" } as never, "kfr");
    await new Promise((resolve) => setTimeout(resolve, 5));
    // NOTE: the reread on reconnect, before the replay creates it.
    const at = Date.now();
    users.get("7")?.set("GET /api/v1/views/mine ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: [], total: 0 }),
      savedAt: at,
      sentAt: at,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    server = () =>
      Response.json(
        {
          ...TASK,
          id: "99",
          title: "Nova",
          projectId: "5",
          assignees: [{ id: "7", handle: "ana", name: "Ana" }],
          createdById: "7",
        },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const kept = users.get("7")?.get("GET /api/v1/views/mine ") as {
      body: string;
    };
    expect(JSON.parse(kept.body).data.map((t: { id: string }) => t.id)).toEqual(
      ["99"],
    );
  });

  // NOTE: Codex r93 on #438.
  test("a kept Today a queued edit takes a task out of marks the section counts it changed", async () => {
    seedTodayAndUpcoming({
      ...TASK,
      createdById: "9",
      review: null,
      projectId: "5",
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      dueAt: `${day(0)}T12:00:00.000Z`,
    });
    offline.on = true;
    await tasks.patchTask("12", { assigneeIds: [] } as never, "kts");
    const today = await readOffline("/api/v1/views/mine/today");
    expect(today.today).toEqual([]);
    expect(today.counts.today).toBe(0);
    expect(today.offlineSections).toMatchObject({ today: -1 });
  });

  // NOTE: Codex r95 on #438.
  test("a task I take offline comes into a kept Upcoming", async () => {
    setSystemTime(MIDDAY);
    seedTodayAndUpcoming({
      ...TASK,
      createdById: "9",
      review: null,
      projectId: "5",
      assignees: [],
      dueAt: `${day(1)}T12:00:00.000Z`,
    });
    offline.on = true;
    await tasks.patchTask("12", { assigneeIds: ["7"] } as never, "kme");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
  });

  // NOTE: Codex r73 on #438.
  test("a task due today postponed while it starts today stays in Today, starting today", async () => {
    setSystemTime(MIDDAY);
    seedTodayAndUpcoming({
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      startAt: `${day(0)}T09:00:00.000Z`,
      dueAt: `${day(0)}T12:00:00.000Z`,
    });
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kst");
    const today = await readOffline("/api/v1/views/mine/today");
    expect(today.today).toEqual([
      expect.objectContaining({ id: "12", reason: "start" }),
    ]);
  });

  test("a replayed postpone keeps the task in the kept Upcoming it came into", async () => {
    setSystemTime(MIDDAY);
    const mine = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      dueAt: `${day(0)}T12:00:00.000Z`,
    };
    seedTodayAndUpcoming(mine);
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kru");
    server = () => Response.json({ ...mine, dueAt: `${day(1)}T12:00:00.000Z` });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
    const today = await readOffline("/api/v1/views/mine/today");
    expect(today.today).toEqual([]);
  });

  // NOTE: Codex r46 on #438.
  test("keeping the server's dates from a title conflict moves the task's row in a kept Upcoming", async () => {
    setSystemTime(MIDDAY);
    const mine = postponed({
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      dueAt: `${day(1)}T12:00:00.000Z`,
    });
    seedTodayAndUpcoming(mine);
    seed("/api/v1/views/mine/upcoming", {
      days: [
        { date: day(1), tasks: [mine] },
        { date: day(2), tasks: [] },
      ],
      total: 1,
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kzt");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...mine,
            dueAt: `${day(2)}T12:00:00.000Z`,
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    const [left] = queue.queuedWritesNow();
    await queue.dismissWrite(left?.key ?? "");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks).toEqual([]);
    expect(upcoming.days[1].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
  });

  test("a replayed comment a task reread already counted is not counted again", async () => {
    const posted = { id: "c9", body: "oi", entityType: "TASK", entityId: "12" };
    seed("/api/v1/tasks/12/comments?limit=200&offset=0", {
      data: [],
      total: 0,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postComment("12", "oi", "kcc");
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 1 });
    server = () => Response.json(posted, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await readOffline("/api/v1/tasks/12");
    expect(task.commentsCount).toBe(1);
  });

  // NOTE: Codex r45 on #438.
  test("a replay does not bring in again a task a kept Upcoming holds in a newer row", async () => {
    const mine = postponed({
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
    });
    seedTodayAndUpcoming(mine);
    seed("/api/v1/views/mine/upcoming", {
      days: [
        { date: day(1), tasks: [] },
        {
          date: day(2),
          tasks: [
            {
              ...mine,
              dueAt: `${day(2)}T12:00:00.000Z`,
              updatedAt: "2026-10-15T12:00:00.000Z",
            },
          ],
        },
      ],
      total: 1,
    });
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "knr");
    server = () =>
      Response.json({
        ...mine,
        dueAt: `${day(1)}T12:00:00.000Z`,
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks).toEqual([]);
    expect(upcoming.days[1].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
    expect(upcoming.total).toBe(1);
  });

  test("a task is not created offline without a status to show it with", async () => {
    users.get("7")?.delete("GET /api/v1/statuses?all=true ");
    offline.on = true;
    await expect(tasks.createTask({ title: "Nova" }, "kns")).rejects.toThrow();
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  // NOTE: Codex r44 on #438.
  test("a write under a created task's temporary id is serialized with the writes under its real id", async () => {
    const { isTaskBusy, patchFields, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kal");
    server = () =>
      Response.json({ ...made, id: "99", title: "Nova" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    const pending = patchFields(String(made.id), { priority: 1 });
    expect(isTaskBusy("99")).toBe(true);
    await pending;
  });

  // NOTE: Codex r102 on #438.
  test("a write under a task's real id waits for one still on its way under its temporary id", async () => {
    const { patchFields, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    const { enqueueForTask } = await import("@/client/lib/taskWriteQueue");
    resetTaskMutationsForTests();
    let release = () => {};
    const ahead = enqueueForTask(
      "offline-k9",
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    queue.resolveTemporaryIdForTests("offline-k9", "99");
    let reached = false;
    patchSent = () => {
      reached = true;
    };
    const after = patchFields("99", { priority: 2 });
    for (let i = 0; i < 5; i++) await settle();
    expect(reached).toBe(false);
    release();
    await ahead;
    await after;
    expect(reached).toBe(true);
  });

  // NOTE: Codex r103 on #438.
  test("a write under a task's temporary id waits for one still on its way under its real id", async () => {
    const { toggleDescriptionCheckbox, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    const { enqueueForTask } = await import("@/client/lib/taskWriteQueue");
    resetTaskMutationsForTests();
    let release = () => {};
    const ahead = enqueueForTask(
      "99",
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    queue.resolveTemporaryIdForTests("offline-k8", "99");
    // NOTE: the checkbox route is not stubbed here, so the write ends as soon as it runs.
    let ran = false;
    const after = toggleDescriptionCheckbox("offline-k8", {
      index: 0,
      checked: true,
      text: "ligar",
    }).catch(() => {
      ran = true;
    });
    for (let i = 0; i < 5; i++) await settle();
    expect(ran).toBe(false);
    release();
    await ahead;
    await after;
    expect(ran).toBe(true);
  });

  // NOTE: Codex r106 on #438. Another tab's sign-in holds the session lock while its answer sets the
  // cookie and before it names the person here: a write is not sent under that session.
  test("a write waiting while another tab signs someone else in is not sent under their session", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "de A" }, "k1");
    offline.on = false;
    let endSignIn = () => {};
    const signIn = new Promise<void>((resolve) => (endSignIn = resolve));
    let signingIn = true;
    const locks = {
      async request(
        name: string,
        options: unknown,
        callback?: () => Promise<unknown>,
      ) {
        const run = (callback ?? options) as () => Promise<unknown>;
        if (name === "projects:logout" && signingIn) await signIn;
        return run();
      },
    };
    Object.defineProperty(navigator, "locks", {
      value: locks,
      configurable: true,
    });
    try {
      const pass = queue.replayQueue();
      for (let i = 0; i < 5; i++) await settle();
      expect(sent).toEqual([]);
      cache.claimOfflineUser("8");
      signingIn = false;
      endSignIn();
      await pass;
      expect(sent).toEqual([]);
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  // NOTE: Codex r107 on #438. A send that hangs lets go of the session lock before a sign-in stops
  // waiting for it.
  test("a write sent with no answer is cut within its wait", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "de A" }, "k1");
    offline.on = false;
    queue.setSendWaitForTests(20);
    server = (req) =>
      new Promise<Response>((_, reject) =>
        req.signal?.addEventListener("abort", () =>
          reject(new TypeError("aborted")),
        ),
      );
    try {
      const outcome = await Promise.race([
        queue.replayQueue().then(() => "ended"),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 1000)),
      ]);
      expect(outcome).toBe("ended");
    } finally {
      queue.setSendWaitForTests(null);
    }
  });

  test("a replayed comment the kept thread already held still counts on the kept task", async () => {
    const posted = { id: "c9", body: "oi", entityType: "TASK", entityId: "12" };
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 0 });
    offline.on = true;
    await tasks.postComment("12", "oi", "kch");
    seed("/api/v1/tasks/12/comments?limit=200&offset=0", {
      data: [posted],
      total: 1,
      limit: 200,
      offset: 0,
    });
    server = () => Response.json(posted, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await readOffline("/api/v1/tasks/12");
    expect(task.commentsCount).toBe(1);
  });

  test("keeping the server's value does not put the conflict's task over a newer copy", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kdn");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            title: "de outro",
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    seed("/api/v1/tasks/12", {
      ...TASK,
      title: "mais novo",
      updatedAt: "2026-10-15T12:00:00.000Z",
    });
    const [left] = queue.queuedWritesNow();
    await queue.dismissWrite(left?.key ?? "");
    const task = await readOffline("/api/v1/tasks/12");
    expect(task.title).toBe("mais novo");
  });

  // NOTE: Codex r43 on #438.
  test("a list's total counts the queue's change on a later page too", () => {
    const later = { data: [4], total: 399, offlineAdded: -1 };
    expect(
      queue.listTotal([{ data: [1, 2, 3], total: 400 }, later], later),
    ).toBe(399);
  });

  test("a replay does not put an older task over a newer copy kept meanwhile", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kno");
    seed("/api/v1/tasks/12", {
      ...TASK,
      title: "mais novo",
      updatedAt: "2026-10-15T12:00:00.000Z",
    });
    server = () =>
      Response.json({
        ...TASK,
        title: "meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await readOffline("/api/v1/tasks/12");
    expect(task.title).toBe("mais novo");
  });

  test("a replayed reopen puts the task back in a kept open list read whole", async () => {
    const { activeProjectFilter, mineFilter, openFilter } = await import(
      "@/shared/view-filters"
    );
    const filter = { and: [openFilter(), mineFilter(), activeProjectFilter()] };
    const path = `/api/v1/views/mine?filter=${encodeURIComponent(JSON.stringify(filter))}`;
    seed(path, { data: [], total: 0 });
    const done = {
      ...TASK,
      isOpen: false,
      projectId: "1",
      createdById: "7",
      doneAt: "2026-10-15T09:00:00.000Z",
    };
    seed("/api/v1/tasks/12", done);
    offline.on = true;
    await tasks.reopenTask("12", "kro");
    server = () =>
      Response.json({
        ...done,
        isOpen: true,
        doneAt: null,
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const page = await readOffline(path);
    expect(page.data.map((t: { id: string }) => t.id)).toEqual(["12"]);
    expect(page.total).toBe(1);
  });

  // NOTE: Codex r42 on #438.
  test("a replayed completion takes the task out of a kept My tasks with the open pill", async () => {
    const { activeProjectFilter, mineFilter, openFilter } = await import(
      "@/shared/view-filters"
    );
    const filter = { and: [openFilter(), mineFilter(), activeProjectFilter()] };
    const path = `/api/v1/views/mine?filter=${encodeURIComponent(JSON.stringify(filter))}`;
    seed(path, { data: [{ ...TASK, due: "noDate" }], total: 1 });
    offline.on = true;
    await tasks.completeTask("12", "kcm");
    server = () =>
      Response.json({
        task: { ...TASK, isOpen: false, updatedAt: "2026-10-15T11:00:00.000Z" },
        rolled: null,
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const page = await readOffline(path);
    expect(page.data).toEqual([]);
    expect(page.total).toBe(0);
  });

  test("a completion offline of a task another tab's create already saved goes to its real id", async () => {
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kti");
    server = () =>
      Response.json({ ...made, id: "99", title: "Nova" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    // NOTE: this tab never heard of the real id: another tab replayed the create.
    queue.resetOfflineQueueForTests();
    offline.on = true;
    server = () => "offline";
    await tasks.completeTask(String(made.id), "kci");
    const [write] = queue.queuedWritesNow();
    expect(write?.path).toBe("/api/v1/tasks/99/complete");
  });

  // NOTE: Codex r41 on #438.
  test("an online edit goes behind a write another tab kept that this tab has not loaded", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kot1");
    // NOTE: this tab forgets it: the write is only on disk, as another tab left it.
    queue.resetOfflineQueueForTests();
    expect(queue.hasPendingWrites("12")).toBe(false);
    offline.on = false;
    server = () => "offline";
    await tasks.patchTask("12", { title: "depois" }, "kot2");
    expect(queue.queuedWritesNow().map((w) => w.kind)).toEqual([
      "complete",
      "patch",
    ]);
  });

  // NOTE: Codex r40 on #438.
  test("a date queued on an undated task moves its count to its new due group", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(0) }, "kdg");
    const read = cache.offlineCaching((async () =>
      Response.json({
        data: [{ ...TASK, due: "noDate" }],
        total: 1,
        groups: { today: 0, next7: 0, noDate: 1, later: 0 },
      })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data[0].due).toBe("today");
    expect(page.groups).toMatchObject({ today: 1, noDate: 0 });
  });

  test("My tasks read in pages counts the groups the queue changed on its first page", async () => {
    const { allTasksLoader } = await import("@/client/lib/myTasks");
    const row = (id: number) => ({ ...TASK, id: String(id), due: "noDate" });
    const first = {
      data: [
        row(9999),
        ...Array.from({ length: 200 }, (_, i) => row(1000 + i)),
      ],
      total: 202,
      groups: { today: 0, next7: 0, noDate: 202, later: 0 },
      offlineAdded: 1,
      offlineGroups: { noDate: 1 },
    };
    const second = {
      data: [row(1200)],
      total: 201,
      groups: { today: 0, next7: 0, noDate: 201, later: 0 },
    };
    const load = allTasksLoader({
      all: async (query: { offset?: number }) => ({
        data: (query.offset ?? 0) === 0 ? first : second,
        error: null,
      }),
    } as never);
    const board = await load(undefined, undefined);
    expect(board.tasks).toHaveLength(202);
    expect(board.groupTotals?.counts).toMatchObject({ noDate: 202 });
  });

  // NOTE: Codex r39 on #438.
  test("a task created offline counts in My tasks' due group", async () => {
    offline.on = true;
    await tasks.createTask({ title: "Nova" }, "kgc");
    const read = cache.offlineCaching((async () =>
      Response.json({
        data: [],
        total: 0,
        groups: { today: 0, next7: 0, noDate: 0, later: 0 },
      })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.groups.noDate).toBe(1);
  });

  // NOTE: Codex r38 on #438.
  test("a replayed completion answered with someone else's title is not the version a title edit is made on", async () => {
    const { patchFields, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      priority: 1,
      updatedAt: "2026-10-15T10:30:00.000Z",
    };
    await patchFields("12", { priority: 1 }, undefined, TASK.updatedAt);
    offline.on = true;
    await tasks.completeTask("12", "krt");
    server = () =>
      Response.json({
        task: {
          ...TASK,
          priority: 1,
          title: "do colega",
          isOpen: false,
          updatedAt: "2026-10-15T11:00:00.000Z",
        },
        rolled: null,
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    offline.on = true;
    await patchFields("12", { title: "meu" }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T10:30:00.000Z");
  });

  // NOTE: Codex r37 on #438.
  test("a completion answered with someone else's title is not the version a title edit is made on", async () => {
    const { completeOccurrence, patchFields, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    // NOTE: the panel's own priority save first: what this tab shows is known from here.
    patchAnswer = {
      ...TASK,
      priority: 1,
      updatedAt: "2026-10-15T10:30:00.000Z",
    };
    await patchFields("12", { priority: 1 }, undefined, TASK.updatedAt);
    completeAnswer = {
      task: {
        ...TASK,
        priority: 1,
        title: "do colega",
        isOpen: false,
        updatedAt: "2026-10-15T11:00:00.000Z",
      },
      rolled: null,
    };
    await completeOccurrence("12", "2026-10-15T10:30:00.000Z");
    offline.on = true;
    await patchFields("12", { title: "meu" }, undefined, TASK.updatedAt);
    const write = queue.queuedWritesNow().find((w) => w.kind === "patch");
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T10:30:00.000Z");
  });

  test("a page of an Upcoming that has more is left as the server sent it", async () => {
    const mine = postponed({
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      dueAt: `${day(1)}T12:00:00.000Z`,
    });
    seedTodayAndUpcoming(mine);
    seed("/api/v1/views/mine/upcoming", {
      days: [
        { date: day(1), tasks: [mine] },
        { date: day(2), tasks: [] },
      ],
      total: 300,
    });
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(2) }, "kmp");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
    expect(upcoming.total).toBe(300);
  });

  // NOTE: Codex r36 on #438.
  test("a second save does not take a change the first save brought along for shown", async () => {
    const { patchFields, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      title: "do colega",
      priority: 1,
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { priority: 1 }, undefined, TASK.updatedAt);
    patchAnswer = {
      ...TASK,
      title: "do colega",
      priority: 1,
      description: "minha",
      updatedAt: "2026-10-15T12:00:00.000Z",
    };
    await patchFields(
      "12",
      { description: "minha" },
      undefined,
      TASK.updatedAt,
    );
    offline.on = true;
    await patchFields("12", { title: "meu" }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe(TASK.updatedAt);
  });

  test("a task coming into a kept Upcoming counts in its total", async () => {
    setSystemTime(MIDDAY);
    seedTodayAndUpcoming(
      postponed({ assignees: [{ id: "7", handle: "ana", name: "Ana" }] }),
    );
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "ktt");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.total).toBe(1);
    expect(queue.offlineShift(upcoming)).toBe(1);
    const today = await readOffline("/api/v1/views/mine/today");
    expect(today.today).toEqual([]);
  });

  // NOTE: Codex r35 on #438.
  test("a label save is this tab's own version for a later offline edit", async () => {
    const { patchFields, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      labels: [{ id: "L1", title: "x" }],
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { addLabelIds: ["L1"] }, undefined, TASK.updatedAt);
    offline.on = true;
    await patchFields("12", { priority: 2 }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T11:00:00.000Z");
  });

  // NOTE: Codex r48 on #438.
  test("a save made before the person changed is not the next person's version for an offline edit", async () => {
    const { clearTaskSnapshots, patchFields, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      labels: [{ id: "L1", title: "x" }],
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    let release = () => {};
    patchHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sentNow = new Promise<void>((resolve) => {
      patchSent = resolve;
    });
    const save = patchFields(
      "12",
      { addLabelIds: ["L1"] },
      undefined,
      TASK.updatedAt,
    );
    await sentNow;
    clearTaskSnapshots();
    release();
    await save;
    patchHold = null;
    offline.on = true;
    await patchFields("12", { priority: 2 }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe(TASK.updatedAt);
  });

  // NOTE: Codex r50 on #438.
  test("a save is not laid over a read the screen never showed", async () => {
    const {
      patchFields,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    // NOTE: a write that leaves a snapshot and no saved version of this tab's (an Undo of dates).
    patchAnswer = { ...TASK };
    await undoDates("12", { dueAt: null });
    // NOTE: a teammate's priority, read in, while the panel still shows the version from before.
    recordTaskRead("12", {
      ...TASK,
      priority: 3,
      updatedAt: "2026-10-15T10:30:00.000Z",
    } as never);
    patchAnswer = {
      ...TASK,
      title: "Novo",
      priority: 3,
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { title: "Novo" }, undefined, TASK.updatedAt);
    offline.on = true;
    await patchFields("12", { priority: 1 }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe(TASK.updatedAt);
  });

  // NOTE: Codex r52 on #438.
  test("an edit queued after a confirmed save keeps that save on the snapshot", async () => {
    const { getTaskSnapshot, patchFields, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      title: "Novo",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { title: "Novo" }, undefined, TASK.updatedAt);
    offline.on = true;
    await patchFields(
      "12",
      { priority: 2 },
      undefined,
      "2026-10-15T11:00:00.000Z",
    );
    expect(getTaskSnapshot("12")).toMatchObject({
      title: "Novo",
      priority: 2,
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
  });

  // NOTE: Codex r53 on #438.
  test("a completion queued after a confirmed save keeps that save on the snapshot", async () => {
    const {
      completeOccurrence,
      getTaskSnapshot,
      patchFields,
      resetTaskMutationsForTests,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      title: "Novo",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { title: "Novo" }, undefined, TASK.updatedAt);
    offline.on = true;
    await completeOccurrence("12", "2026-10-15T11:00:00.000Z");
    expect(getTaskSnapshot("12")).toMatchObject({
      title: "Novo",
      isOpen: false,
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
  });

  // NOTE: Codex r54 on #438.
  test("a completion queued after a confirmed date save keeps that date", async () => {
    const {
      completeOccurrence,
      getTaskSnapshot,
      patchFields,
      resetTaskMutationsForTests,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      dueAt: "2026-10-20T12:00:00.000Z",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields(
      "12",
      { dueAt: "2026-10-20T12:00:00.000Z" } as never,
      undefined,
      TASK.updatedAt,
    );
    offline.on = true;
    await completeOccurrence("12", "2026-10-15T11:00:00.000Z");
    expect(getTaskSnapshot("12")).toMatchObject({
      dueAt: "2026-10-20T12:00:00.000Z",
      isOpen: false,
    });
  });

  test("an edit queued behind a completion is made on the title a confirmed save left", async () => {
    const { completeOccurrence, patchFields, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    const saved = {
      ...TASK,
      title: "Novo",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    patchAnswer = saved;
    await patchFields("12", { title: "Novo" }, undefined, TASK.updatedAt);
    offline.on = true;
    await completeOccurrence("12", saved.updatedAt);
    await patchFields("12", { title: "Outro" }, undefined, saved.updatedAt);
    server = (req) =>
      req.path.endsWith("/complete")
        ? Response.json({
            task: {
              ...saved,
              isOpen: false,
              updatedAt: "2026-10-15T12:00:00.000Z",
            },
            rolled: null,
          })
        : Response.json({
            ...saved,
            title: "Outro",
            isOpen: false,
            updatedAt: "2026-10-15T13:00:00.000Z",
          });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  // NOTE: Codex r55 on #438.
  test("a read of the same version sent after the replay keeps what it adds", async () => {
    seed("/api/v1/views/mine", { data: [{ ...TASK, commentsCount: 0 }] });
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    const answered = {
      ...TASK,
      title: "Meu",
      commentsCount: 0,
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    server = () => {
      // NOTE: a comment posted meanwhile, read after the write went: same version, one more comment.
      const later = Date.now() + 5;
      const map = users.get("7") ?? new Map();
      map.set("GET /api/v1/tasks/12 ", {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...answered, commentsCount: 1 }),
        savedAt: later,
        sentAt: later,
      });
      map.set("GET /api/v1/views/mine ", {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: [{ ...answered, commentsCount: 1 }] }),
        savedAt: later,
        sentAt: later,
      });
      return Response.json(answered);
    };
    offline.on = false;
    await queue.replayQueue();
    const task = users.get("7")?.get("GET /api/v1/tasks/12 ") as {
      body: string;
    };
    expect(JSON.parse(task.body).commentsCount).toBe(1);
    const list = users.get("7")?.get("GET /api/v1/views/mine ") as {
      body: string;
    };
    expect(JSON.parse(list.body).data[0].commentsCount).toBe(1);
  });

  test("a replayed task moved to another project moves its rows in the kept lists", async () => {
    seed("/api/v1/views/mine", {
      data: [{ ...TASK, projectId: "5", project: { id: "5", title: "A" } }],
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    server = () =>
      Response.json({
        ...TASK,
        title: "Meu",
        projectId: "6",
        project: { id: "6", title: "B" },
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get("GET /api/v1/views/mine ") as {
      body: string;
    };
    expect(JSON.parse(kept.body).data[0]).toMatchObject({
      title: "Meu",
      projectId: "6",
      project: { id: "6", title: "B" },
    });
  });

  test("a replay answered after the task was refused does not bring its copy back", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    server = () => {
      // NOTE: a read sent after the write went, answered 404 and kept before the write's answer.
      const map = users.get("7") ?? new Map();
      map.set("GET /api/v1/tasks/12 ", {
        status: 404,
        contentType: null,
        body: "",
        savedAt: Date.now() + 5,
        sentAt: Date.now() + 5,
        gone: true,
      });
      return Response.json({
        ...TASK,
        title: "Meu",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    };
    offline.on = false;
    await queue.replayQueue();
    const kept = users.get("7")?.get("GET /api/v1/tasks/12 ") as {
      gone?: boolean;
    };
    expect(kept.gone).toBe(true);
  });

  // NOTE: Codex r59 on #438.
  test("a date save is not laid over a read the row never showed", async () => {
    const {
      changeDates,
      patchFields,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = { ...TASK };
    await undoDates("12", { dueAt: null });
    recordTaskRead("12", {
      ...TASK,
      title: "Do colega",
      updatedAt: "2026-10-15T10:30:00.000Z",
    } as never);
    patchAnswer = {
      ...TASK,
      title: "Do colega",
      dueAt: "2026-10-20T12:00:00.000Z",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await changeDates(TASK as never, { dueAt: "2026-10-20" });
    offline.on = true;
    await patchFields("12", { title: "Meu" }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe(TASK.updatedAt);
  });

  // NOTE: Codex r60 on #438.
  test("another tab's write replayed here is not one of this tab's saves", async () => {
    const { patchFields, resetTaskMutationsForTests, undoDates } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    // NOTE: a task this tab holds (a write of its own left it).
    patchAnswer = { ...TASK };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.patchTask("12", { title: "Da outra aba" }, "kot");
    const map = users.get("7") ?? new Map();
    for (const [key, value] of map) {
      const body = (value as { body?: unknown }).body;
      if (!key.startsWith("#") || typeof body !== "string") continue;
      const write = JSON.parse(body);
      if (write.body?.title !== "Da outra aba") continue;
      map.set(key, {
        ...(value as object),
        body: JSON.stringify({ ...write, tab: "other-tab" }),
      });
    }
    const tab = new BroadcastChannel("projects-offline-queue");
    tab.postMessage("changed");
    await new Promise((resolve) => setTimeout(resolve, 30));
    tab.close();
    expect(queue.queuedWritesNow().map((w) => w.tab)).toEqual(["other-tab"]);
    server = () =>
      Response.json({
        ...TASK,
        title: "Da outra aba",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    offline.on = true;
    await patchFields("12", { title: "Minha" }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe(TASK.updatedAt);
  });

  test("a dismissal the store refuses leaves the write in place", async () => {
    offline.on = true;
    await tasks.reopenTask("12", "kr");
    server = () => Response.json({ error: "Not undoable" }, { status: 422 });
    offline.on = false;
    await queue.replayQueue();
    failRemove = true;
    await expect(queue.dismissWrite("kr")).rejects.toThrow();
    failRemove = false;
    expect(queue.queuedWritesNow().map((w) => w.key)).toEqual(["kr"]);
  });

  // NOTE: Codex r65 on #438.
  test("a second save made on a newer task the screen took is this tab's version", async () => {
    const { patchFields, recordTaskRead, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      title: "Um",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { title: "Um" }, undefined, TASK.updatedAt);
    const read = {
      ...TASK,
      title: "Um",
      priority: 3,
      updatedAt: "2026-10-15T12:00:00.000Z",
    };
    recordTaskRead("12", read as never);
    patchAnswer = {
      ...read,
      title: "Dois",
      updatedAt: "2026-10-15T13:00:00.000Z",
    };
    await patchFields("12", { title: "Dois" }, undefined, read.updatedAt);
    offline.on = true;
    await patchFields("12", { priority: 1 }, undefined, read.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T13:00:00.000Z");
  });

  // NOTE: Codex r68 on #438.
  test("an edit refused behind a conflict leaves the task's snapshot", async () => {
    const {
      getTaskSnapshot,
      patchFields,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = { ...TASK };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await patchFields("12", { title: "Meu" }, undefined, TASK.updatedAt);
    await patchFields("12", { priority: 4 }, undefined, TASK.updatedAt);
    expect(queue.queuedWritesNow()).toHaveLength(2);
    const current = {
      ...TASK,
      title: "Do servidor",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    server = () =>
      Response.json({ error: "changed", current }, { status: 409 });
    offline.on = false;
    await queue.replayQueue();
    expect(
      queue.queuedWritesNow().every((write) => write.state === "failed"),
    ).toBe(true);
    expect(getTaskSnapshot("12")).toMatchObject({
      title: "Do servidor",
      priority: 0,
    });
  });

  // NOTE: Codex r69 on #438.
  test("the first read after a reload shows the edits waiting on it", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    // NOTE: a reload: the queue kept on disk, nothing loaded in memory yet.
    queue.resetOfflineQueueForTests();
    const answer = await cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)("http://localhost/api/v1/tasks/12");
    expect((await answer.json()).title).toBe("Meu");
  });

  test("an edit refused with no task of the server's leaves the snapshot", async () => {
    const {
      getTaskSnapshot,
      patchFields,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = { ...TASK };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await patchFields("12", { title: "Meu" }, undefined, TASK.updatedAt);
    expect(getTaskSnapshot("12")?.title).toBe("Meu");
    server = () => Response.json({ error: "No access" }, { status: 403 });
    offline.on = false;
    await queue.replayQueue();
    expect(getTaskSnapshot("12")?.title).not.toBe("Meu");
  });

  // NOTE: Codex r71 on #438.
  test("a replay sends nothing while the queue kept here cannot be read", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    failList = true;
    offline.on = false;
    await queue.replayQueue();
    failList = false;
    expect(sent).toEqual([]);
  });

  test("an edit refused on a snapshot newer than the server's last task leaves it", async () => {
    const {
      getTaskSnapshot,
      patchFields,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = { ...TASK };
    await undoDates("12", { dueAt: null });
    // NOTE: a replay gives the queue a task of the server's (v1).
    offline.on = true;
    await patchFields("12", { priority: 1 }, undefined, TASK.updatedAt);
    const v1 = { ...TASK, priority: 1, updatedAt: "2026-10-15T11:00:00.000Z" };
    server = () => Response.json(v1);
    offline.on = false;
    await queue.replayQueue();
    // NOTE: a read moves the snapshot on (v2), and an edit made on it is refused.
    recordTaskRead("12", {
      ...v1,
      updatedAt: "2026-10-15T12:00:00.000Z",
    } as never);
    offline.on = true;
    await patchFields(
      "12",
      { title: "Recusado" },
      undefined,
      "2026-10-15T12:00:00.000Z",
    );
    expect(getTaskSnapshot("12")?.title).toBe("Recusado");
    server = () => Response.json({ error: "Invalid" }, { status: 422 });
    offline.on = false;
    await queue.replayQueue();
    expect(getTaskSnapshot("12")?.title).not.toBe("Recusado");
  });

  // NOTE: Codex r72 on #438.
  test("a status queued while a newer read lands keeps the status's own fields together", async () => {
    const {
      getTaskSnapshot,
      patchFields,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = { ...TASK };
    await undoDates("12", { dueAt: null });
    // NOTE: a read of a newer task lands while the edit is being prepared.
    afterGet = {
      key: "GET /api/v1/statuses?all=true ",
      run: () =>
        recordTaskRead("12", {
          ...TASK,
          title: "Outro",
          updatedAt: "2026-10-15T12:00:00.000Z",
        } as never),
    };
    offline.on = true;
    await patchFields("12", { statusId: "2" }, undefined, TASK.updatedAt);
    expect(getTaskSnapshot("12")).toMatchObject({
      title: "Outro",
      statusId: "2",
      status: { id: "2", category: "DONE" },
      isOpen: false,
    });
  });

  test("another tab's refusal with no task leaves this tab's snapshot", async () => {
    const {
      getTaskSnapshot,
      patchFields,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = { ...TASK };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await patchFields("12", { title: "Meu" }, undefined, TASK.updatedAt);
    expect(getTaskSnapshot("12")?.title).toBe("Meu");
    // NOTE: another tab replayed it, and the server refused it.
    const map = users.get("7") ?? new Map();
    for (const [key, value] of map) {
      const body = (value as { body?: unknown }).body;
      if (!key.startsWith("#") || typeof body !== "string") continue;
      const write = JSON.parse(body);
      if (write.body?.title !== "Meu") continue;
      map.set(key, {
        ...(value as object),
        body: JSON.stringify({
          ...write,
          state: "failed",
          failure: { status: 403, message: null },
        }),
      });
    }
    const tab = new BroadcastChannel("projects-offline-queue");
    tab.postMessage("changed");
    await new Promise((resolve) => setTimeout(resolve, 30));
    tab.close();
    expect(getTaskSnapshot("12")?.title).not.toBe("Meu");
  });

  // NOTE: Codex r74 on #438.
  test("a replay the store could not follow is tried again later", async () => {
    offline.on = true;
    await tasks.createTask({ title: "Nova", projectId: "5" } as never, "kc");
    server = () =>
      Response.json(
        { ...TASK, id: "99", title: "Nova", projectId: "5" },
        { status: 201 },
      );
    const timers = spyOn(globalThis, "setTimeout");
    // NOTE: the create lands, and the store refuses to drop its entry.
    failRemove = true;
    offline.on = false;
    await queue.replayQueue();
    failRemove = false;
    const later = timers.mock.calls.filter(
      ([, ms]) => typeof ms === "number" && ms >= 15_000,
    );
    timers.mockRestore();
    expect(later.length).toBeGreaterThan(0);
    expect(queue.queuedWritesNow()).toHaveLength(1);
    queue.resetOfflineQueueForTests();
  });

  // NOTE: Codex r78 on #438.
  test("a replay that could not read the queue is tried again later", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    const timers = spyOn(globalThis, "setTimeout");
    failList = true;
    offline.on = false;
    await queue.replayQueue();
    failList = false;
    const later = timers.mock.calls.filter(
      ([, ms]) => typeof ms === "number" && ms >= 15_000,
    );
    timers.mockRestore();
    expect(later.length).toBeGreaterThan(0);
    expect(sent).toEqual([]);
    queue.resetOfflineQueueForTests();
  });

  // NOTE: Codex r79 on #438.
  test("an answer to a replay sent before a logout and a sign-in back writes nothing", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    let finish: (r: Response) => void = () => {};
    server = () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      });
    offline.on = false;
    const pass = queue.replayQueue();
    await settle();
    await cache.clearOfflineData();
    await cache.setOfflineUser("7");
    await settle();
    finish(Response.json({ error: "No access" }, { status: 403 }));
    await pass;
    await settle();
    expect(queue.queuedWritesNow()).toEqual([]);
    const kept = [...(users.get("7")?.keys() ?? [])].filter((k) =>
      k.startsWith("#"),
    );
    expect(kept).toEqual([]);
  });

  // NOTE: Codex r93 on #438.
  test("an edit made on a task created here, queued after its create replayed, goes on the server's version", async () => {
    offline.on = true;
    const made = (await tasks.createTask({ title: "Nova" }, "kn")) as {
      id: string;
      updatedAt: string;
    };
    const acked = "2026-10-15T13:00:00.000Z";
    server = () =>
      Response.json(
        { ...TASK, id: "99", title: "Nova", updatedAt: acked },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    offline.on = true;
    await tasks.patchTask(made.id, { title: "Outra" }, "kv", made.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.taskId).toBe("99");
    expect(write?.body.ifUpdatedAt).toBe(acked);
  });

  // NOTE: Codex r96 on #438.
  test("a task reopened offline comes back into a kept open list", async () => {
    const { openFilter } = await import("@/shared/view-filters");
    const filter = JSON.stringify({ and: [openFilter()] });
    const path = `/api/v1/views/mine?filter=${encodeURIComponent(filter)}`;
    seed(path, { data: [], total: 0 });
    seed("/api/v1/tasks/12", {
      ...TASK,
      createdById: "7",
      isOpen: false,
      statusId: "2",
      status: { id: "2", name: "Done", category: "DONE" },
    });
    offline.on = true;
    await tasks.reopenTask("12", "kor");
    const json = await readOffline(path);
    expect(json.data.map((t: { id: string }) => t.id)).toEqual(["12"]);
    expect(json.total).toBe(1);
  });

  test("a task I take offline comes into a kept My tasks", async () => {
    seed("/api/v1/views/mine", { data: [], total: 0 });
    seed("/api/v1/tasks/12", { ...TASK, createdById: "9", assignees: [] });
    offline.on = true;
    await tasks.patchTask("12", { assigneeIds: ["7"] } as never, "kmy");
    const json = await readOffline("/api/v1/views/mine");
    expect(json.data.map((t: { id: string }) => t.id)).toEqual(["12"]);
    expect(json.total).toBe(1);
  });

  // NOTE: Codex r95 on #438.
  test("a field save made while another tab signs someone else in is neither sent nor queued for them", async () => {
    const { patchFields, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    afterGet = {
      key: "GET /api/v1/tasks/12 ",
      run: () => {
        // NOTE: the other person can see the task too, and has a copy of it.
        users.set("8", new Map(users.get("7")));
        localStorage.setItem("@app:offline-user", "8");
      },
    };
    offline.on = true;
    await expect(
      patchFields("12", { priority: 2 }, undefined, TASK.updatedAt),
    ).rejects.toThrow();
    expect(sent).toEqual([]);
    expect(
      [...(users.get("8")?.keys() ?? [])].filter((k) => k.startsWith("#q/")),
    ).toEqual([]);
  });

  // NOTE: Codex r94 on #438.
  test("a field save from a row still holding a replayed create's temporary id goes on the server's version", async () => {
    const { patchFields, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    offline.on = true;
    const made = (await tasks.createTask({ title: "Nova" }, "kn")) as {
      id: string;
      updatedAt: string;
    };
    const acked = "2026-10-15T13:00:00.000Z";
    server = () =>
      Response.json(
        { ...TASK, id: "99", title: "Nova", updatedAt: acked },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    offline.on = true;
    await patchFields(made.id, { priority: 2 }, undefined, made.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe(acked);
  });

  test("Today read in pages counts the sections the queue changed on its first page", async () => {
    const { todayTasksLoader } = await import("@/client/lib/myTasks");
    const row = (id: number) => ({ ...TASK, id: String(id), reason: "due" });
    const counts = (today: number) => ({
      overdue: 0,
      today,
      todayTotal: today,
      inProgress: 0,
      awaitingReview: 0,
      waiting: 0,
    });
    const section = {
      overdue: [],
      inProgress: [],
      awaitingReview: [],
      waiting: [],
    };
    // NOTE: the first page with a task taken off me offline: one row and one count less.
    const ids = Array.from({ length: 200 }, (_, i) => 1000 + i);
    const first = {
      ...section,
      today: ids.slice(1).map(row),
      order: ids.map(String),
      counts: counts(200),
      total: 200,
      offlineAdded: -1,
      offlineSections: { today: -1, todayTotal: -1 },
    };
    const second = {
      ...section,
      today: [row(1200)],
      order: ["1200"],
      counts: counts(201),
      total: 201,
    };
    const load = todayTasksLoader({
      today: async (query: { offset?: number }) => ({
        data: (query.offset ?? 0) === 0 ? first : second,
        error: null,
      }),
    } as never);
    const board = await load(undefined, undefined);
    expect(board.total).toBe(200);
    expect(board.groupTotals?.counts).toMatchObject({ today: 200 });
  });

  // NOTE: Codex r92 on #438.
  test("dismissing a refused edit another tab already sent again keeps that retry", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kd");
    server = () =>
      Response.json(
        { error: "changed", current: { ...TASK, title: "deles" } },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    const [failed] = queue.queuedWritesNow();
    expect(failed?.state).toBe("failed");
    // NOTE: the other tab's Save mine: the same entry, pending under a new key.
    const entry = [...(users.get("7")?.keys() ?? [])].find((k) =>
      k.startsWith("#q/"),
    );
    const kept = users.get("7")?.get(entry ?? "") as { body: string };
    users.get("7")?.set(entry ?? "", {
      ...kept,
      body: JSON.stringify({
        ...JSON.parse(kept.body),
        key: "kd2",
        state: "pending",
        failure: undefined,
      }),
    });
    await queue.dismissWrite(String(failed?.key));
    expect(users.get("7")?.has(entry ?? "")).toBe(true);
  });

  test("a kept list a queued edit lays over leaves out a task deleted since it was read", async () => {
    seed("/api/v1/views/mine", {
      data: [{ ...TASK }, { ...TASK, id: "13", title: "Apagada" }],
      total: 2,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await cache.offlineCaching(
      (async () =>
        new Response(null, { status: 204 })) as unknown as typeof fetch,
    )("http://localhost/api/v1/tasks/13", { method: "DELETE" });
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kg");
    const read = await cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)("http://localhost/api/v1/views/mine");
    const json = await read.json();
    expect(json.data.map((t: { id: string }) => t.id)).toEqual(["12"]);
    expect(json.total).toBe(1);
  });

  // NOTE: Codex r91 on #438.
  test("a refused comment another tab already sent again is not sent a second time", async () => {
    offline.on = true;
    await tasks.postComment("12", "oi", "kc");
    server = () => Response.json({ error: "No access" }, { status: 403 });
    offline.on = false;
    await queue.replayQueue();
    const [failed] = queue.queuedWritesNow();
    expect(failed?.state).toBe("failed");
    // NOTE: the other tab's retry went and its entry is gone; this tab has not heard yet.
    for (const k of [...(users.get("7")?.keys() ?? [])])
      if (k.startsWith("#q/")) users.get("7")?.delete(k);
    const before = sent.length;
    server = () => Response.json({ id: "c1" }, { status: 201 });
    await queue.redoWrite(String(failed?.key), "kc2");
    expect(sent.length).toBe(before);
  });

  test("a task an offline edit takes me off leaves My tasks", async () => {
    // NOTE: someone else's task, assigned to me, that I take myself off.
    const mine = {
      ...TASK,
      createdById: "9",
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
    };
    seed("/api/v1/tasks/12", mine);
    seed("/api/v1/views/mine", { data: [mine], total: 1 });
    offline.on = true;
    await tasks.patchTask("12", { assigneeIds: [] } as never, "ka");
    const read = await cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)("http://localhost/api/v1/views/mine");
    const json = await read.json();
    expect(json.data).toEqual([]);
    expect(json.total).toBe(0);
  });

  // NOTE: Codex r90 on #438.
  test("an edit on a task created here starts from every write waiting on it, another tab's included", async () => {
    offline.on = true;
    const made = (await tasks.createTask({ title: "Nova" }, "kn")) as {
      id: string;
    };
    await tasks.patchTask(made.id, { title: "Renomeada" }, "kr");
    // NOTE: another tab's edit, made on a copy from before the rename.
    const at = Date.now() + 1000;
    const other = {
      id: "outra",
      at,
      state: "pending",
      tab: "outra-aba",
      key: "ko",
      kind: "patch",
      method: "PATCH",
      path: `/api/v1/tasks/${made.id}`,
      body: { priority: 2 },
      taskId: made.id,
      local: { ...queue.queuedWritesNow()[0]?.local, priority: 2 },
      after: null,
    };
    users.get("7")?.set(`#q/${String(at).padStart(15, "0")}/outra`, {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(other),
      savedAt: at,
    });
    await tasks.patchTask(made.id, { description: "x" }, "kd");
    const last = queue.queuedWritesNow().at(-1);
    expect(last?.local).toMatchObject({ title: "Renomeada", priority: 2 });
  });

  // NOTE: Codex r89 on #438.
  test("a task completed offline leaves a kept list read with the open pill", async () => {
    const { openFilter } = await import("@/shared/view-filters");
    const filter = JSON.stringify({ and: [openFilter()] });
    const path = `/api/v1/views/mine?filter=${encodeURIComponent(filter)}`;
    seed(path, { data: [{ ...TASK }], total: 1 });
    offline.on = true;
    await tasks.completeTask("12", "ko");
    const mine = await cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)(`http://localhost${path}`);
    const json = await mine.json();
    expect(json.data).toEqual([]);
    expect(json.total).toBe(0);
  });

  // NOTE: Codex r88 on #438.
  // NOTE: fazer-ai/projects#476. A task route rebuilds the task on a replay, so the answer is the
  // task as of now, newer than a snapshot read since the first send.
  test("a replayed completion's task, rebuilt by the server, replaces a snapshot of its version read since", async () => {
    const { getTaskSnapshot, resetTaskMutationsForTests, undoDates } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.completeTask("12", "kh");
    server = () =>
      Response.json(
        {
          task: { ...TASK, updatedAt: v2, commentCount: 2, isOpen: false },
          rolled: null,
        },
        { headers: { "idempotent-replayed": "true" } },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    expect(
      (getTaskSnapshot("12") as unknown as { commentCount: number })
        .commentCount,
    ).toBe(2);
  });

  // NOTE: fazer-ai/projects#499. The answer is built before a read of the same version that lands
  // while it is on its way; a comment posted meanwhile changes the count without the version.
  test("a replay's answer does not replace a snapshot of its version read while it was on its way", async () => {
    const {
      getTaskSnapshot,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    const { tick } = await import("@/client/lib/taskParts");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.completeTask("12", "kv");
    const done = { ...TASK, updatedAt: v2, isOpen: false };
    server = () => {
      recordTaskRead(
        "12",
        { ...done, commentCount: 3 } as unknown as Parameters<
          typeof recordTaskRead
        >[1],
        tick(),
      );
      return Response.json({
        task: { ...done, commentCount: 2 },
        rolled: null,
      });
    };
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    expect(
      (getTaskSnapshot("12") as unknown as { commentCount: number })
        .commentCount,
    ).toBe(3);
  });

  // NOTE: fazer-ai/projects#499, Codex r1 on #514. A read that lands while the replay is out has the
  // queued completion laid over it: a recurring task the server rolled reads closed there.
  test("a replay's answer keeps a read's count from while it was on its way, but not the write it laid over that read", async () => {
    const {
      getTaskSnapshot,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    const { tick } = await import("@/client/lib/taskParts");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.completeTask("12", "kw");
    const rolled = { ...TASK, updatedAt: v2, isOpen: true };
    server = () => {
      recordTaskRead(
        "12",
        { ...rolled, isOpen: false, commentCount: 3 } as unknown as Parameters<
          typeof recordTaskRead
        >[1],
        tick(),
      );
      return Response.json({
        task: { ...rolled, commentCount: 2 },
        rolled: null,
      });
    };
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const snapshot = getTaskSnapshot("12") as unknown as {
      commentCount: number;
      isOpen: boolean;
    };
    expect(snapshot.isOpen).toBe(true);
    expect(snapshot.commentCount).toBe(3);
  });

  // NOTE: fazer-ai/projects#499, Codex r2 on #514. A status PATCH into DONE that the server turned
  // into a roll: the read laid over has the DONE status, closed.
  test("a replayed status change keeps a read's count from while it was on its way, but takes the status and completion the server answered", async () => {
    const {
      getTaskSnapshot,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    const { tick } = await import("@/client/lib/taskParts");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.patchTask("12", { statusId: "6" }, "ky");
    const rolled = { ...TASK, updatedAt: v2, isOpen: true, doneAt: null };
    server = () => {
      recordTaskRead(
        "12",
        {
          ...rolled,
          statusId: "6",
          isOpen: false,
          doneAt: v2,
          commentCount: 3,
        } as unknown as Parameters<typeof recordTaskRead>[1],
        tick(),
      );
      return Response.json({ ...rolled, commentCount: 2 });
    };
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const snapshot = getTaskSnapshot("12") as unknown as {
      commentCount: number;
      isOpen: boolean;
      doneAt: string | null;
    };
    expect(snapshot.isOpen).toBe(true);
    expect(snapshot.doneAt).toBeNull();
    expect(snapshot.commentCount).toBe(3);
  });

  // NOTE: fazer-ai/projects#499, Codex r3 on #514. An edit queued while the replay is out leaves a
  // snapshot no one read: the replay's answer still brings the count, under the edit still waiting.
  test("an edit queued while a replay is on its way does not keep the replay's answer from bringing a newer count", async () => {
    const {
      getTaskSnapshot,
      patchFields,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.completeTask("12", "kz");
    server = (req) => {
      if (req.method === "PATCH") return "offline";
      return (async () => {
        offline.on = true;
        await patchFields("12", { title: "Mine" }, undefined, v2);
        offline.on = false;
        return Response.json({
          task: { ...TASK, updatedAt: v2, isOpen: false, commentCount: 2 },
          rolled: null,
        });
      })();
    };
    offline.on = false;
    await queue.replayQueue();
    const snapshot = getTaskSnapshot("12") as unknown as {
      commentCount: number;
      title: string;
      isOpen: boolean;
    };
    expect(snapshot.title).toBe("Mine");
    expect(snapshot.isOpen).toBe(false);
    expect(snapshot.commentCount).toBe(2);
  });

  // NOTE: fazer-ai/projects#499, Codex r4 on #514. Another tab queues an edit after a read of the same
  // version landed here: the snapshot this tab keeps has no idea of it, the queue does.
  test("a replay's answer that keeps a newer read still shows every edit waiting, another tab's included", async () => {
    const {
      getTaskSnapshot,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    const { tick } = await import("@/client/lib/taskParts");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.completeTask("12", "ka1");
    server = (req) => {
      if (req.method === "PATCH") return "offline";
      return (async () => {
        recordTaskRead(
          "12",
          {
            ...TASK,
            updatedAt: v2,
            isOpen: false,
            commentCount: 3,
          } as unknown as Parameters<typeof recordTaskRead>[1],
          tick(),
        );
        offline.on = true;
        await tasks.patchTask("12", { title: "Other tab" }, "ka2");
        offline.on = false;
        return Response.json({
          task: { ...TASK, updatedAt: v2, isOpen: false, commentCount: 2 },
          rolled: null,
        });
      })();
    };
    offline.on = false;
    await queue.replayQueue();
    const snapshot = getTaskSnapshot("12") as unknown as {
      commentCount: number;
      title: string;
    };
    expect(snapshot.title).toBe("Other tab");
    expect(snapshot.commentCount).toBe(3);
  });

  // NOTE: fazer-ai/projects#499, Codex r4 on #514. The queue's answer is a new object, with no stamp of
  // its own: the snapshot it goes over keeps the age it had.
  test("an edit the queue answers keeps the stamp of the snapshot it goes over", async () => {
    const {
      getTaskSnapshotReadAt,
      patchFields,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = { ...TASK, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    const stamped = getTaskSnapshotReadAt("12");
    expect(stamped).toBeGreaterThan(Number.NEGATIVE_INFINITY);
    offline.on = true;
    await patchFields("12", { title: "Mine" }, undefined, TASK.updatedAt);
    expect(getTaskSnapshotReadAt("12")).toBe(stamped);
  });

  // NOTE: fazer-ai/projects#499, Codex r5 on #514. An older read of the same version is turned away,
  // but another tab's edit queued since still goes over the snapshot.
  test("an older read of the snapshot's version is turned away, but an edit another tab queued since still shows", async () => {
    const {
      getTaskSnapshot,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    const { tick } = await import("@/client/lib/taskParts");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    const older = tick();
    const read = { ...TASK, updatedAt: v2, commentCount: 3 };
    recordTaskRead(
      "12",
      read as unknown as Parameters<typeof recordTaskRead>[1],
      tick(),
    );
    offline.on = true;
    await tasks.patchTask("12", { title: "Other tab" }, "kb1");
    recordTaskRead(
      "12",
      {
        ...read,
        title: "Other tab",
        commentCount: 1,
      } as unknown as Parameters<typeof recordTaskRead>[1],
      older,
    );
    const snapshot = getTaskSnapshot("12") as unknown as {
      commentCount: number;
      title: string;
    };
    expect(snapshot.title).toBe("Other tab");
    expect(snapshot.commentCount).toBe(3);
  });

  // NOTE: fazer-ai/projects#499, Codex r5 on #514. An edit queued over a snapshot of its version keeps
  // what that snapshot read, so the stamp it keeps still tells the truth.
  test("an edit the queue answers over a snapshot of its version keeps that snapshot's count with its stamp", async () => {
    const {
      getTaskSnapshot,
      patchFields,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    const { tick } = await import("@/client/lib/taskParts");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    recordTaskRead(
      "12",
      { ...TASK, updatedAt: v2, commentCount: 3 } as unknown as Parameters<
        typeof recordTaskRead
      >[1],
      tick(),
    );
    // NOTE: the kept copy is of the same version, from before that read.
    users.get("7")?.set("GET /api/v1/tasks/12 ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...TASK, updatedAt: v2, commentCount: 1 }),
      savedAt: Date.now(),
      sentAt: Date.now(),
    });
    offline.on = true;
    await patchFields("12", { title: "Mine" }, undefined, v2);
    const snapshot = getTaskSnapshot("12") as unknown as {
      commentCount: number;
      title: string;
    };
    expect(snapshot.title).toBe("Mine");
    expect(snapshot.commentCount).toBe(3);
  });

  // NOTE: fazer-ai/projects#499, Codex r6 on #514. Another tab queued a title after this tab's
  // snapshot; this tab queues a priority over it.
  test("an edit the queue answers over a snapshot of its version still shows an edit another tab queued", async () => {
    const {
      getTaskSnapshot,
      patchFields,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v2, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.patchTask("12", { title: "Other tab" }, "kc1");
    await patchFields("12", { priority: 3 }, undefined, v2);
    const snapshot = getTaskSnapshot("12") as unknown as {
      priority: number;
      title: string;
    };
    expect(snapshot.priority).toBe(3);
    expect(snapshot.title).toBe("Other tab");
  });

  // NOTE: fazer-ai/projects#499. A read sent after the attempt can still be served before the write
  // commits: an older version, which the answer replaces whole.
  test("a replay's answer replaces a read sent while it was on its way that brought an older version", async () => {
    const {
      getTaskSnapshot,
      recordTaskRead,
      resetTaskMutationsForTests,
      undoDates,
    } = await import("@/client/lib/taskMutations");
    const { tick } = await import("@/client/lib/taskParts");
    resetTaskMutationsForTests();
    const v1 = "2026-10-15T10:30:00.000Z";
    const v2 = "2026-10-15T11:00:00.000Z";
    patchAnswer = { ...TASK, updatedAt: v1, commentCount: 1 };
    await undoDates("12", { dueAt: null });
    offline.on = true;
    await tasks.completeTask("12", "kx");
    server = () => {
      recordTaskRead(
        "12",
        { ...TASK, updatedAt: v1, commentCount: 3 } as unknown as Parameters<
          typeof recordTaskRead
        >[1],
        tick(),
      );
      return Response.json({
        task: {
          ...TASK,
          updatedAt: v2,
          isOpen: false,
          title: "Renamed elsewhere",
          commentCount: 3,
        },
        rolled: null,
      });
    };
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const snapshot = getTaskSnapshot("12") as unknown as {
      title: string;
      isOpen: boolean;
    };
    expect(snapshot.isOpen).toBe(false);
    expect(snapshot.title).toBe("Renamed elsewhere");
  });

  // NOTE: fazer-ai/projects#476.
  test("a replayed completion's task, rebuilt by the server, replaces a copy of its version read since the first send", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kr");
    // NOTE: the first send goes, and its answer is lost.
    server = () => "offline";
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const answered = {
      ...TASK,
      isOpen: false,
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    users.get("7")?.set("GET /api/v1/tasks/12 ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...answered, commentsCount: 1 }),
      savedAt: Date.now(),
      sentAt: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    server = () =>
      Response.json(
        { task: { ...answered, commentsCount: 2 }, rolled: null },
        { headers: { "idempotent-replayed": "true" } },
      );
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = users.get("7")?.get("GET /api/v1/tasks/12 ") as {
      body: string;
    };
    expect(JSON.parse(task.body).commentsCount).toBe(2);
  });

  // NOTE: Codex r87 on #438.
  test("a task this tab knew for one person is not what another person's offline edit is built on", async () => {
    const { patchFields, resetTaskMutationsForTests, undoDates } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    patchAnswer = { ...TASK, title: "Do 7" };
    await undoDates("12", { dueAt: null });
    // NOTE: another tab signs someone else in.
    await cache.setOfflineUser("8");
    users.set(
      "8",
      new Map([
        [
          "GET /api/v1/me ",
          {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              user: { id: "8", handle: "bia", name: "Bia" },
            }),
            savedAt: Date.now(),
          },
        ],
      ]),
    );
    offline.on = true;
    await expect(
      patchFields("12", { priority: 2 }, undefined, TASK.updatedAt),
    ).rejects.toThrow();
    const kept = [...(users.get("8")?.keys() ?? [])].filter((k) =>
      k.startsWith("#q/"),
    );
    expect(kept).toEqual([]);
  });

  // NOTE: Codex r85 on #438.
  test("a queue read across a logout and a sign-in back as the same person sends nothing", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kq");
    // NOTE: a reload: the queue kept on disk, nothing loaded in memory yet.
    queue.resetOfflineQueueForTests();
    afterList = () => {
      afterList = null;
      void cache.setOfflineUser(null);
      void cache.setOfflineUser("7");
    };
    offline.on = false;
    await queue.replayQueue();
    await settle();
    expect(sent).toEqual([]);
  });

  // NOTE: Codex r83 on #438.
  test("an edit that fails after a logout and a sign-in back is not queued", async () => {
    let release: () => void = () => {};
    patchHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sentNow = new Promise<void>((resolve) => {
      patchSent = resolve;
    });
    offline.on = true;
    const edit = tasks.patchTask("12", { title: "Meu" }, "kl");
    await sentNow;
    await cache.clearOfflineData();
    await cache.setOfflineUser("7");
    // NOTE: the copy read again in the new sign-in, so the queue has a task to keep the edit on.
    seed("/api/v1/tasks/12", TASK);
    seed("/api/v1/me", { user: { id: "7", handle: "ana", name: "Ana" } });
    await settle();
    release();
    await expect(edit).rejects.toThrow();
    await settle();
    expect(queue.queuedWritesNow()).toEqual([]);
    const kept = [...(users.get("7")?.keys() ?? [])].filter((k) =>
      k.startsWith("#q/"),
    );
    expect(kept).toEqual([]);
  });

  // NOTE: Codex r80 on #438.
  test("a write is not sent once someone else signed in while its first send was kept", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    // NOTE: queued behind the edit, so never sent yet: its first send is kept when it replays.
    await tasks.completeTask("12", "kc");
    offline.on = false;
    server = (req) => {
      afterPut = () => localStorage.setItem("@app:offline-user", "8");
      return Response.json({ ...TASK, ...req.body });
    };
    await queue.replayQueue();
    expect(sent.map((s) => s.path)).toEqual(["/api/v1/tasks/12"]);
  });

  test("a queue that could not be read for this person is read again by the next read", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Meu" }, "kt");
    queue.resetOfflineQueueForTests();
    failList = true;
    await cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)("http://localhost/api/v1/tasks/12");
    failList = false;
    const answer = await cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch)("http://localhost/api/v1/tasks/12");
    expect((await answer.json()).title).toBe("Meu");
    expect(queue.queuedWritesNow()).toHaveLength(1);
  });

  test("the versions saved go with the person who saved them", async () => {
    const { clearTaskSnapshots, patchFields, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      labels: [{ id: "L1", title: "x" }],
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { addLabelIds: ["L1"] }, undefined, TASK.updatedAt);
    clearTaskSnapshots();
    offline.on = true;
    await patchFields("12", { priority: 2 }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe(TASK.updatedAt);
  });

  test("a kept list read again while a replay rewrites it keeps the newer read", async () => {
    seed("/api/v1/views/mine", { data: [{ ...TASK, title: "Velho" }] });
    afterList = () => {
      afterList = null;
      seed("/api/v1/views/mine", {
        data: [
          { ...TASK, title: "Novo" },
          { ...TASK, id: "13" },
        ],
      });
    };
    await cache.updateKeptAnswers(
      "7",
      ["GET /api/v1/views/mine"],
      (_, json) => ({
        ...(json as object),
        touched: true,
      }),
    );
    const kept = users.get("7")?.get("GET /api/v1/views/mine ") as {
      body: string;
    };
    expect(JSON.parse(kept.body)).toEqual({
      data: [
        { ...TASK, title: "Novo" },
        { ...TASK, id: "13" },
      ],
      touched: true,
    });
  });

  test("a first date save is this tab's own version for a later offline edit", async () => {
    const { changeDates, patchFields, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    patchAnswer = {
      ...TASK,
      dueAt: "2026-10-20T12:00:00.000Z",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await changeDates(TASK as never, { dueAt: "2026-10-20" });
    offline.on = true;
    await patchFields("12", { priority: 2 }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T11:00:00.000Z");
  });

  test("a replayed completion takes the task out of a kept Upcoming", async () => {
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const at = `${day(1)}T12:00:00.000Z`;
    seed("/api/v1/views/mine/upcoming", {
      days: [{ date: day(1), tasks: [{ ...TASK, dueAt: at }] }],
      total: 1,
    });
    offline.on = true;
    await tasks.completeTask("12", "kcu");
    server = () =>
      Response.json({
        task: {
          ...TASK,
          dueAt: at,
          isOpen: false,
          updatedAt: "2026-10-15T11:00:00.000Z",
        },
        rolled: null,
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks).toEqual([]);
  });

  // NOTE: Codex r34 on #438.
  test("a save answered with someone else's change to another field is not a version an edit is made on", async () => {
    const { patchFields, recordTaskRead, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    recordTaskRead("12", TASK as never);
    patchAnswer = {
      ...TASK,
      title: "meu",
      description: "do colega",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { title: "meu" }, undefined, TASK.updatedAt);
    offline.on = true;
    await patchFields(
      "12",
      { description: "minha" },
      undefined,
      TASK.updatedAt,
    );
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe(TASK.updatedAt);
  });

  test("a save answered with only what it wrote is the version a later offline edit is made on", async () => {
    const { patchFields, recordTaskRead, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    recordTaskRead("12", TASK as never);
    patchAnswer = {
      ...TASK,
      title: "meu",
      updatedAt: "2026-10-15T11:00:00.000Z",
    };
    await patchFields("12", { title: "meu" }, undefined, TASK.updatedAt);
    offline.on = true;
    await patchFields("12", { priority: 2 }, undefined, TASK.updatedAt);
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T11:00:00.000Z");
  });

  test("an edit behind a waiting write sees the fields of the freshest copy kept", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kfc2");
    seed("/api/v1/tasks/12", {
      ...TASK,
      priority: 3,
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
    await tasks.patchTask(
      "12",
      { priority: 5 },
      "kfp",
      "2026-10-15T11:00:00.000Z",
    );
    const write = queue.queuedWritesNow().find((w) => w.kind === "patch");
    expect(write?.seen).toEqual({ priority: 3 });
  });

  // NOTE: Codex r33 on #438.
  test("a task created offline in an archived project stays out of My tasks' All", async () => {
    seed("/api/v1/projects/tree?includeArchived=true", {
      data: [
        {
          id: "8",
          title: "Velho",
          kind: "TEAM",
          archivedAt: "2026-10-01T00:00:00.000Z",
          children: [],
        },
      ],
    });
    offline.on = true;
    await tasks.createTask({ title: "Nova", projectId: "8" }, "kna");
    const read = cache.offlineCaching((async () =>
      Response.json({ data: [], total: 0 })) as unknown as typeof fetch);
    const { activeProjectFilter, mineFilter, openFilter } = await import(
      "@/shared/view-filters"
    );
    const filter = { and: [openFilter(), mineFilter(), activeProjectFilter()] };
    const page = await (
      await read(
        `http://localhost/api/v1/views/mine?filter=${encodeURIComponent(JSON.stringify(filter))}&offset=0`,
      )
    ).json();
    expect(page.data).toEqual([]);
  });

  test("a replayed completion of a recurring task moves it to its next day in a kept Upcoming", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const at = (shift: number) => `${day(shift)}T12:00:00.000Z`;
    seed("/api/v1/views/mine/upcoming", {
      days: [
        { date: day(1), tasks: [{ ...TASK, dueAt: at(1) }] },
        { date: day(2), tasks: [] },
      ],
      total: 1,
    });
    offline.on = true;
    await tasks.completeTask("12", "krc");
    server = () =>
      Response.json({
        task: { ...TASK, dueAt: at(2), updatedAt: "2026-10-15T11:00:00.000Z" },
        rolled: { from: at(1), to: at(2) },
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks).toEqual([]);
    expect(upcoming.days[1].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
  });

  // NOTE: Codex r32 on #438.
  const postponed = (task: Record<string, unknown>) => ({
    ...TASK,
    assignees: [],
    createdById: "7",
    review: null,
    projectId: "5",
    dueAt: `${day(0)}T12:00:00.000Z`,
    ...task,
  });

  test("a task my agent made with nobody assigned is mine when postponed into a kept Upcoming", async () => {
    setSystemTime(MIDDAY);
    seedTodayAndUpcoming(
      postponed({
        createdById: "40",
        createdBy: {
          id: "40",
          handle: "bot",
          kind: "AGENT",
          owner: { id: "7" },
        },
      }),
    );
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kag");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
  });

  test("a task waiting on a review comes into a kept Upcoming, which keeps those", async () => {
    setSystemTime(MIDDAY);
    seedTodayAndUpcoming(postponed({ review: { id: "r1" } }));
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "krv");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
  });

  test("a task of an archived project does not come into a kept Upcoming", async () => {
    seed("/api/v1/projects/tree?includeArchived=true", {
      data: [
        {
          id: "8",
          title: "Velho",
          kind: "TEAM",
          archivedAt: "2026-10-01T00:00:00.000Z",
          children: [],
        },
      ],
    });
    seedTodayAndUpcoming(postponed({ projectId: "8" }));
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kar");
    const upcoming = await readOffline("/api/v1/views/mine/upcoming");
    expect(upcoming.days[0].tasks).toEqual([]);
  });

  // NOTE: Codex r30 on #438.
  test("a task postponed out of a kept Today comes into its day in a kept Upcoming", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const day = (shift: number) =>
      new Date(Date.now() + shift * 86_400_000).toISOString().slice(0, 10);
    const mine = {
      ...TASK,
      assignees: [{ id: "7", handle: "ana", name: "Ana" }],
      createdById: "7",
      review: null,
      projectId: "5",
      dueAt: `${day(0)}T12:00:00.000Z`,
    };
    seed("/api/v1/tasks/12", mine);
    seed("/api/v1/views/mine/today", {
      overdue: [],
      today: [{ ...mine, reason: "due" }],
      inProgress: [],
      awaitingReview: [],
      waiting: [],
      counts: {
        overdue: 0,
        today: 1,
        todayTotal: 1,
        inProgress: 0,
        awaitingReview: 0,
        waiting: 0,
      },
    });
    seed("/api/v1/views/mine/upcoming", {
      days: [
        { date: day(1), tasks: [] },
        { date: day(2), tasks: [] },
      ],
      total: 0,
    });
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(1) }, "kpp");
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const today = await (
      await read("http://localhost/api/v1/views/mine/today")
    ).json();
    expect(today.today).toEqual([]);
    const upcoming = await (
      await read("http://localhost/api/v1/views/mine/upcoming")
    ).json();
    expect(upcoming.days[0].tasks.map((t: { id: string }) => t.id)).toEqual([
      "12",
    ]);
  });

  test("a status queued offline takes a dateless task out of Today's In progress", async () => {
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const doing = {
      ...TASK,
      status: { id: "3", name: "Doing", category: "IN_PROGRESS" },
      statusId: "3",
    };
    seed("/api/v1/tasks/12", doing);
    seed("/api/v1/views/mine/today", {
      overdue: [],
      today: [],
      inProgress: [{ ...doing, reason: "status" }],
      awaitingReview: [],
      waiting: [],
      counts: {
        overdue: 0,
        today: 0,
        todayTotal: 0,
        inProgress: 1,
        awaitingReview: 0,
        waiting: 0,
      },
    });
    offline.on = true;
    await tasks.patchTask("12", { statusId: "1" }, "kst");
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine/today")
    ).json();
    expect(page.inProgress).toEqual([]);
    expect(page.counts.inProgress).toBe(0);
  });

  // NOTE: Codex r29 on #438.
  test("a first comment that replays with no thread kept becomes the kept thread", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 0 });
    offline.on = true;
    await tasks.postComment("12", "oi", "kfc");
    server = () =>
      Response.json(
        { id: "c9", body: "oi", entityType: "TASK", entityId: "12" },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const task = await (await read("http://localhost/api/v1/tasks/12")).json();
    expect(task.commentsCount).toBe(1);
    const page = await (
      await read("http://localhost/api/v1/tasks/12/comments?limit=200&offset=0")
    ).json();
    expect(page.data.map((c: { id: string }) => c.id)).toEqual(["c9"]);
  });

  test("a replayed date moves the task to its section in a kept Today", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const day = (shift: number) =>
      new Date(Date.now() + shift * 86_400_000).toISOString().slice(0, 10);
    seed("/api/v1/views/mine/today", {
      overdue: [{ ...TASK, dueAt: `${day(-1)}T12:00:00.000Z`, reason: "due" }],
      today: [],
      inProgress: [],
      awaitingReview: [],
      waiting: [],
      counts: {
        overdue: 1,
        today: 0,
        todayTotal: 1,
        inProgress: 0,
        awaitingReview: 0,
        waiting: 0,
      },
    });
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(0) }, "ktr");
    server = () => Response.json({ ...TASK, dueAt: `${day(0)}T12:00:00.000Z` });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine/today")
    ).json();
    expect(page.overdue).toEqual([]);
    expect(page.today.map((t: { id: string }) => t.id)).toEqual(["12"]);
    expect(page.counts).toMatchObject({ overdue: 0, today: 1, todayTotal: 1 });
  });

  // NOTE: Codex r28 on #438.
  test("edits two tabs queued on the same copy each show their own field", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "A" }, "kt1");
    await tasks.patchTask("12", { priority: 2 }, "kt2");
    // NOTE: the second write as another tab made it, on the copy from before the first.
    const store = users.get("7") as Map<string, { body: string }>;
    for (const [key, value] of [...store.entries()]) {
      if (!key.startsWith("#q/")) continue;
      const write = JSON.parse(value.body);
      if (write.body.priority !== 2) continue;
      write.local.title = "Contrato";
      store.set(key, { ...value, body: JSON.stringify(write) });
    }
    queue.resetOfflineQueueForTests();
    server = () => "offline";
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toHaveLength(2);
    expect(queue.withQueued(TASK)).toMatchObject({ title: "A", priority: 2 });
    const read = cache.offlineCaching((async () =>
      Response.json(TASK)) as unknown as typeof fetch);
    const task = await (await read("http://localhost/api/v1/tasks/12")).json();
    expect(task).toMatchObject({ title: "A", priority: 2 });
  });

  test("a date queued offline moves the task between Today's sections, and their counts follow", async () => {
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    // NOTE: the queue reads the day again when it answers the view.
    setSystemTime(MIDDAY);
    const today = new Date().toISOString().slice(0, 10);
    const row = {
      ...TASK,
      status: { id: "3", name: "Doing", category: "IN_PROGRESS" },
      statusId: "3",
      reason: "status",
    };
    offline.on = true;
    await tasks.patchTask("12", { dueAt: today }, "ktd");
    const read = cache.offlineCaching((async () =>
      Response.json({
        overdue: [],
        today: [],
        inProgress: [row],
        awaitingReview: [],
        waiting: [],
        counts: {
          overdue: 0,
          today: 0,
          todayTotal: 0,
          inProgress: 1,
          awaitingReview: 0,
          waiting: 0,
        },
      })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine/today")
    ).json();
    expect(page.inProgress).toEqual([]);
    expect(page.today.map((t: { id: string }) => t.id)).toEqual(["12"]);
    expect(page.today[0].reason).toBe("due");
    expect(page.counts).toMatchObject({
      today: 1,
      todayTotal: 1,
      inProgress: 0,
    });
  });

  // NOTE: Codex r27 on #438.
  test("a write kept while the connection reads as healthy is sent with no reconnect", async () => {
    cut = new TypeError("network error");
    await tasks.patchTask("12", { title: "x" }, "kh");
    expect(queue.queuedWritesNow()).toHaveLength(1);
    server = () => Response.json({ ...TASK, title: "x" });
    for (let i = 0; i < 50 && queue.queuedWritesNow().length > 0; i++)
      await settle();
    expect(queue.queuedWritesNow()).toEqual([]);
    expect(sent.map((r) => r.method)).toEqual(["PATCH"]);
  });

  test("a read sent before a replay does not put the older task back in the copy", async () => {
    let answer: (response: Response) => void = () => undefined;
    const late = cache.offlineCaching(
      (() =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })) as unknown as typeof fetch,
    );
    const reading = late("http://localhost/api/v1/tasks/12");
    offline.on = true;
    await tasks.patchTask("12", { title: "Novo" }, "kf");
    server = () =>
      Response.json({
        ...TASK,
        title: "Novo",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    answer(Response.json({ ...TASK, title: "Velho" }));
    await reading;
    await settle();
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const task = await (await read("http://localhost/api/v1/tasks/12")).json();
    expect(task.title).toBe("Novo");
  });

  // NOTE: Codex r26 on #438.
  test("an edit made behind a completion on an older version than the kept copy meets its answer as a conflict", async () => {
    seed("/api/v1/tasks/12", {
      ...TASK,
      title: "de outro",
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
    offline.on = true;
    await tasks.completeTask("12", "kc");
    await tasks.patchTask(
      "12",
      { priority: 2 },
      "kb2",
      "2026-10-15T10:00:00.000Z",
    );
    server = (req) =>
      req.method === "POST"
        ? Response.json({
            task: {
              ...TASK,
              title: "de outro",
              isOpen: false,
              updatedAt: "2026-10-15T12:00:00.000Z",
            },
            rolled: null,
          })
        : Response.json({ ...TASK, priority: 2 });
    offline.on = false;
    await queue.replayQueue();
    expect(sent.map((r) => r.method)).toEqual(["POST"]);
    const [left] = queue.queuedWritesNow();
    expect(left?.failure?.status).toBe(409);
  });

  test("a write whose answer is cut off on its way is kept to be sent again", async () => {
    cut = new TypeError("network error");
    await tasks.patchTask("12", { title: "x" }, "kcut");
    expect(queue.queuedWritesNow().map((w) => w.kind)).toEqual(["patch"]);
  });

  test("an edit of this tab that replayed is the version a later offline edit is made on", async () => {
    const { patchFields, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    seed("/api/v1/tasks/12", TASK);
    offline.on = true;
    await patchFields(
      "12",
      { priority: 1 },
      undefined,
      "2026-10-15T10:00:00.000Z",
    );
    server = () =>
      Response.json({
        ...TASK,
        priority: 1,
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    offline.on = true;
    await patchFields(
      "12",
      { title: "x" },
      undefined,
      "2026-10-15T10:00:00.000Z",
    );
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T11:00:00.000Z");
  });

  // NOTE: Codex r25 on #438.
  test("a replayed comment stays in the kept thread for a read offline after it", async () => {
    seed("/api/v1/tasks/12/comments?limit=200&offset=0", {
      data: [],
      total: 0,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postComment("12", "oi", "kc9");
    server = () =>
      Response.json(
        { id: "c9", body: "oi", entityType: "TASK", entityId: "12" },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/tasks/12/comments?limit=200&offset=0")
    ).json();
    expect(page.data.map((c: { id: string }) => c.id)).toEqual(["c9"]);
  });

  test("keeping the server's value offline updates the task's rows in the kept lists", async () => {
    seed("/api/v1/views/mine", {
      data: [{ ...TASK, title: "Velho" }],
      total: 1,
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kd2");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            title: "de outro",
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    const [left] = queue.queuedWritesNow();
    offline.on = true;
    await queue.dismissWrite(left?.key ?? "");
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data[0]?.title).toBe("de outro");
  });

  // NOTE: Codex r24 on #438.
  test("a replayed create kept in a long list does not shift where its next page is read", async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      ...TASK,
      id: String(1000 + i),
    }));
    seed("/api/v1/views/mine", { data: rows, total: 250 });
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kp2");
    server = () =>
      Response.json({ ...made, id: "99", title: "Nova" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data).toHaveLength(201);
    expect(queue.serverPage(page)).toEqual({ count: 200, total: 250 });
  });

  test("a replayed date moves the task to its day in a kept Upcoming", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const day = (shift: number) =>
      new Date(Date.now() + shift * 86_400_000).toISOString().slice(0, 10);
    seed("/api/v1/views/mine/upcoming", {
      days: [
        {
          date: day(1),
          tasks: [{ ...TASK, dueAt: `${day(1)}T12:00:00.000Z` }],
        },
        { date: day(2), tasks: [] },
      ],
      total: 1,
    });
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(2) }, "kup");
    server = () => Response.json({ ...TASK, dueAt: `${day(2)}T12:00:00.000Z` });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine/upcoming")
    ).json();
    expect(page.days[0].tasks).toEqual([]);
    expect(page.days[1].tasks.map((t: { id: string }) => t.id)).toEqual(["12"]);
  });

  // NOTE: Codex r23 on #438.
  test("an edit is not made on a version this tab only read, never saved", async () => {
    const { patchFields, recordTaskRead, resetTaskMutationsForTests } =
      await import("@/client/lib/taskMutations");
    resetTaskMutationsForTests();
    seed("/api/v1/tasks/12", {
      ...TASK,
      updatedAt: "2026-10-15T12:00:00.000Z",
    });
    // NOTE: a save of this tab makes the snapshot; a read then brings a newer version into it.
    await patchFields("12", { priority: 1 });
    recordTaskRead("12", {
      ...TASK,
      updatedAt: "2026-10-15T12:00:00.000Z",
    } as never);
    offline.on = true;
    await patchFields(
      "12",
      { title: "x" },
      undefined,
      "2026-10-15T10:00:00.000Z",
    );
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T10:00:00.000Z");
  });

  test("a replayed edit replaces its rows in the kept lists", async () => {
    seed("/api/v1/views/mine", {
      data: [{ ...TASK, title: "Velho" }],
      total: 1,
    });
    offline.on = true;
    await tasks.patchTask("12", { title: "Novo" }, "kl");
    server = () => Response.json({ ...TASK, title: "Novo" });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data[0]?.title).toBe("Novo");
  });

  // NOTE: Codex r22 on #438.
  test("a start date queued offline moves a task to its day in the personal Upcoming", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const day = (shift: number) =>
      new Date(Date.now() + shift * 86_400_000).toISOString().slice(0, 10);
    offline.on = true;
    await tasks.patchTask("12", { startAt: day(3) }, "ks2");
    const read = cache.offlineCaching((async () =>
      Response.json({
        days: [
          {
            date: day(1),
            tasks: [
              {
                ...TASK,
                startAt: `${day(1)}T12:00:00.000Z`,
                reason: "start",
              },
            ],
          },
          { date: day(3), tasks: [] },
        ],
        total: 1,
      })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine/upcoming")
    ).json();
    expect(page.days[0].tasks).toEqual([]);
    expect(page.days[1].tasks.map((t: { id: string }) => t.id)).toEqual(["12"]);
  });

  test("a due date queued past the start makes the start the row's reason", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const day = (shift: number) =>
      new Date(Date.now() + shift * 86_400_000).toISOString().slice(0, 10);
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(5) }, "kr2");
    const read = cache.offlineCaching((async () =>
      Response.json({
        data: [
          {
            ...TASK,
            dueAt: `${day(2)}T12:00:00.000Z`,
            startAt: `${day(3)}T12:00:00.000Z`,
            due: "next7",
            reason: "due",
            overdue: false,
          },
        ],
        total: 1,
      })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data[0]?.due).toBe("next7");
    expect(page.data[0]?.reason).toBe("start");
  });

  // NOTE: Codex r21 on #438.
  test("a fresh read keeps the server's value of every field the waiting writes do not change", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kf");
    const read = cache.offlineCaching((async () =>
      Response.json({
        ...TASK,
        title: "do servidor",
        priority: 4,
      })) as unknown as typeof fetch);
    const task = await (await read("http://localhost/api/v1/tasks/12")).json();
    expect(task.title).toBe("meu");
    expect(task.priority).toBe(4);
    expect(
      queue.withQueued({ ...TASK, title: "x", priority: 4 }).priority,
    ).toBe(4);
  });

  test("a date queued offline moves a task to its day in Upcoming", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    const day = (shift: number) =>
      new Date(Date.now() + shift * 86_400_000).toISOString().slice(0, 10);
    offline.on = true;
    await tasks.patchTask("12", { dueAt: day(2) }, "ku");
    const read = cache.offlineCaching((async () =>
      Response.json({
        days: [
          {
            date: day(1),
            tasks: [{ ...TASK, dueAt: `${day(1)}T12:00:00.000Z` }],
          },
          { date: day(2), tasks: [] },
        ],
        total: 1,
      })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/upcoming")
    ).json();
    expect(page.days[0].tasks).toEqual([]);
    expect(page.days[1].tasks.map((t: { id: string }) => t.id)).toEqual(["12"]);
  });

  // NOTE: Codex r20 on #438.
  test("a create that replayed stays in the kept lists for a read offline after it", async () => {
    seed("/api/v1/views/mine", { data: [], total: 0 });
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kn");
    server = () =>
      Response.json({ ...made, id: "99", title: "Nova" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data.map((t: { id: string }) => t.id)).toEqual(["99"]);
  });

  test("the key's window is measured from when the request first went out", async () => {
    setSystemTime(MIDDAY);
    offline.on = true;
    // NOTE: the browser sleeps while the failing request is in flight.
    during = () => {
      setSystemTime(new Date(MIDDAY.getTime() + 26 * 60 * 60 * 1000));
    };
    await tasks.createTask({ title: "Dormiu" }, "ks");
    during = null;
    offline.on = false;
    await queue.replayQueue();
    expect(sent).toEqual([]);
    const [left] = queue.queuedWritesNow();
    expect(left?.failure?.status).toBe(queue.MAY_HAVE_LANDED);
  });

  // NOTE: Codex r19 on #438.
  test("a replay asked for during a pass that stops runs once that pass ends", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "z" }, "kz");
    offline.on = false;
    // NOTE: the pass's request fails, and the connection comes back while it is failing.
    let calls = 0;
    server = () => {
      calls += 1;
      if (calls > 1) return Response.json({ ...TASK, title: "z" });
      void queue.replayQueue();
      return "offline";
    };
    await queue.replayQueue();
    for (let i = 0; i < 50 && queue.queuedWritesNow().length > 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBe(2);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a task the server answered shows what is still queued on it, on the server's version", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kw");
    const shown = queue.withQueued({
      ...TASK,
      title: "do servidor",
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
    expect(shown.title).toBe("meu");
    expect(shown.updatedAt).toBe("2026-10-15T11:00:00.000Z");
  });

  test("an edit is made on the newer of the version shown and this tab's own save", async () => {
    const { newestVersion } = await import("@/client/lib/taskMutations");
    expect(
      newestVersion("2026-10-15T10:00:00.000Z", "2026-10-15T11:00:00.000Z"),
    ).toBe("2026-10-15T11:00:00.000Z");
    expect(
      newestVersion("2026-10-15T12:00:00.000Z", "2026-10-15T11:00:00.000Z"),
    ).toBe("2026-10-15T12:00:00.000Z");
    expect(newestVersion(undefined, "2026-10-15T11:00:00.000Z")).toBe(
      "2026-10-15T11:00:00.000Z",
    );
  });

  // NOTE: Codex r18 on #438.
  test("an edit behind a PATCH that landed is checked against the task that PATCH answered", async () => {
    offline.on = true;
    await queue.queuePatch("12", { title: "x" }, "k1", true, "7");
    await tasks.patchTask("12", { description: "meu" }, "k2");
    server = () =>
      Response.json({
        ...TASK,
        title: "x",
        description: "de outro",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    offline.on = false;
    await queue.replayQueue();
    expect(sent).toHaveLength(1);
    const [left] = queue.queuedWritesNow();
    expect(left?.failure?.status).toBe(409);
    expect(left?.failure?.current?.description).toBe("de outro");
  });

  test("a replay asked for while signed out does not stall the ones after sign-in", async () => {
    localStorage.removeItem("@app:offline-user");
    await queue.replayQueue();
    localStorage.setItem("@app:offline-user", "7");
    offline.on = true;
    await tasks.patchTask("12", { title: "y" }, "ky");
    offline.on = false;
    server = () => Response.json({ ...TASK, title: "y" });
    await queue.replayQueue();
    expect(sent.map((s) => s.key)).toHaveLength(1);
  });

  // NOTE: Codex r17 on #438.
  test("a date edited offline moves a view's row to the group the date puts it in", async () => {
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    offline.on = true;
    setSystemTime(MIDDAY);
    const today = new Date().toISOString().slice(0, 10);
    await tasks.patchTask("12", { dueAt: today }, "kd");
    const read = cache.offlineCaching((async () =>
      Response.json({
        data: [{ ...TASK, due: "noDate", overdue: false }],
        total: 1,
      })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data[0]?.due).toBe("today");
  });

  test("a list's total is the server's latest plus the tasks created offline on its first page", () => {
    expect(
      queue.listTotal(
        [
          { data: [1, 2, 3], total: 251, offlineAdded: 1 } as never,
          { data: [4], total: 250 },
        ],
        { data: [4], total: 250 },
      ),
    ).toBe(251);
  });

  // NOTE: Codex r16 on #438.
  test("an edit under a temporary id whose create already replayed is queued on the real id", async () => {
    offline.on = true;
    const made = await tasks.createTask({ title: "A" }, "ka");
    const temp = String(made.id);
    server = () => Response.json({ ...TASK, id: "99" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    offline.on = true;
    expect(
      await queue.queuePatch(temp, { title: "y" }, "kq", false, "7"),
    ).not.toBeNull();
    expect(queue.queuedWritesNow().map((w) => w.path)).toEqual([
      "/api/v1/tasks/99",
    ]);
  });

  test("a project's thread read online carries its comments still waiting", async () => {
    offline.on = true;
    await tasks.postComment({ type: "PROJECT", id: "3" }, "esperando", "kp");
    const read = cache.offlineCaching((async () =>
      Response.json({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      })) as unknown as typeof fetch);
    const page = await (
      await read(
        "http://localhost/api/v1/projects/3/comments?limit=200&offset=0",
      )
    ).json();
    expect(page.data.map((c: { body: string }) => c.body)).toEqual([
      "esperando",
    ]);
  });

  test("a refusal another tab got reaches this tab's screens", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kr");
    const told: unknown[] = [];
    const stop = queue.onServerTask((task) => told.push(task));
    const store = users.get("7") as Map<string, { body: string }>;
    for (const [key, value] of store)
      if (key.startsWith("#q/")) {
        const write = JSON.parse(value.body);
        write.state = "failed";
        write.failure = {
          status: 409,
          message: null,
          current: { ...TASK, title: "de outro" },
        };
        store.set(key, { ...value, body: JSON.stringify(write) });
      }
    const other = new BroadcastChannel("projects-offline-queue");
    other.postMessage("changed");
    other.close();
    for (let i = 0; i < 50 && told.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    stop();
    expect((told[0] as { title?: string } | undefined)?.title).toBe("de outro");
  });

  test("keeping the server's value offline keeps it as the task's copy", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "meu" }, "kk");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            title: "de outro",
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    const [left] = queue.queuedWritesNow();
    offline.on = true;
    await queue.dismissWrite(left?.key ?? "");
    const kept = users.get("7")?.get("GET /api/v1/tasks/12 ") as
      | { body: string }
      | undefined;
    expect(JSON.parse(kept?.body ?? "{}").title).toBe("de outro");
  });

  // NOTE: Codex r15 on #438.
  test("a replayed body is sent as it was made, even with a temporary id typed in it", async () => {
    offline.on = true;
    const first = await tasks.createTask({ title: "A" }, "ka");
    const temp = String(first.id);
    await tasks.createTask(
      { title: "B", description: `ver /t/${temp}` } as never,
      "kb",
    );
    server = (req) =>
      Response.json(
        { ...TASK, id: req.key === "ka" ? "99" : "100" },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(sent.map((s) => s.key)).toEqual(["ka", "kb"]);
    expect(sent[1]?.body.description).toBe(`ver /t/${temp}`);
  });

  test("a status into DONE offline is made on the task the caller shows", async () => {
    const { completeWithStatus, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    seed("/api/v1/tasks/12", {
      ...TASK,
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
    offline.on = true;
    await completeWithStatus("12", "3", null, "2026-10-15T10:00:00.000Z");
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T10:00:00.000Z");
  });

  test("a project comment goes behind the project's comments waiting", async () => {
    offline.on = true;
    await tasks.postComment({ type: "PROJECT", id: "3" }, "primeiro", "k1");
    offline.on = false;
    await tasks.postComment({ type: "PROJECT", id: "3" }, "segundo", "k2");
    expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
      ["k1", "pending"],
      ["k2", "pending"],
    ]);
  });

  // NOTE: Codex r14 on #438.
  test("a first field edit offline is made on the task the caller shows", async () => {
    const { patchFields, resetTaskMutationsForTests } = await import(
      "@/client/lib/taskMutations"
    );
    resetTaskMutationsForTests();
    seed("/api/v1/tasks/12", {
      ...TASK,
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
    offline.on = true;
    await patchFields(
      "12",
      { title: "x" },
      undefined,
      "2026-10-15T10:00:00.000Z",
    );
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T10:00:00.000Z");
  });

  test("a write that lands keeps its version for an edit another tab may be adding behind it", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kc");
    const [write] = queue.queuedWritesNow();
    server = () =>
      Response.json({
        task: { ...TASK, isOpen: false, updatedAt: "2026-10-15T11:00:00.000Z" },
        rolled: null,
      });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    expect(users.get("7")?.has(`#qv/${write?.id}`)).toBe(true);
  });

  // NOTE: Codex r13 on #438.
  test("an edit offline is made on the version the screen showed, not a newer copy another tab kept", async () => {
    seed("/api/v1/tasks/12", {
      ...TASK,
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
    offline.on = true;
    await tasks.patchTask(
      "12",
      { title: "x" },
      "km",
      "2026-10-15T10:00:00.000Z",
    );
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T10:00:00.000Z");
  });

  test("a write that went out with no answer is not sent again once the server may have forgotten its key", async () => {
    setSystemTime(MIDDAY);
    offline.on = true;
    await tasks.completeTask("12", "kc");
    setSystemTime(new Date(MIDDAY.getTime() + queue.KEY_HORIZON_MS + 60_000));
    offline.on = false;
    await queue.replayQueue();
    expect(sent).toEqual([]);
    const [left] = queue.queuedWritesNow();
    expect(left?.failure?.status).toBe(queue.MAY_HAVE_LANDED);
  });

  test("a whole day that landed is told by its date in the task's zone", async () => {
    offline.on = true;
    await queue.queuePatch("12", { dueAt: "2026-10-16" }, "kz", true, "7");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            dueAt: "2026-10-15T23:00:00.000Z",
            allDay: true,
            timezone: "Pacific/Auckland",
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  // NOTE: Codex r12 on #438.
  test("an edit behind a PATCH counted as landed from a 409 is checked against that 409's task", async () => {
    offline.on = true;
    await queue.queuePatch("12", { title: "x" }, "k1", true, "7");
    await tasks.patchTask("12", { description: "meu" }, "k2");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            title: "x",
            description: "de outro",
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(sent).toHaveLength(1);
    const [left] = queue.queuedWritesNow();
    expect(left?.failure?.status).toBe(409);
    expect(left?.failure?.current?.description).toBe("de outro");
  });

  test("a task created offline has no links, so the Gantt can read it", async () => {
    offline.on = true;
    const made = (await tasks.createTask(
      { title: "Nova" },
      "kt",
    )) as unknown as Record<string, unknown>;
    expect(made.links).toEqual([]);
  });

  // NOTE: Codex r11 on #438.
  test("a task created offline with a date shows in the group its date puts it in", async () => {
    setSystemTime(MIDDAY);
    seed("/api/v1/me", {
      user: { id: "7", handle: "ana", name: "Ana", timezone: "UTC" },
    });
    offline.on = true;
    await tasks.createTask({ title: "Hoje", dueAt: "today" } as never, "kd");
    const read = cache.offlineCaching((async () =>
      Response.json({ data: [], total: 0 })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data[0]?.due).toBe("today");
  });

  test("the tasks created offline at the top of a page are not counted as the server's rows", async () => {
    offline.on = true;
    await tasks.createTask({ title: "Nova" }, "kt");
    const rows = Array.from({ length: 200 }, (_, i) => ({
      ...TASK,
      id: String(1000 + i),
    }));
    const read = cache.offlineCaching((async () =>
      Response.json({ data: rows, total: 250 })) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/views/mine")
    ).json();
    expect(page.data).toHaveLength(201);
    expect(queue.serverPage(page)).toEqual({ count: 200, total: 250 });
  });

  test("writes another tab left are replayed when this tab hears of them online", async () => {
    offline.on = true;
    await tasks.completeTask("12", "kb");
    queue.resetOfflineQueueForTests();
    offline.on = false;
    server = () =>
      Response.json({ task: { ...TASK, isOpen: false }, rolled: null });
    const other = new BroadcastChannel("projects-offline-queue");
    other.postMessage("changed");
    other.close();
    for (let i = 0; i < 50 && sent.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent.map((s) => s.path)).toEqual(["/api/v1/tasks/12/complete"]);
  });

  // NOTE: Codex r10 on #438.
  test("a write is not sent or queued for someone who signed in while its dates were prepared", async () => {
    users.set(
      "8",
      new Map([
        [
          "GET /api/v1/tasks/12 ",
          {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(TASK),
            savedAt: Date.now(),
          },
        ],
      ]),
    );
    offline.on = true;
    const write = tasks.patchTask("12", { title: "de A" }, "kz");
    localStorage.setItem("@app:offline-user", "8");
    await expect(write).rejects.toThrow();
    expect(
      [...(users.get("8")?.keys() ?? [])].filter((k) => k.startsWith("#")),
    ).toEqual([]);
  });

  test("an edit keeps the precondition it was sent with over a newer copy", async () => {
    seed("/api/v1/tasks/12", {
      ...TASK,
      updatedAt: "2026-10-15T11:00:00.000Z",
    });
    offline.on = true;
    await tasks.patchTask(
      "12",
      { title: "x", ifUpdatedAt: "2026-10-15T10:00:00.000Z" },
      "ku",
    );
    const [write] = queue.queuedWritesNow();
    expect(write?.body.ifUpdatedAt).toBe("2026-10-15T10:00:00.000Z");
  });

  test("a task created offline is the same task under the id the server gave it", async () => {
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kt");
    const temp = String(made.id);
    offline.on = false;
    server = () =>
      Response.json({ ...TASK, id: "99", title: "Nova" }, { status: 201 });
    await queue.replayQueue();
    expect(queue.sameTaskId(temp, "99")).toBe(true);
    expect(queue.sameTaskId(temp, "12")).toBe(false);
    expect(queue.sameTaskId("12", "99")).toBe(false);
  });

  // NOTE: Codex r9 on #438.
  test("a 409 whose task holds the date with a time is not a whole-day edit having landed", async () => {
    offline.on = true;
    await tasks.patchTask("12", { dueAt: "2026-10-16" }, "kd");
    server = () =>
      Response.json(
        {
          error: "changed",
          current: {
            ...TASK,
            dueAt: "2026-10-16T15:00:00.000Z",
            allDay: false,
            updatedAt: "2026-10-15T11:00:00.000Z",
          },
        },
        { status: 409 },
      );
    await queue.replayQueue();
    const [left] = queue.queuedWritesNow();
    expect(left?.failure?.status).toBe(409);
  });

  test("a comment written offline on a project shows in its thread after a reload", async () => {
    offline.on = true;
    await tasks.postComment({ type: "PROJECT", id: "3" }, "no projeto", "kpc");
    queue.resetOfflineQueueForTests();
    await queue.replayQueue();
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read(
        "http://localhost/api/v1/projects/3/comments?limit=200&offset=0",
      )
    ).json();
    expect(page.data.map((c: { body: string }) => c.body)).toEqual([
      "no projeto",
    ]);
  });

  test("a first comment written offline shows in a thread that was never read", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 0 });
    offline.on = true;
    await tasks.postComment("12", "primeiro", "kc");
    const read = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const page = await (
      await read("http://localhost/api/v1/tasks/12/comments?limit=200&offset=0")
    ).json();
    expect(page.data.map((c: { body: string }) => c.body)).toEqual([
      "primeiro",
    ]);
  });
});

// NOTE: fazer-ai/projects#458. A reply written offline queues like a comment, filed under its root,
// and one answering a comment that is itself still waiting goes with that comment's server id.
// NOTE: fazer-ai/projects#1366. What is changed on a task whose create was refused goes with that
// create: into its body when nothing of it can have landed, and as an edit right behind it otherwise.
describe("the offline write queue: a refused create", () => {
  const create = () => queue.queuedWritesNow().find((w) => w.kind === "create");
  // NOTE: a rule's 422 is marked by the server, which looked the key up and found it free. `bare`: one
  // from before that lookup.
  const bare = (status: number) => () =>
    Response.json({ error: "não" }, { status });
  const refusal = (status: number) => () =>
    Response.json(
      { error: "não" },
      {
        status,
        headers: status === 422 ? { "Idempotency-Key-Unused": "true" } : {},
      },
    );
  const accepts = (req: Sent) =>
    req.method === "POST"
      ? Response.json(
          {
            ...TASK,
            ...req.body,
            id: "99",
            updatedAt: "2026-10-15T13:00:00.000Z",
          },
          { status: 201 },
        )
      : Response.json({ ...TASK, ...req.body, id: "99" });
  const made = async (answer: typeof server, body: object = {}) => {
    offline.on = true;
    const task = await tasks.createTask(
      { title: "Nova", ...body } as never,
      "kn",
    );
    offline.on = false;
    server = answer;
    await queue.replayQueue();
    return task.id;
  };
  const retry = async (answer: typeof server = accepts) => {
    sent.length = 0;
    server = answer;
    await queue.redoWrite(String(create()?.key), "kn2");
  };

  beforeEach(() => {
    seed("/api/v1/labels", {
      data: [
        { id: "3", title: "Urgente", color: null },
        { id: "4", title: "Cliente", color: null },
      ],
    });
  });

  test("every field changed goes in the create sent again, under a new key", async () => {
    const id = await made(refusal(422), { labelIds: ["3"] });
    const edits = [
      { title: "Corrigida" },
      { startAt: "2026-10-20" },
      { dueAt: "2026-10-21" },
      { statusId: "2" },
      { priority: 3 },
      { addAssigneeIds: ["7"] },
      { addLabelIds: ["4"] },
      { removeLabelIds: ["3"] },
    ];
    for (const edit of edits) await tasks.patchTask(id, edit as never);
    expect(create()?.state).toBe("failed");
    expect(create()?.local).toMatchObject({
      title: "Corrigida",
      priority: 3,
      statusId: "2",
      labels: [{ id: "4" }],
      assignees: [{ id: "7" }],
    });
    await retry();
    expect(sent.map((s) => [s.method, s.key, s.body])).toEqual([
      [
        "POST",
        "kn2",
        {
          title: "Corrigida",
          startAt: "2026-10-20",
          dueAt: "2026-10-21",
          statusId: "2",
          priority: 3,
          assigneeIds: ["7"],
          labelIds: ["4"],
        },
      ],
    ]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("the change is on disk, and the task reads with it after a reload", async () => {
    const id = await made(refusal(422));
    await tasks.patchTask(id, { title: "Corrigida" });
    queue.resetOfflineQueueForTests();
    const read = await cache.offlineCaching((async () =>
      Response.json({}, { status: 404 })) as unknown as typeof fetch)(
      `http://localhost/api/v1/tasks/${id}`,
    );
    expect((await read.json()).title).toBe("Corrigida");
  });

  // NOTE: fazer-ai/projects#1488. The refusal took the task out of every list it was waiting in.
  test("the task stays in the lists it was waiting in, as it is now, until it is sent or discarded", async () => {
    const mine = async () => {
      const read = await cache.offlineCaching((async () =>
        Response.json(
          { data: [{ id: "12", title: "Contrato" }], total: 1 },
          { headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch)("http://localhost/api/v1/views/mine");
      const { data, total } = await read.json();
      return [data.map((row: { title: string }) => row.title), total];
    };
    const id = await made(refusal(422));
    expect(await mine()).toEqual([["Nova", "Contrato"], 2]);
    await tasks.patchTask(id, { title: "Corrigida" });
    expect(await mine()).toEqual([["Corrigida", "Contrato"], 2]);
    queue.resetOfflineQueueForTests();
    expect(await mine()).toEqual([["Corrigida", "Contrato"], 2]);
    await retry(refusal(422));
    expect(await mine()).toEqual([["Corrigida", "Contrato"], 2]);
    await queue.dismissWrite(String(create()?.key));
    expect(await mine()).toEqual([["Contrato"], 1]);
  });

  test("a refused edit still shows the server's value in the lists", async () => {
    offline.on = true;
    await tasks.patchTask("12", { title: "Minha" });
    offline.on = false;
    server = refusal(422);
    await queue.replayQueue();
    const read = await cache.offlineCaching((async () =>
      Response.json({
        data: [{ ...TASK, title: "Contrato" }],
        total: 1,
      })) as unknown as typeof fetch)("http://localhost/api/v1/views/mine");
    expect((await read.json()).data[0].title).toBe("Contrato");
  });

  // NOTE: the page closed between the server's answer and the write leaving the queue, and the create was
  // refused when it was sent again.
  test("one the server had already made shows the server's task, once", async () => {
    const id = await made(refusal(403), { title: "Antiga" });
    queue.resolveTemporaryIdForTests(id, "99");
    const read = async (path: string, body: unknown) =>
      (
        await cache.offlineCaching((async () =>
          Response.json(body)) as unknown as typeof fetch)(
          `http://localhost${path}`,
        )
      ).json();
    const now = { ...TASK, id: "99", title: "Editada depois" };
    const { data, total } = await read("/api/v1/views/mine", {
      data: [now],
      total: 1,
    });
    expect([data.map((row: { title: string }) => row.title), total]).toEqual([
      ["Editada depois"],
      1,
    ]);
    expect((await read("/api/v1/tasks/99", now)).title).toBe("Editada depois");
  });

  test("discarding the create drops the change with it", async () => {
    const id = await made(refusal(422));
    await tasks.patchTask(id, { title: "Corrigida" });
    await queue.dismissWrite(String(create()?.key));
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a create that may have landed is sent again as it was, and the changes follow as one edit", async () => {
    let attempts = 0;
    const id = await made(() =>
      ++attempts === 1 ? "offline" : refusal(404)(),
    );
    await queue.replayQueue();
    expect(create()?.state).toBe("failed");
    await tasks.patchTask(id, { title: "Corrigida" });
    await tasks.patchTask(id, { addLabelIds: ["3"] } as never);
    await tasks.patchTask(id, { addLabelIds: ["4"] } as never);
    await tasks.patchTask(id, { removeLabelIds: ["3"] } as never);
    await retry();
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ["POST", "/api/v1/tasks", { title: "Nova" }],
      [
        "PATCH",
        "/api/v1/tasks/99",
        {
          title: "Corrigida",
          addLabelIds: ["4"],
          removeLabelIds: ["3"],
          ifUpdatedAt: "2026-10-15T13:00:00.000Z",
        },
      ],
    ]);
    expect(sent[0]?.key).toBe("kn");
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a create that turns out refused by its body takes the changes kept for after it", async () => {
    let attempts = 0;
    const id = await made(() =>
      ++attempts === 1 ? "offline" : refusal(404)(),
    );
    await queue.replayQueue();
    await tasks.patchTask(id, { title: "Corrigida" });
    await retry(refusal(422));
    await retry();
    expect(sent.map((s) => [s.key, s.body])).toEqual([
      ["kn2", { title: "Corrigida" }],
    ]);
  });

  // NOTE: a version published between the two attempts may refuse the body before the key is looked up,
  // and a key found taken by another body is a 422 as well. The first attempt may have made the task.
  test("a 422 that does not prove the first attempt saved nothing keeps the key and the body", async () => {
    const id = await made(bare(422));
    expect(create()?.state).toBe("failed");
    await tasks.patchTask(id, { title: "Corrigida" });
    await retry();
    expect(sent.map((s) => [s.method, s.key, s.body.title])).toEqual([
      ["POST", "kn", "Nova"],
      ["PATCH", expect.any(String), "Corrigida"],
    ]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("past the key's horizon the retry the person asked for goes under a new key", async () => {
    setSystemTime(MIDDAY);
    let attempts = 0;
    await made(() => (++attempts === 1 ? "offline" : refusal(404)()));
    setSystemTime(new Date(MIDDAY.getTime() + queue.KEY_HORIZON_MS + 1000));
    await queue.replayQueue();
    expect(create()?.failure?.status).toBe(queue.MAY_HAVE_LANDED);
    await retry();
    expect(sent.map((s) => s.key)).toEqual(["kn2"]);
  });

  test("a change made while the create is out again reaches the task", async () => {
    const id = await made(refusal(422));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let out = () => {};
    const started = new Promise<void>((resolve) => {
      out = resolve;
    });
    const retrying = retry(async (req) => {
      if (req.method === "POST") {
        out();
        await held;
      }
      return accepts(req);
    });
    await started;
    await tasks.patchTask(id, { title: "Durante" });
    release();
    await retrying;
    await queue.replayQueue();
    expect(sent.map((s) => [s.method, s.body.title])).toEqual([
      ["POST", "Nova"],
      ["PATCH", "Durante"],
    ]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("and stays with the create when that is refused again", async () => {
    offline.on = true;
    const { id } = await tasks.createTask({ title: "Nova" }, "kn");
    await tasks.patchTask(id, { title: "Durante" });
    offline.on = false;
    server = refusal(422);
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toHaveLength(1);
    expect(create()?.local.title).toBe("Durante");
    await retry();
    expect(sent.map((s) => s.body)).toEqual([{ title: "Durante" }]);
  });

  test("a completion and the edit that waited behind it go into the create refused before them", async () => {
    offline.on = true;
    const { id } = await tasks.createTask({ title: "Nova" }, "kn");
    const done = await tasks.completeTask(id, "kc");
    await tasks.patchTask(id, { title: "Depois" }, "kp");
    offline.on = false;
    server = refusal(422);
    await queue.replayQueue();
    expect(queue.queuedWritesNow().map((w) => [w.kind, w.state])).toEqual([
      ["create", "failed"],
    ]);
    await retry();
    expect(sent.map((s) => s.body)).toEqual([
      { title: "Depois", statusId: done.task.statusId },
    ]);
  });

  // NOTE: fazer-ai/projects#1369. A repeating task created already done records nothing and stays on its date.
  const NOON = "2027-01-10T12:00:00.000Z";
  const DAILY = { dueAt: "2027-01-10", recurrence: "daily" };
  const doneStatus = async (id: string) =>
    String((await tasks.completeTask(id, "kc")).task.statusId);
  for (const [name, complete] of [
    ["the button", async (id: string) => doneStatus(id)],
    [
      "a done status",
      async (id: string) => {
        const statusId = await doneStatus(id);
        await tasks.reopenTask(id, "kr");
        await tasks.patchTask(id, { statusId, occurrence: NOON } as never);
        return statusId;
      },
    ],
  ] as const)
    test(`a repeating task completed by ${name} while its create is refused is completed after it, on the date it was made on`, async () => {
      const id = await made(refusal(422), DAILY);
      const statusId = await complete(id);
      await tasks.patchTask(id, { dueAt: "2027-01-12" });
      expect(create()?.local.doneAt).not.toBeNull();
      await retry();
      const [post, patch] = sent;
      expect(sent).toHaveLength(2);
      expect(post?.body).toMatchObject({
        dueAt: "2027-01-12",
        recurrence: "daily",
      });
      expect(post?.body.statusId).not.toBe(statusId);
      expect(patch?.body).toMatchObject({
        statusId,
        occurrence: "2027-01-12T12:00:00.000Z",
      });
      expect(queue.queuedWritesNow()).toEqual([]);
    });

  for (const how of ["complete", "patch"] as const)
    test(`a repeating task completed offline (${how}) is completed after its refused create is sent again`, async () => {
      offline.on = true;
      const { id } = await tasks.createTask(
        { title: "Nova", ...DAILY } as never,
        "kn",
      );
      const statusId = await doneStatus(id);
      if (how === "patch") {
        await tasks.reopenTask(id, "kr");
        await tasks.patchTask(id, { statusId, occurrence: NOON } as never);
      }
      offline.on = false;
      server = refusal(422);
      await queue.replayQueue();
      await retry();
      expect(sent.map((s) => s.body.statusId === statusId)).toEqual([
        false,
        true,
      ]);
      expect(sent[1]?.body.occurrence).toBe(NOON);
      expect(queue.queuedWritesNow()).toEqual([]);
    });

  // NOTE: fazer-ai/projects#1381. A kept edit folded a second time was compared with what it had itself
  // changed, so the create accepted at last failed it as someone else's change.
  test("a repeating task completed on a refused create is completed after a second refusal", async () => {
    const id = await made(refusal(422), DAILY);
    const statusId = await doneStatus(id);
    await retry(refusal(422));
    await retry();
    expect(sent.map((s) => [s.method, s.body.statusId === statusId])).toEqual([
      ["POST", false],
      ["PATCH", true],
    ]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a status changed twice on a create that may have landed goes behind it, with the title", async () => {
    const id = await made(bare(422), { statusId: "1" });
    const statusId = await doneStatus(id);
    await tasks.patchTask(id, { statusId: "3" });
    await tasks.patchTask(id, { statusId, title: "Corrigida" });
    await retry();
    expect(sent.map((s) => [s.method, s.body.title, s.body.statusId])).toEqual([
      ["POST", "Nova", "1"],
      ["PATCH", "Corrigida", statusId],
    ]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("the kept edit still meets a change someone made on the task as a conflict", async () => {
    const id = await made(bare(422), { statusId: "1" });
    await tasks.patchTask(id, { title: "Corrigida" });
    await tasks.patchTask(id, { title: "Corrigida de novo" });
    await retry((req) =>
      Response.json(
        { ...TASK, ...req.body, id: "99", title: "Do colega" },
        { status: 201 },
      ),
    );
    expect(sent.map((s) => s.method)).toEqual(["POST"]);
    expect(queue.queuedWritesNow().map((w) => w.failure?.status)).toEqual([
      409,
    ]);
  });

  test("a whole day kept for after the create is made on the dates that went into it", async () => {
    const id = await made(refusal(422));
    await tasks.patchTask(id, { allDay: false } as never);
    await tasks.patchTask(id, { dueAt: "2027-01-12" });
    await retry((req) =>
      req.method === "POST"
        ? Response.json(
            { ...TASK, ...req.body, id: "99", allDay: true },
            { status: 201 },
          )
        : accepts(req),
    );
    expect(sent.map((s) => s.method)).toEqual(["POST", "PATCH"]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a repeating task reopened before the create is sent again is not completed", async () => {
    const id = await made(refusal(422), DAILY);
    await tasks.completeTask(id, "kc");
    const open = await tasks.reopenTask(id, "kr");
    await retry();
    expect(sent.map((s) => [s.method, s.body.statusId])).toEqual([
      ["POST", open.statusId],
    ]);
  });

  test("a repeating task whose create had landed is completed on the date it was made on, not the one it is on by then", async () => {
    let attempts = 0;
    const id = await made(
      () => (++attempts === 1 ? "offline" : refusal(404)()),
      DAILY,
    );
    await queue.replayQueue();
    await tasks.completeTask(id, "kc");
    await retry((req) =>
      req.method === "POST"
        ? Response.json(
            {
              ...TASK,
              id: "99",
              dueAt: "2027-01-11T12:00:00.000Z",
              updatedAt: "2026-10-15T13:00:00.000Z",
            },
            { status: 201 },
          )
        : Response.json({ ...TASK, ...req.body, id: "99" }),
    );
    expect(sent.map((s) => s.body.occurrence)).toEqual([undefined, NOON]);
  });

  test("a repeating task with a start and no due date is completed on its start, at noon in its own time zone", async () => {
    const id = await made(refusal(422), {
      startAt: "2027-01-10",
      recurrence: "daily",
    });
    await tasks.completeTask(id, "kc");
    await retry((req) =>
      Response.json(
        {
          ...TASK,
          id: "99",
          startAt: "2027-01-10T15:00:00.000Z",
          timezone: "America/Sao_Paulo",
        },
        { status: req.method === "POST" ? 201 : 200 },
      ),
    );
    expect(sent.map((s) => s.body.occurrence)).toEqual([
      undefined,
      "2027-01-10T15:00:00.000Z",
    ]);
  });

  test("changes made during the retry go behind the one kept for after the create, with no conflict of its own", async () => {
    let attempts = 0;
    const id = await made(() =>
      ++attempts === 1 ? "offline" : refusal(404)(),
    );
    await queue.replayQueue();
    await tasks.patchTask(id, { title: "Corrigida" });
    let version = 0;
    let cut = true;
    let during: Promise<unknown> | null = null;
    let now: Record<string, unknown> = { ...TASK, id: "99" };
    await retry(async (req) => {
      if (req.method === "POST")
        during = tasks.patchTask(id, { title: "Durante" });
      await during;
      if (req.method === "PATCH" && cut) throw new TypeError("Failed to fetch");
      if (req.method === "PATCH" && req.body.ifUpdatedAt !== now.updatedAt)
        return Response.json(
          { error: "Conflict", current: now },
          { status: 409 },
        );
      const { ifUpdatedAt: _, ...fields } = req.body;
      now = {
        ...now,
        ...fields,
        updatedAt: `2026-10-15T13:00:0${version++}.000Z`,
      };
      return Response.json(now, { status: req.method === "POST" ? 201 : 200 });
    });
    // NOTE: the pass the edit asked for while the retry ran ends on its own.
    await new Promise((resolve) => setTimeout(resolve, 20));
    // NOTE: and so after a reload between them.
    queue.resetOfflineQueueForTests();
    cut = false;
    sent.length = 0;
    await queue.replayQueue();
    expect(sent.map((s) => [s.method, s.body.title])).toEqual([
      ["PATCH", "Corrigida"],
      ["PATCH", "Durante"],
    ]);
    expect(queue.queuedWritesNow()).toEqual([]);
  });

  test("a pass cut after the kept change was written and before the create went sends it once", async () => {
    let attempts = 0;
    const id = await made(() =>
      ++attempts === 1 ? "offline" : refusal(404)(),
    );
    await queue.replayQueue();
    await tasks.patchTask(id, { title: "Corrigida" });
    const store = users.get("7") as Map<string, { body: string }>;
    const [entry, kept] = [...store].find(([k]) => k.startsWith("#q/")) as [
      string,
      { body: string },
    ];
    const write = JSON.parse(kept.body);
    store.set(entry, {
      ...kept,
      body: JSON.stringify({ ...write, state: "pending", failure: undefined }),
    });
    store.set(`${entry}-edits`, {
      ...kept,
      body: JSON.stringify({
        ...write,
        id: `${write.id}-edits`,
        key: "antes",
        kind: "patch",
        method: "PATCH",
        path: `/api/v1/tasks/${id}`,
        body: write.edits.patch,
        seen: write.edits.seen,
        edits: undefined,
        failure: undefined,
        state: "pending",
        after: write.id,
      }),
    });
    queue.resetOfflineQueueForTests();
    sent.length = 0;
    // NOTE: the edit gets no answer the first time, so what a reload finds is the entry on disk. It is read
    // before the next pass, which would never end on one waiting for itself.
    server = (req) => (req.method === "PATCH" ? "offline" : accepts(req));
    await queue.replayQueue();
    const left = [...store].flatMap(([k, v]) =>
      k.startsWith("#q/") ? [JSON.parse(v.body)] : [],
    );
    expect(left.map((w) => [w.id, w.after])).toEqual([
      [`${write.id}-edits`, write.id],
    ]);
    expect(queue.queuedWritesNow()).toHaveLength(1);
    queue.resetOfflineQueueForTests();
    server = accepts;
    await queue.replayQueue();
    expect(sent.map((s) => [s.method, s.body.title])).toEqual([
      ["POST", "Nova"],
      ["PATCH", "Corrigida"],
    ]);
    expect(queue.queuedWritesNow()).toEqual([]);
    expect([...store.keys()].filter((k) => k.startsWith("#q/"))).toEqual([]);
  });

  test("completing and reopening the task go with the create", async () => {
    const id = await made(refusal(422));
    const done = await tasks.completeTask(id, "kc");
    expect(done.task.doneAt).not.toBeNull();
    expect(create()?.body.statusId).toBe(done.task.statusId);
    const open = await tasks.reopenTask(id, "kr");
    expect(open.doneAt).toBeNull();
    expect(open.statusId).not.toBe(done.task.statusId);
    await retry();
    expect(sent.map((s) => [s.path, s.body])).toEqual([
      ["/api/v1/tasks", { title: "Nova", statusId: open.statusId }],
    ]);
  });

  test("what went into the create is no longer an edit of its own on disk", async () => {
    offline.on = true;
    const { id } = await tasks.createTask({ title: "Nova" }, "kn");
    await tasks.patchTask(id, { title: "Durante" });
    offline.on = false;
    server = refusal(422);
    await queue.replayQueue();
    queue.resetOfflineQueueForTests();
    await queue.replayQueue();
    expect(queue.queuedWritesNow().map((w) => [w.kind, w.state])).toEqual([
      ["create", "failed"],
    ]);
  });

  test("a change kept for after the create survives a reload between the two", async () => {
    let attempts = 0;
    const id = await made(() =>
      ++attempts === 1 ? "offline" : refusal(404)(),
    );
    await queue.replayQueue();
    await tasks.patchTask(id, { title: "Corrigida" });
    await retry((req) => (req.method === "POST" ? accepts(req) : "offline"));
    queue.resetOfflineQueueForTests();
    sent.length = 0;
    server = accepts;
    await queue.replayQueue();
    expect(sent.map((s) => [s.method, s.path, s.body.title])).toEqual([
      ["PATCH", "/api/v1/tasks/99", "Corrigida"],
    ]);
  });

  test("a change made in another tab goes with the retry of this one", async () => {
    await made(refusal(422));
    const [entry, kept] = [...(users.get("7") ?? [])].find(([k]) =>
      k.startsWith("#q/"),
    ) as [string, { body: string }];
    const write = JSON.parse(kept.body);
    users.get("7")?.set(entry, {
      ...kept,
      body: JSON.stringify({ ...write, body: { title: "Da outra aba" } }),
    } as never);
    await retry();
    expect(sent.map((s) => s.body)).toEqual([{ title: "Da outra aba" }]);
  });

  test("a change another tab's retry overtook goes behind that create", async () => {
    const id = await made(refusal(422));
    const entry = [...(users.get("7")?.keys() ?? [])].find((k) =>
      k.startsWith("#q/"),
    ) as string;
    const kept = users.get("7")?.get(entry) as { body: string };
    users.get("7")?.set(entry, {
      ...kept,
      body: JSON.stringify({
        ...JSON.parse(kept.body),
        key: "outra",
        state: "pending",
        failure: undefined,
      }),
    });
    server = accepts;
    sent.length = 0;
    await tasks.patchTask(id, { title: "Daqui" });
    await queue.replayQueue();
    expect(sent.map((s) => [s.method, s.body.title])).toEqual([
      ["POST", "Nova"],
      ["PATCH", "Daqui"],
    ]);
  });
});

describe("the offline write queue: replies", () => {
  const offlineRead = () =>
    cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
  const rootOf = (id: string) => ({
    id,
    entityType: "TASK",
    entityId: "12",
    authorId: "7",
    body: "a raiz",
    parentId: null,
    reactions: [],
    replies: [],
    repliesCount: 0,
    deleted: false,
  });

  test("a reply to a comment still waiting goes, on replay, to the id the server gave that comment", async () => {
    offline.on = true;
    const made = await tasks.postComment("12", "a raiz", "kr");
    const temp = String(made.id);
    expect(temp).toStartWith("offline-");
    const answer = await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: temp, rootId: temp },
      "a resposta",
      "ka",
    );
    expect(queue.isQueuedResult(answer)).toBe(true);
    expect(answer.parentId).toBe(temp);
    server = (req) =>
      req.path === "/api/v1/tasks/12/comments"
        ? Response.json({ ...rootOf("50") }, { status: 201 })
        : Response.json(
            { ...rootOf("51"), parentId: "50", body: "a resposta" },
            { status: 201 },
          );
    await queue.replayQueue();
    expect(sent.map((s) => [s.path, s.key, s.body])).toEqual([
      ["/api/v1/tasks/12/comments", "kr", { body: "a raiz" }],
      [
        "/api/v1/comments/50/replies",
        "ka",
        { body: "a resposta", taskId: "12" },
      ],
    ]);
    expect(queue.realCommentIdOf(temp)).toBe("50");
    // NOTE: a comment's id is not a task's: the tasks' map stays as it was.
    expect(queue.realIdOf(temp)).toBe(temp);
  });

  // NOTE: fazer-ai/projects#1317. Task and thread synced, then someone merged the task before the
  // reply went: it names the task by its real id from the first send on, and every retry sends that.
  test("a reply on a task created offline names the task's real id from its first send, retries included, and so does an edit", async () => {
    offline.on = true;
    const made = await tasks.createTask({ title: "Nova" }, "kt");
    const temp = String(made.id);
    const root = await tasks.postComment(temp, "a raiz", "kr");
    await tasks.postReply(
      { type: "TASK", id: temp },
      { id: String(root.id), rootId: String(root.id) },
      "a resposta",
      "ka",
    );
    let replies = 0;
    server = (req) => {
      if (req.path === "/api/v1/tasks")
        return Response.json(
          { ...TASK, id: "99", title: "Nova" },
          { status: 201 },
        );
      if (!req.path.endsWith("/replies"))
        return Response.json({ ...rootOf("50") }, { status: 201 });
      replies += 1;
      return replies === 1
        ? Response.json({ error: "Unavailable" }, { status: 503 })
        : Response.json(
            {
              error: "This conversation is on task #70 now",
              code: "comment_moved",
              taskId: "70",
            },
            { status: 409 },
          );
    };
    await queue.replayQueue();
    await queue.replayQueue();
    const sentReplies = sent.filter((s) => s.path.endsWith("/replies"));
    expect(sentReplies.map((s) => [s.path, s.key, s.body])).toEqual([
      [
        "/api/v1/comments/50/replies",
        "ka",
        { body: "a resposta", taskId: "99" },
      ],
      [
        "/api/v1/comments/50/replies",
        "ka",
        { body: "a resposta", taskId: "99" },
      ],
    ]);
    expect(queue.queuedWritesNow().map((w) => [w.key, w.state])).toEqual([
      ["ka", "failed"],
    ]);
    // NOTE: an edit made from the panel still open on the temporary id names the real one too.
    offline.on = false;
    await tasks.editComment("50", "editado", "ke", temp);
    expect(commentBodies.at(-1)).toEqual({ body: "editado", taskId: "99" });
  });

  // NOTE: fazer-ai/projects#1317. A reply an earlier version queued on a task with its text alone takes
  // that task before its first send. One that version already sent with no answer may or may not be on
  // the server, and sent again with its text alone a merge since would put it on the task the thread
  // went to: it is kept with its key and body and not sent, and Try again sends it naming its task.
  test("a reply an earlier version queued with its text alone names its task on the first send, and one already sent is kept unsent for the person to check (bug: resent with no task to a thread merged meanwhile)", async () => {
    offline.on = true;
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "nunca enviada",
      "ka",
    );
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "41", rootId: "41" },
      "já enviada",
      "kb",
    );
    const store = users.get("7") as Map<string, { body: string }>;
    for (const [key, value] of [...store.entries()]) {
      if (!key.startsWith("#q/")) continue;
      const write = JSON.parse(value.body);
      write.body = { body: write.body.body };
      if (write.key === "kb") write.sentAt = Date.now();
      else delete write.sentAt;
      store.set(key, { ...value, body: JSON.stringify(write) });
    }
    queue.resetOfflineQueueForTests();
    server = (req) =>
      Response.json(
        { ...rootOf(req.key === "ka" ? "50" : "51"), parentId: "40" },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(sent.map((s) => [s.key, s.body])).toEqual([
      ["ka", { body: "nunca enviada", taskId: "12" }],
    ]);
    const kept = queue.queuedWritesNow().find((w) => w.key === "kb");
    expect([kept?.state, kept?.failure?.status, kept?.body]).toEqual([
      "failed",
      queue.REPLY_UNCHECKED,
      { body: "já enviada" },
    ]);
    // NOTE: kept across a reload, never sent by a later replay.
    queue.resetOfflineQueueForTests();
    await queue.replayQueue();
    expect(sent.map((s) => s.key)).toEqual(["ka"]);
    await queue.redoWrite("kb", "kb2");
    expect(sent.map((s) => [s.key, s.body])).toEqual([
      ["ka", { body: "nunca enviada", taskId: "12" }],
      ["kb2", { body: "já enviada", taskId: "12" }],
    ]);
  });

  test("a reply waiting shows under its root in the thread's copy, and the page still counts roots", async () => {
    seed("/api/v1/tasks/12/comments", {
      data: [rootOf("40")],
      total: 1,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "pendente",
      "ka",
    );
    const page = await (
      await offlineRead()("http://localhost/api/v1/tasks/12/comments")
    ).json();
    expect(page.total).toBe(1);
    expect(page.data).toHaveLength(1);
    expect(page.data[0].repliesCount).toBe(1);
    expect(page.data[0].replies.map((c: { body: string }) => c.body)).toEqual([
      "pendente",
    ]);
  });

  // NOTE: fazer-ai/projects#491.
  test("a reply replayed counts one more on the kept task", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 1 });
    seed("/api/v1/tasks/12/comments", {
      data: [rootOf("40")],
      total: 1,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "enviada",
      "ka",
    );
    server = () =>
      Response.json(
        { ...rootOf("41"), parentId: "40", body: "enviada" },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await (
      await offlineRead()("http://localhost/api/v1/tasks/12")
    ).json();
    expect(task.commentsCount).toBe(2);
  });

  // NOTE: Codex r3 and r5 on #512.
  test("a root replayed counts one more on a task read after its kept thread, not the thread's stale sum", async () => {
    const before = Date.now() - 2000;
    const users7 = users.get("7") ?? new Map();
    users7.set("GET /api/v1/tasks/12/comments ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          {
            ...rootOf("40"),
            replies: ["41", "42", "43"].map((id) => ({
              ...rootOf(id),
              parentId: "40",
            })),
            repliesCount: 3,
          },
        ],
        total: 1,
        limit: 200,
        offset: 0,
      }),
      savedAt: before,
      sentAt: before,
    });
    // NOTE: read after the thread: two replies deleted since, the task counts what is left.
    users7.set("GET /api/v1/tasks/12 ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...TASK, commentsCount: 2 }),
      savedAt: before + 1000,
      sentAt: before + 1000,
    });
    users.set("7", users7);
    offline.on = true;
    await tasks.postComment("12", "outra raiz", "kr");
    server = () =>
      Response.json({ ...rootOf("44"), body: "outra raiz" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await (
      await offlineRead()("http://localhost/api/v1/tasks/12")
    ).json();
    expect(task.commentsCount).toBe(3);
  });

  // NOTE: Codex r6 on #512.
  test("a comment replayed after its answer was lost is not counted again on a task read since", async () => {
    const before = Date.now() - 2000;
    const users7 = users.get("7") ?? new Map();
    users7.set("GET /api/v1/tasks/12/comments ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [rootOf("40")],
        total: 1,
        limit: 200,
        offset: 0,
      }),
      savedAt: before,
      sentAt: before,
    });
    users.set("7", users7);
    offline.on = true;
    await tasks.postComment("12", "outra raiz", "kr");
    // NOTE: the first send lands and its answer is lost; a task read since counts it.
    server = () => "offline";
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    users7.set("GET /api/v1/tasks/12 ", {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ...TASK, commentsCount: 2 }),
      savedAt: Date.now(),
      sentAt: Date.now(),
    });
    server = () =>
      Response.json(
        { ...rootOf("44"), body: "outra raiz" },
        { status: 201, headers: { "idempotent-replayed": "true" } },
      );
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await (
      await offlineRead()("http://localhost/api/v1/tasks/12")
    ).json();
    expect(task.commentsCount).toBe(2);
  });

  // NOTE: Codex r1 on #512.
  test("a reply replayed under a deleted root's placeholder does not count the placeholder", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 1 });
    seed("/api/v1/tasks/12/comments", {
      data: [
        {
          ...rootOf("40"),
          body: "",
          deleted: true,
          replies: [{ ...rootOf("41"), parentId: "40" }],
          repliesCount: 1,
        },
      ],
      total: 1,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "enviada",
      "ka",
    );
    server = () =>
      Response.json(
        { ...rootOf("42"), parentId: "40", body: "enviada" },
        { status: 201 },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await (
      await offlineRead()("http://localhost/api/v1/tasks/12")
    ).json();
    expect(task.commentsCount).toBe(2);
  });

  // NOTE: fazer-ai/projects#491 (Codex r6 on #488).
  test("a root replayed on a task with replies counts one more on the kept task, not the page's roots", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 4 });
    seed("/api/v1/tasks/12/comments", {
      data: [
        {
          ...rootOf("40"),
          replies: ["41", "42", "43"].map((id) => ({
            ...rootOf(id),
            parentId: "40",
          })),
          repliesCount: 3,
        },
      ],
      total: 1,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postComment("12", "outra raiz", "kr");
    server = () =>
      Response.json({ ...rootOf("44"), body: "outra raiz" }, { status: 201 });
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await (
      await offlineRead()("http://localhost/api/v1/tasks/12")
    ).json();
    expect(task.commentsCount).toBe(5);
  });

  // NOTE: fazer-ai/projects#491.
  test("a reply replayed that the kept thread already holds is not counted twice", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 2 });
    seed("/api/v1/tasks/12/comments", {
      data: [
        {
          ...rootOf("40"),
          replies: [{ ...rootOf("41"), parentId: "40", body: "enviada" }],
          repliesCount: 1,
        },
      ],
      total: 1,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "enviada",
      "ka",
    );
    server = () =>
      Response.json(
        { ...rootOf("41"), parentId: "40", body: "enviada" },
        { status: 201, headers: { "idempotent-replayed": "true" } },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await (
      await offlineRead()("http://localhost/api/v1/tasks/12")
    ).json();
    expect(task.commentsCount).toBe(2);
  });

  // NOTE: fazer-ai/projects#491.
  test("a reply replayed that the kept thread already holds still counts on a kept task read before it", async () => {
    seed("/api/v1/tasks/12", { ...TASK, commentsCount: 1 });
    seed("/api/v1/tasks/12/comments", {
      data: [
        {
          ...rootOf("40"),
          replies: [{ ...rootOf("41"), parentId: "40", body: "enviada" }],
          repliesCount: 1,
        },
      ],
      total: 1,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "enviada",
      "ka",
    );
    server = () =>
      Response.json(
        { ...rootOf("41"), parentId: "40", body: "enviada" },
        { status: 201, headers: { "idempotent-replayed": "true" } },
      );
    offline.on = false;
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const task = await (
      await offlineRead()("http://localhost/api/v1/tasks/12")
    ).json();
    expect(task.commentsCount).toBe(2);
  });

  test("a reply replayed is kept under its root in the thread's copy", async () => {
    seed("/api/v1/tasks/12/comments", {
      data: [rootOf("40")],
      total: 1,
      limit: 200,
      offset: 0,
    });
    offline.on = true;
    await tasks.postReply(
      { type: "TASK", id: "12" },
      { id: "40", rootId: "40" },
      "enviada",
      "ka",
    );
    server = () =>
      Response.json(
        { ...rootOf("41"), parentId: "40", body: "enviada" },
        { status: 201 },
      );
    await queue.replayQueue();
    expect(queue.queuedWritesNow()).toEqual([]);
    const page = await (
      await offlineRead()("http://localhost/api/v1/tasks/12/comments")
    ).json();
    expect(page.total).toBe(1);
    expect(page.data.map((c: { id: string }) => c.id)).toEqual(["40"]);
    expect(page.data[0].replies.map((c: { id: string }) => c.id)).toEqual([
      "41",
    ]);
  });
});
