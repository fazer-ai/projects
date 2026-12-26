/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as cache from "@/client/lib/offlineCache";
import * as queue from "@/client/lib/offlineQueue";
import {
  rememberOrganizations,
  resetOrganizationDirectoryForTests,
  setPageOrganizationSlugForTests,
} from "@/client/lib/pageOrganization";

// NOTE: fazer-ai/projects#781. What was written offline in one organization is sent from a page of
// another: with the slug and the id of the one it was made in, into that one's store, in its order,
// once, and with nothing of it on the page. The real API client runs over a stubbed `fetch`, so what is
// checked is what leaves the browser.

const ACME = "7~o2"; // the page's organization
const BETA = "7~o3"; // where the writes wait
const V0 = "2026-12-01T10:00:00.000Z";
const V1 = "2026-12-02T10:00:00.000Z";

type Kept = { body: string } & Record<string, unknown>;
const stores = new Map<string, Map<string, Kept>>();
const store: cache.AnswerStore = {
  exists: async (user) => stores.has(user),
  get: async (user, key) => stores.get(user)?.get(key) as never,
  // NOTE: like IndexedDB, a write to a store that is not there makes it.
  async put(user, key, value) {
    if (!stores.has(user)) stores.set(user, new Map());
    stores.get(user)?.set(key, value as never);
  },
  async rewrite(user, key, change) {
    const next = change(stores.get(user)?.get(key) as never);
    if (next) await store.put(user, key, next);
  },
  drop: async (user) => void stores.delete(user),
  async list(user, prefix) {
    if (!stores.has(user)) stores.set(user, new Map());
    return [...(stores.get(user) ?? [])]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : 1)) as never;
  },
  remove: async (user, key) => void stores.get(user)?.delete(key),
};

interface Sent {
  method: string;
  path: string;
  org: string | null;
  pin: string | null;
  key: string | null;
  body: Record<string, unknown>;
}
const sent: Sent[] = [];
const writes = () => sent.filter((r) => r.method !== "GET");
let membership: { id: string; slug: string; suspended: boolean }[] = [];
let server: (req: Sent) => Response | Promise<Response> = () =>
  Response.json({});
let session: () => Response = () =>
  Response.json({ user: { id: "7" }, organizations: membership });

const task = (over: Record<string, unknown> = {}) => ({
  id: "12",
  title: "Contrato da Beta",
  description: null,
  priority: 0,
  projectId: "5",
  statusId: "1",
  status: { id: "1", name: "A fazer", category: "TODO" },
  isOpen: true,
  doneAt: null,
  dueAt: null,
  startAt: null,
  allDay: false,
  labels: [],
  assignees: [],
  commentsCount: 0,
  updatedAt: V0,
  ...over,
});

function seed(owner: string, key: string, json: unknown) {
  const map = stores.get(owner) ?? new Map();
  map.set(key, {
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(json),
    savedAt: Date.now(),
    sentAt: Date.now() - 60_000,
  });
  stores.set(owner, map);
}

function wait(owner: string, over: Partial<queue.QueuedWrite>) {
  const id = over.id ?? "w1";
  const write = {
    key: `key-${id}`,
    kind: "patch",
    method: "PATCH",
    path: "/api/v1/tasks/12",
    body: { title: "Contrato novo", ifUpdatedAt: V0 },
    taskId: "12",
    at: 1000,
    state: "pending",
    local: task({ title: "Contrato novo" }),
    after: null,
    ...over,
    id,
  } as queue.QueuedWrite;
  seed(owner, `#q/${String(write.at).padStart(15, "0")}/${id}`, write);
  return write;
}

const kept = (owner: string, key: string) => {
  const body = stores.get(owner)?.get(key)?.body;
  return body === undefined ? undefined : JSON.parse(body);
};
const waitingIn = (owner: string): queue.QueuedWrite[] =>
  [...(stores.get(owner) ?? [])]
    .filter(([key]) => key.startsWith("#q/"))
    .map(([, value]) => JSON.parse(value.body));
const snapshot = (owner: string) =>
  JSON.stringify(
    [...(stores.get(owner) ?? [])].filter(([k]) => !k.includes("/auth/me")),
  );

const told: string[] = [];
const stops: (() => void)[] = [];
const realFetch = globalThis.fetch;
const url = (to: string) =>
  (
    window as unknown as { happyDOM: { setURL(url: string): void } }
  ).happyDOM.setURL(to);
const listen = (name: string) => {
  const on = () => told.push(name);
  window.addEventListener(name, on);
  stops.push(() => window.removeEventListener(name, on));
};
const locksWere = Object.getOwnPropertyDescriptor(navigator, "locks");

beforeEach(async () => {
  await cache.clearOfflineData();
  localStorage.clear();
  stores.clear();
  sent.length = 0;
  told.length = 0;
  resetOrganizationDirectoryForTests();
  url("http://localhost:3000/acme/minhas");
  setPageOrganizationSlugForTests("acme");
  membership = [
    { id: "2", slug: "acme", suspended: false },
    { id: "3", slug: "beta", suspended: false },
  ];
  rememberOrganizations(membership);
  server = () => Response.json({});
  session = () =>
    Response.json({ user: { id: "7" }, organizations: membership });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const req: Sent = {
      method: init?.method ?? "GET",
      path: new URL(String(input)).pathname,
      org: headers.get("x-organization"),
      pin: headers.get("x-organization-id"),
      key: headers.get("idempotency-key"),
      body: init?.body ? JSON.parse(String(init.body)) : {},
    };
    sent.push(req);
    return req.path === "/api/auth/me" ? session() : server(req);
  }) as typeof fetch;
  cache.setAnswerStoreForTests(store);
  queue.resetOfflineQueueForTests();
  await cache.setOfflineUser("7");
  // NOTE: the same number in both organizations: another task.
  seed(ACME, "GET /api/v1/tasks/12 ", task({ title: "Contrato da Acme" }));
  seed(ACME, "GET /api/v1/views/mine ", {
    data: [task({ title: "Contrato da Acme" })],
    total: 1,
  });
  seed(BETA, "GET /api/v1/tasks/12 ", task());
  seed(BETA, "GET /api/v1/views/mine ", { data: [task()], total: 1 });
  stops.push(
    queue.onServerTask(() => told.push("task")),
    queue.onCommentReplayed(() => told.push("comment")),
  );
  for (const name of [
    "organization:lost",
    "organization:moved",
    "organization:suspended",
    "organization:suspension-unnamed",
  ])
    listen(name);
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  if (locksWere) Object.defineProperty(navigator, "locks", locksWere);
  else delete (navigator as { locks?: unknown }).locks;
  globalThis.fetch = realFetch;
  queue.resetOfflineQueueForTests();
  await cache.clearOfflineData();
  cache.setAnswerStoreForTests(null);
  setPageOrganizationSlugForTests(null);
  resetOrganizationDirectoryForTests();
  localStorage.clear();
  url("about:blank");
});

describe("the writes waiting in another organization", () => {
  test("go out with that organization's slug and id, under their key, after the page's own", async () => {
    wait(ACME, { id: "own", body: { title: "Da Acme", ifUpdatedAt: V0 } });
    wait(BETA, {});
    server = (req) =>
      Response.json(task({ title: req.body.title, updatedAt: V1 }));
    await queue.replayQueue();
    await queue.replayOtherOrganizations();
    expect(
      writes().map(({ org, pin, key, body }) => [org, pin, key, body.title]),
    ).toEqual([
      ["acme", "acme:2", "key-own", "Da Acme"],
      ["beta", "beta:3", "key-w1", "Contrato novo"],
    ]);
  });

  test("the answer goes into that organization's store, and nothing of it reaches the page", async () => {
    wait(BETA, {});
    const page = snapshot(ACME);
    server = () =>
      Response.json(task({ title: "Contrato novo", updatedAt: V1 }));
    await queue.replayOtherOrganizations();
    expect(waitingIn(BETA)).toEqual([]);
    expect(kept(BETA, "GET /api/v1/tasks/12 ")).toMatchObject({
      title: "Contrato novo",
      updatedAt: V1,
    });
    expect(kept(BETA, "GET /api/v1/views/mine ").data[0].title).toBe(
      "Contrato novo",
    );
    expect(snapshot(ACME)).toBe(page);
    expect(queue.queuedWritesNow()).toEqual([]);
    expect(told).toEqual([]);
  });

  // NOTE: a copy read before a write this tab saw confirmed is held back from a screen: a write of
  // another organization is not one of them.
  test("a copy of the page's organization does not count as behind that write", async () => {
    wait(BETA, {});
    server = () => Response.json(task({ updatedAt: V1 }));
    await queue.replayOtherOrganizations();
    const offline = cache.offlineCaching((async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch);
    const read = await offline("http://localhost:3000/api/v1/tasks/12");
    expect((await read.json()).title).toBe("Contrato da Acme");
    expect(read.headers.get(cache.OFFLINE_BEHIND_WRITE_HEADER)).toBeNull();
  });

  test("go in the order they were made, a task created there taking its real id into the ones behind it", async () => {
    const temp = "offline-abc";
    seed(BETA, "GET /api/v1/projects/tree ", { data: [{ id: "5" }] });
    wait(BETA, {
      id: "a",
      kind: "create",
      method: "POST",
      path: "/api/v1/tasks",
      taskId: temp,
      body: { title: "Nova" },
      local: task({ id: temp, title: "Nova" }),
      at: 1,
    });
    wait(BETA, {
      id: "b",
      path: `/api/v1/tasks/${temp}`,
      taskId: temp,
      body: { title: "Nova 2" },
      after: "a",
      at: 2,
    });
    wait(BETA, {
      id: "c",
      kind: "comment",
      method: "POST",
      path: `/api/v1/tasks/${temp}/comments`,
      taskId: temp,
      body: { content: "Oi" },
      local: { id: "offline-c", entityType: "TASK", entityId: temp },
      after: "b",
      at: 3,
    });
    wait(BETA, {
      id: "d",
      kind: "complete",
      method: "POST",
      path: `/api/v1/tasks/${temp}/complete`,
      taskId: temp,
      body: {},
      after: "c",
      at: 4,
    });
    const made = (over = {}) =>
      task({ id: "90", title: "Nova", updatedAt: V1, ...over });
    server = (req) => {
      if (req.path.endsWith("/comments"))
        return Response.json({ id: "44", parentId: null, content: "Oi" });
      if (req.path.endsWith("/complete"))
        return Response.json({
          task: made({ title: "Nova 2", isOpen: false }),
          rolled: false,
        });
      return Response.json(
        made(req.method === "PATCH" ? { title: "Nova 2" } : {}),
      );
    };
    await queue.replayOtherOrganizations();
    expect(writes().map((r) => [r.org, r.method, r.path])).toEqual([
      ["beta", "POST", "/api/v1/tasks"],
      ["beta", "PATCH", "/api/v1/tasks/90"],
      ["beta", "POST", "/api/v1/tasks/90/comments"],
      ["beta", "POST", "/api/v1/tasks/90/complete"],
    ]);
    // NOTE: the edit went on the version the create answered with.
    expect(writes()[1]?.body.ifUpdatedAt).toBe(V1);
    expect(waitingIn(BETA)).toEqual([]);
    expect(kept(BETA, `#qid/${temp}`)).toBe("90");
    expect(kept(BETA, "#qcid/offline-c")).toBe("44");
    expect(kept(BETA, "GET /api/v1/tasks/90 ")).toMatchObject({
      title: "Nova 2",
      isOpen: false,
    });
    expect(
      kept(BETA, "GET /api/v1/tasks/90/comments?limit=200&offset=0 ").data,
    ).toMatchObject([{ id: "44" }]);
    expect(kept(ACME, `#qid/${temp}`)).toBeUndefined();
    expect(queue.realIdOf(temp)).toBe(temp);
    expect(told).toEqual([]);
  });

  test("writes on different tasks go oldest first", async () => {
    for (const [id, at] of [
      ["b", 2],
      ["c", 3],
      ["a", 1],
    ] as const)
      wait(BETA, { id, at, path: `/api/v1/tasks/2${at}`, taskId: `2${at}` });
    server = (req) =>
      Response.json(task({ id: req.path.split("/").at(-1), updatedAt: V1 }));
    await queue.replayOtherOrganizations();
    expect(writes().map((r) => r.key)).toEqual(["key-a", "key-b", "key-c"]);
  });

  test("a comment goes into that organization's kept thread, never the page's", async () => {
    const thread = { data: [], total: 0, limit: 200, offset: 0 };
    const at = "GET /api/v1/tasks/12/comments?limit=200&offset=0 ";
    seed(ACME, at, thread);
    seed(BETA, at, thread);
    wait(BETA, {
      kind: "comment",
      method: "POST",
      path: "/api/v1/tasks/12/comments",
      body: { content: "Oi" },
      local: { id: "offline-c", entityType: "TASK", entityId: "12" },
    });
    server = () => Response.json({ id: "44", parentId: null, content: "Oi" });
    await queue.replayOtherOrganizations();
    expect(kept(BETA, at).data.map((c: { id: string }) => c.id)).toEqual([
      "44",
    ]);
    expect(kept(BETA, "GET /api/v1/tasks/12 ").commentsCount).toBe(1);
    expect(kept(ACME, at)).toEqual(thread);
    expect(kept(ACME, "GET /api/v1/tasks/12 ").commentsCount).toBe(0);
  });

  test("an organization renamed meanwhile is reached at the slug it has now", async () => {
    wait(BETA, {});
    membership = [
      { id: "2", slug: "acme", suspended: false },
      { id: "3", slug: "beta-nova", suspended: false },
      // NOTE: and its old slug is another organization's.
      { id: "4", slug: "beta", suspended: false },
    ];
    server = () => Response.json(task({ updatedAt: V1 }));
    await queue.replayOtherOrganizations();
    expect(writes().map((r) => [r.org, r.pin])).toEqual([
      ["beta-nova", "beta-nova:3"],
    ]);
  });

  test("organization 1's, from a page of another one, go to it and into its store", async () => {
    membership = [...membership, { id: "1", slug: "casa", suspended: false }];
    rememberOrganizations(membership);
    seed("7", "GET /api/v1/tasks/12 ", task());
    wait("7", {});
    server = () => Response.json(task({ title: "Na casa", updatedAt: V1 }));
    await queue.replayOtherOrganizations();
    expect(writes().map((r) => r.pin)).toEqual(["casa:1"]);
    expect(kept("7", "GET /api/v1/tasks/12 ").title).toBe("Na casa");
    expect(stores.has("7~o1")).toBe(false);
    expect(waitingIn("7")).toEqual([]);
  });
});

describe("an organization the writes cannot go to", () => {
  test("one the person left gets nothing, and what waits there stays as it is", async () => {
    const write = wait(BETA, {});
    membership = membership.filter((o) => o.id !== "3");
    await queue.replayOtherOrganizations();
    expect(sent.map((r) => r.path)).toEqual(["/api/auth/me"]);
    expect(waitingIn(BETA)).toEqual([write]);
  });

  test("a suspended one gets nothing", async () => {
    wait(BETA, {});
    membership = [{ id: "3", slug: "beta", suspended: true }];
    await queue.replayOtherOrganizations();
    expect(writes()).toEqual([]);
    expect(waitingIn(BETA)).toHaveLength(1);
  });

  test.each([
    [404, "organization_not_found"],
    [409, "organization_moved"],
    [403, "organization_suspended"],
  ])(
    "a %i %s to the write itself leaves it waiting, not refused, and says nothing of the page's organization",
    async (status, code) => {
      wait(BETA, {});
      wait(BETA, { id: "w2", at: 2000 });
      server = () =>
        Response.json(
          { error: "no" },
          {
            status,
            headers: { "x-organization-error": code },
          },
        );
      await queue.replayOtherOrganizations();
      expect(writes()).toHaveLength(1);
      expect(waitingIn(BETA).map((w) => w.state)).toEqual([
        "pending",
        "pending",
      ]);
      expect(told).toEqual([]);
    },
  );

  test("a session that ended drops what is on the device, as on any request", async () => {
    listen("auth:unauthorized");
    wait(BETA, {});
    wait(BETA, { id: "w2", at: 2000 });
    server = () => Response.json({ error: "no" }, { status: 401 });
    await queue.replayOtherOrganizations();
    expect(writes()).toHaveLength(1);
    expect(cache.offlineUser()).toBeNull();
    expect([...stores.keys()]).toEqual([]);
    expect(told).toEqual(["auth:unauthorized"]);
  });

  test("a late 401 leaves the copy of whoever signed in meanwhile", async () => {
    wait(BETA, {});
    server = async () => {
      await cache.setOfflineUser("8");
      seed("8~o2", "GET /api/v1/tasks/12 ", task());
      return Response.json({ error: "no" }, { status: 401 });
    };
    await queue.replayOtherOrganizations();
    expect(cache.offlineUser()).toBe("8");
    expect(stores.has("8~o2")).toBe(true);
  });

  test("with no answer about who the person is with, nothing is sent", async () => {
    wait(BETA, {});
    session = () =>
      Response.json({ user: { id: "8" }, organizations: membership });
    await queue.replayOtherOrganizations();
    // NOTE: the kept copy of the session is not one: it may be from before the person left.
    await cache.setOfflineUser("7");
    wait(BETA, {});
    seed(ACME, "GET /api/auth/me ", {
      user: { id: "7" },
      organizations: membership,
    });
    session = () => {
      throw new TypeError("Failed to fetch");
    };
    await queue.replayOtherOrganizations();
    expect(writes()).toEqual([]);
  });

  test("nothing waiting there asks the server nothing, and makes no store", async () => {
    stores.delete(BETA);
    rememberOrganizations([{ id: "9", slug: "gama" }]);
    await queue.replayOtherOrganizations();
    expect(sent).toEqual([]);
    expect([...stores.keys()].sort()).toEqual([ACME]);
  });
});

describe("a write of another organization that does not land", () => {
  test("a refusal stays in its own store, with its reason, and the page is told nothing", async () => {
    wait(BETA, {});
    const page = snapshot(ACME);
    const current = task({ title: "De outra pessoa", updatedAt: V1 });
    server = () => Response.json({ error: "stale", current }, { status: 409 });
    await queue.replayOtherOrganizations();
    expect(waitingIn(BETA)).toMatchObject([
      { state: "failed", failure: { status: 409, current: { updatedAt: V1 } } },
    ]);
    expect(snapshot(ACME)).toBe(page);
    expect(queue.queuedWritesNow()).toEqual([]);
    expect(told).toEqual([]);
  });

  test("a refused create takes the edits behind it from its own organization's lists", async () => {
    seed(ACME, "GET /api/v1/labels ", [{ id: "8", title: "Da Acme" }]);
    seed(BETA, "GET /api/v1/labels ", [{ id: "8", title: "Da Beta" }]);
    wait(BETA, {
      id: "a",
      kind: "create",
      method: "POST",
      path: "/api/v1/tasks",
      taskId: "offline-abc",
      body: { title: "Nova" },
      local: task({ id: "offline-abc", title: "Nova" }),
      at: 1,
    });
    wait(BETA, {
      id: "b",
      path: "/api/v1/tasks/offline-abc",
      taskId: "offline-abc",
      body: { addLabelIds: ["8"] },
      after: "a",
      at: 2,
    });
    server = () =>
      Response.json(
        { error: "no" },
        { status: 422, headers: { "idempotency-key-unused": "true" } },
      );
    await queue.replayOtherOrganizations();
    expect(waitingIn(BETA)).toMatchObject([
      {
        id: "a",
        state: "failed",
        body: { labelIds: ["8"] },
        local: { labels: [{ title: "Da Beta" }] },
      },
    ]);
  });

  test("a 5xx keeps it and tries again later; the page's own write failing does not hold it", async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => {
      if ((ms ?? 0) < 15_000) return real(run, ms);
      delays.push(ms ?? 0);
      return 0 as never;
    }) as never);
    try {
      wait(BETA, {});
      server = () => new Response("", { status: 503 });
      await queue.replayOtherOrganizations();
      expect(waitingIn(BETA).map((w) => w.state)).toEqual(["pending"]);
      expect(delays).toContain(15_000);
    } finally {
      timers.mockRestore();
    }
    queue.resetOfflineQueueForTests();
    wait(ACME, { id: "own" });
    server = (req) =>
      req.org === "acme"
        ? new Response("", { status: 503 })
        : Response.json(task({ updatedAt: V1 }));
    await queue.replayQueue();
    for (let i = 0; i < 100 && waitingIn(BETA).length > 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(waitingIn(ACME)).toHaveLength(1);
    expect(waitingIn(BETA)).toEqual([]);
  });

  test("a queue that could not be read is tried again later, one that is not there is not", async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number,
    ) => {
      if ((ms ?? 0) < 15_000) return real(run, ms);
      delays.push(ms ?? 0);
      return 0 as never;
    }) as never);
    const there = spyOn(store, "exists");
    try {
      stores.delete(BETA);
      await queue.replayOtherOrganizations();
      expect(delays).toEqual([]);
      wait(BETA, {});
      there.mockImplementation(async () => {
        throw new Error("offline store did not open in time");
      });
      await queue.replayOtherOrganizations();
      expect(delays).toEqual([15_000]);
      expect(sent).toEqual([]);
    } finally {
      there.mockRestore();
      timers.mockRestore();
    }
  });

  test("a write of the page that gets no answer is not sent over and over by the pass after it", async () => {
    wait(ACME, { id: "own" });
    wait(BETA, {});
    server = () => {
      throw new TypeError("Failed to fetch");
    };
    await queue.replayQueue();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent.map((r) => [r.path, r.key])).toEqual([
      ["/api/v1/tasks/12", "key-own"],
    ]);
  });

  test("a question about the organizations that nobody answers ends the pass", async () => {
    wait(BETA, {});
    queue.setSendWaitForTests(20);
    const stubbed = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).endsWith("/api/auth/me")) return stubbed(input, init);
      return new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        ),
      );
    }) as typeof fetch;
    try {
      const ended = await Promise.race([
        queue.replayOtherOrganizations().then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
      ]);
      expect(ended).toBe(true);
      expect(waitingIn(BETA)).toHaveLength(1);
    } finally {
      queue.setSendWaitForTests(null);
    }
  });

  test("a store dropped while the write is out is not made again, nor written to when made empty", async () => {
    for (const again of [false, true]) {
      wait(BETA, {});
      server = () => {
        stores.delete(BETA);
        if (again) stores.set(BETA, new Map());
        return Response.json(task({ updatedAt: V1 }));
      };
      await queue.replayOtherOrganizations();
      expect([...(stores.get(BETA)?.keys() ?? [])]).toEqual([]);
      expect(stores.has(BETA)).toBe(again);
      queue.resetOfflineQueueForTests();
    }
    expect(writes()).toHaveLength(2);
  });

  test("a sign-out while it is out stops the pass and writes nothing back", async () => {
    wait(BETA, {});
    wait(BETA, { id: "w2", at: 2000 });
    server = async () => {
      await cache.clearOfflineData();
      return Response.json(task({ updatedAt: V1 }));
    };
    await queue.replayOtherOrganizations();
    expect(writes()).toHaveLength(1);
    expect(stores.has(BETA)).toBe(false);
  });
});

describe("two tabs", () => {
  test("one waits for the other's pass and then sends only what it left", async () => {
    // NOTE: the Web Locks this browser's tabs share: one holder at a time per name.
    const tails = new Map<string, Promise<unknown>>();
    const names: string[] = [];
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (name: string, ...rest: unknown[]) => {
          const run = rest.at(-1) as () => Promise<unknown>;
          names.push(name);
          const next = (tails.get(name) ?? Promise.resolve()).then(run);
          tails.set(
            name,
            next.catch(() => undefined),
          );
          return next;
        },
      },
    });
    wait(BETA, { id: "a", at: 1 });
    wait(BETA, { id: "b", at: 2 });
    let release = () => {};
    const other = navigator.locks.request(
      "projects-offline-queue-7",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    server = () => Response.json(task({ updatedAt: V1 }));
    const pass = queue.replayOtherOrganizations();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(names).toEqual([
      "projects-offline-queue-7",
      "projects-offline-queue-7",
    ]);
    expect(writes()).toEqual([]);
    stores.get(BETA)?.delete("#q/000000000000001/a");
    release();
    await other;
    await pass;
    expect(writes().map((r) => r.key)).toEqual(["key-b"]);
  });

  test("asked twice at once, a tab sends each write once", async () => {
    wait(BETA, {});
    server = () => Response.json(task({ updatedAt: V1 }));
    await Promise.all([
      queue.replayOtherOrganizations(),
      queue.replayOtherOrganizations(),
      queue.replayQueue(),
    ]);
    await queue.replayOtherOrganizations();
    expect(writes()).toHaveLength(1);
  });

  test("a comment another tab sent settles only on a page of its organization", async () => {
    const { subscribePosted } = await import("@/client/lib/postedComments");
    const settled: string[] = [];
    stops.push(subscribePosted(() => settled.push("posted")));
    const tab = new BroadcastChannel("projects-offline-queue");
    const news = { kind: "posted", owner: "7", from: "offline-c" };
    const say = async (organization: string) => {
      tab.postMessage({
        ...news,
        comment: { id: "44" },
        organization,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    try {
      await say("3");
      expect(settled).toEqual([]);
      await say("2");
      expect(settled).toEqual(["posted"]);
    } finally {
      tab.close();
    }
  });

  // NOTE: fazer-ai/projects#1126. The number 12 is another task here.
  test("whom a write names without access is told only on a page of its organization", async () => {
    const { forgetWithoutAccess, withoutAccessAt } = await import(
      "@/client/lib/noAccess"
    );
    for (const id of ["12", "13", "14"]) forgetWithoutAccess(`assignees:${id}`);
    const withoutAccess = [
      { id: "8", handle: "bruno", name: "Bruno", as: ["assigned"] },
    ];
    const news = (id: string, organization: string) => ({
      kind: "named",
      owner: "7",
      on: "task",
      answer: { id, withoutAccess },
      organization,
    });
    const tab = new BroadcastChannel("projects-offline-queue");
    const heard: unknown[] = [];
    tab.onmessage = (event: MessageEvent) => heard.push(event.data);
    try {
      wait(BETA, {});
      server = () => Response.json(task({ updatedAt: V1, withoutAccess }));
      await queue.replayOtherOrganizations();
      tab.postMessage(news("13", "3"));
      tab.postMessage(news("14", "2"));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(heard).toContainEqual(news("12", "3"));
      const told = (id: string) =>
        withoutAccessAt(`assignees:${id}`).map((person) => person.id);
      expect([told("12"), told("13"), told("14")]).toEqual([[], [], ["8"]]);
    } finally {
      tab.close();
    }
  });
});

test("the connection coming back sends them, with nothing waiting on the page", async () => {
  const { reportNetworkFailure, reportResponse } = await import(
    "@/client/lib/connectivity"
  );
  wait(BETA, {});
  server = () => Response.json(task({ updatedAt: V1 }));
  reportNetworkFailure();
  reportResponse();
  for (let i = 0; i < 100 && waitingIn(BETA).length > 0; i += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(writes().map((r) => r.org)).toEqual(["beta"]);
});

test("another tab's news sends what waits elsewhere", async () => {
  wait(BETA, {});
  server = () => Response.json(task({ updatedAt: V1 }));
  const tab = new BroadcastChannel("projects-offline-queue");
  try {
    tab.postMessage("changed");
    for (let i = 0; i < 100 && waitingIn(BETA).length > 0; i += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));
  } finally {
    tab.close();
  }
  expect(writes().map((r) => r.org)).toEqual(["beta"]);
});
