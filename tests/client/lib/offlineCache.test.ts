/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type AnswerStore,
  type CachedAnswer,
  clearOfflineData,
  clearOtherOrganizationOfflineData,
  fenceOfflineWrites,
  indexedDbStore,
  isCacheable,
  noteOrganizationActive,
  OFFLINE_CACHED_HEADER,
  OFFLINE_MAX_AGE_MS,
  OFFLINE_READ_STAMP_HEADER,
  ORGANIZATION_SUSPENDED_SIGNAL,
  offlineCaching,
  setAnswerStoreForTests,
} from "@/client/lib/offlineCache";

// NOTE: fazer-ai/projects#433. The answers of the offline screens are kept per person and served
// back, marked, when nothing answers; nothing else is, and logout, a 401 or someone else signing in
// drops them.

function memoryStore() {
  const users = new Map<string, Map<string, CachedAnswer>>();
  const store: AnswerStore = {
    async get(user, key) {
      return users.get(user)?.get(key);
    },
    async put(user, key, value) {
      const answers = users.get(user) ?? new Map();
      answers.set(key, value);
      users.set(user, answers);
    },
    async drop(user) {
      users.delete(user);
    },
  };
  return { store, users };
}

const ORIGIN = "http://localhost";
const OFFLINE_USER_KEY = "@app:offline-user";
const me = (id: string | null) =>
  new Response(JSON.stringify({ user: id ? { id } : null }), {
    headers: { "content-type": "application/json" },
  });
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

let mem: ReturnType<typeof memoryStore>;
// NOTE: most reads here stand for a screen the issue names; the gate itself has its own test.
let releaseScreen: (() => void) | undefined;
let answer: (url: string, init?: RequestInit) => Response | Promise<Response>;
const offline = () => {
  answer = () => {
    throw new TypeError("Failed to fetch");
  };
};
const fetcher = offlineCaching((async (
  input: RequestInfo | URL,
  init?: RequestInit,
) => answer(String(input), init)) as typeof fetch);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(async () => {
  const { serveScreenFromCopy } = (await import(
    "@/client/lib/offlineCache"
  )) as { serveScreenFromCopy?: () => () => void };
  releaseScreen = serveScreenFromCopy?.();
  mem = memoryStore();
  setAnswerStoreForTests(mem.store);
  localStorage.clear();
});
afterEach(async () => {
  releaseScreen?.();
  await clearOfflineData();
  setAnswerStoreForTests(null);
});

async function signIn(id: string) {
  answer = () => me(id);
  await fetcher(`${ORIGIN}/api/auth/me`);
  await settle();
}

describe("offlineCaching", () => {
  test("the offline screens' reads are kept, and a search is a read; writes and other screens are not", () => {
    expect(isCacheable("GET", "/api/v1/views/today")).toBe(true);
    expect(isCacheable("GET", "/api/v1/views/mine/today")).toBe(true);
    expect(isCacheable("GET", "/api/v1/saved-views")).toBe(true);
    expect(isCacheable("GET", "/api/v1/tasks/12")).toBe(true);
    expect(isCacheable("GET", "/api/v1/tasks/12/comments")).toBe(true);
    expect(isCacheable("GET", "/api/v1/projects/tree")).toBe(true);
    expect(isCacheable("GET", "/api/v1/people")).toBe(true);
    expect(isCacheable("GET", "/api/v1/projects/10/people")).toBe(true);
    expect(isCacheable("POST", "/api/v1/tasks/search")).toBe(true);
    expect(isCacheable("PATCH", "/api/v1/tasks/12")).toBe(false);
    expect(isCacheable("GET", "/api/admin/users")).toBe(false);
    expect(isCacheable("GET", "/api/v1/agents")).toBe(false);
  });

  // NOTE: Codex r67 on #437. Answers past the copy's age leave the store, at most once an hour.
  test("keeping an answer prunes the expired ones, at most once an hour", async () => {
    const { resetPruneForTests, OFFLINE_MAX_AGE_MS } = (await import(
      "@/client/lib/offlineCache"
    )) as {
      resetPruneForTests?: () => void;
      OFFLINE_MAX_AGE_MS: number;
    };
    resetPruneForTests?.();
    const pruned: number[] = [];
    (
      mem.store as { prune?: (u: string, before: number) => Promise<void> }
    ).prune = async (_user, before) => {
      pruned.push(before);
    };
    answer = () => me("1");
    await fetcher(`${ORIGIN}/api/auth/me`);
    answer = () => json({ overdue: [], today: [] });
    const at = Date.now();
    await fetcher(`${ORIGIN}/api/v1/views/today?tz=UTC`);
    await fetcher(`${ORIGIN}/api/v1/views/today?tz=America%2FSao_Paulo`);
    await settle();
    await settle();
    expect(pruned).toHaveLength(1);
    expect(Math.abs((pruned[0] ?? 0) - (at - OFFLINE_MAX_AGE_MS))).toBeLessThan(
      5000,
    );
  });

  // NOTE: Codex r70 on #437. A delete's mark kept behind another tab's transaction does not keep
  // the delete's answer from its caller.
  test("a delete answers before its mark is kept", async () => {
    answer = () => me("1");
    await fetcher(`${ORIGIN}/api/auth/me`);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const put = mem.store.put;
    mem.store.put = async (user, key, value) => {
      await held;
      return put(user, key, value);
    };
    answer = () => new Response(null, { status: 204 });
    const outcome = await Promise.race([
      fetcher(`${ORIGIN}/api/v1/tasks/13`, { method: "DELETE" }).then(
        (response) => response.status,
      ),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 300)),
    ]);
    release();
    mem.store.put = put;
    expect(outcome).toBe(204);
  });

  // NOTE: fazer-ai/projects#489.
  test("a root's replies read online answer from the copy offline, each page by its own query", async () => {
    await signIn("7");
    answer = () =>
      json({
        data: [{ id: "41" }, { id: "42" }],
        total: 2,
        limit: 200,
        offset: 0,
      });
    await fetcher(`${ORIGIN}/api/v1/comments/40/replies?limit=200&offset=0`);
    await settle();
    offline();
    const cached = await fetcher(
      `${ORIGIN}/api/v1/comments/40/replies?limit=200&offset=0`,
    );
    expect((await cached.json()).data.map((c: { id: string }) => c.id)).toEqual(
      ["41", "42"],
    );
    expect(cached.headers.get(OFFLINE_CACHED_HEADER)).toBeString();
    // NOTE: a root whose replies were never read online still has no answer.
    await expect(
      fetcher(`${ORIGIN}/api/v1/comments/50/replies?limit=200&offset=0`),
    ).rejects.toThrow();
  });

  // NOTE: fazer-ai/projects#1251. The start of a bug report and its link to the Admin are for whoever
  // can read the reports at the live read: the copy never keeps them, so an operator demoted since (or
  // the reports turned off) does not see them offline. Every other notice is kept as it came.
  test("the Inbox copy keeps a bug report's notice without the start of the report or its link", async () => {
    await signIn("7");
    answer = () =>
      json({
        data: [
          {
            id: "1",
            kind: "bug_report",
            path: "/admin/bug-reports?report=12",
            bugReport: { id: "12", excerpt: "The save button does nothing" },
          },
          { id: "2", kind: "mention", path: "/t/5", excerpt: "olha isso" },
          // NOTE: fazer-ai/projects#1671. Nor where a burst of attempts came from.
          { id: "3", kind: "auth_burst", authBurst: { ip: "203.0.113.7" } },
        ],
        total: 3,
      });
    const live = await fetcher(`${ORIGIN}/api/v1/notifications?limit=50`);
    expect(JSON.stringify(await live.json())).toContain("save button");
    await settle();
    expect(
      JSON.stringify([...(mem.users.get("7")?.values() ?? [])]),
    ).not.toContain("save button");
    offline();
    const cached = await fetcher(`${ORIGIN}/api/v1/notifications?limit=50`);
    expect((await cached.json()).data).toEqual([
      {
        id: "1",
        kind: "bug_report",
        path: null,
        bugReport: { id: "12", excerpt: null },
      },
      { id: "2", kind: "mention", path: "/t/5", excerpt: "olha isso" },
      { id: "3", kind: "auth_burst", authBurst: null },
    ]);
  });

  // NOTE: a copy an older bundle wrote whole (a tab left open across the update) is served without
  // them too: the redaction runs on the way out, not only on the way in.
  test("an Inbox copy written whole by an older bundle is served without the start of the report", async () => {
    await signIn("7");
    answer = () => json({ data: [], total: 0 });
    await fetcher(`${ORIGIN}/api/v1/notifications?limit=50`);
    await settle();
    const [key, kept] = [...(mem.users.get("7")?.entries() ?? [])].find(([k]) =>
      k.includes("/api/v1/notifications"),
    ) as [string, CachedAnswer];
    mem.users.get("7")?.set(key, {
      ...kept,
      body: JSON.stringify({
        data: [
          {
            id: "1",
            kind: "bug_report",
            path: "/admin/bug-reports?report=12",
            bugReport: { id: "12", excerpt: "The save button does nothing" },
          },
        ],
        total: 1,
      }),
    });
    offline();
    const cached = await fetcher(`${ORIGIN}/api/v1/notifications?limit=50`);
    const text = await cached.text();
    expect(text).not.toContain("save button");
    expect(JSON.parse(text).data).toEqual([
      {
        id: "1",
        kind: "bug_report",
        path: null,
        bugReport: { id: "12", excerpt: null },
      },
    ]);
  });

  test("a read that reaches nobody gets the last answer, marked with when it was saved", async () => {
    await signIn("7");
    answer = () => json({ data: [{ id: "1" }] });
    await fetcher(`${ORIGIN}/api/v1/views/today?tz=UTC`);
    await settle();
    offline();
    const cached = await fetcher(`${ORIGIN}/api/v1/views/today?tz=UTC`);
    expect(await cached.json()).toEqual({ data: [{ id: "1" }] });
    expect(cached.headers.get(OFFLINE_CACHED_HEADER)).toBeString();
    await expect(
      fetcher(`${ORIGIN}/api/v1/views/upcoming?tz=UTC`),
    ).rejects.toThrow();
  });

  test("a screen outside the list is never kept, even after it answered", async () => {
    await signIn("7");
    answer = () => json({ data: [{ id: "1" }] });
    await fetcher(`${ORIGIN}/api/admin/users`);
    await settle();
    // NOTE: not even written: what is outside the list never reaches the device's storage.
    expect(
      [...(mem.users.get("7")?.keys() ?? [])].filter((k) =>
        k.includes("admin"),
      ),
    ).toEqual([]);
    offline();
    await expect(fetcher(`${ORIGIN}/api/admin/users`)).rejects.toThrow();
  });

  test("the boot answering that nobody is signed in drops the store", async () => {
    await signIn("7");
    answer = () => json({ data: [] });
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    expect(mem.users.has("7")).toBe(true);
    answer = () => me(null);
    await fetcher(`${ORIGIN}/api/auth/me`);
    await settle();
    expect(mem.users.has("7")).toBe(false);
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/projects/tree`)).rejects.toThrow();
  });

  test("a search is kept per body", async () => {
    await signIn("7");
    answer = (_url, init) => json({ echo: init?.body });
    const search = (body: string) =>
      fetcher(`${ORIGIN}/api/v1/tasks/search`, { method: "POST", body });
    await search('{"projectId":"1"}');
    await search('{"projectId":"2"}');
    await settle();
    offline();
    expect(await (await search('{"projectId":"1"}')).json()).toEqual({
      echo: '{"projectId":"1"}',
    });
    expect(await (await search('{"projectId":"2"}')).json()).toEqual({
      echo: '{"projectId":"2"}',
    });
  });

  test("a copy older than seven days is not shown", async () => {
    await signIn("7");
    answer = () => json({ data: ["fresh"] });
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    const [key] = [...(mem.users.get("7")?.keys() ?? [])].filter((k) =>
      k.includes("/projects/tree"),
    );
    expect(key).toBeString();
    await mem.store.put("7", key as string, {
      status: 200,
      contentType: "application/json",
      body: "{}",
      savedAt: Date.now() - OFFLINE_MAX_AGE_MS - 1,
    });
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/projects/tree`)).rejects.toThrow();
  });

  test("logout, a 401 and someone else signing in drop the store", async () => {
    await signIn("7");
    answer = () => json({ data: [] });
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    expect(mem.users.has("7")).toBe(true);
    await signIn("8");
    expect(mem.users.has("7")).toBe(false);
    answer = () => json({ data: [] });
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    expect(mem.users.has("8")).toBe(true);
    answer = () => json({ error: "no" }, 401);
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    expect(mem.users.has("8")).toBe(false);
    await signIn("9");
    answer = () => json({ data: [] });
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    await clearOfflineData();
    expect(mem.users.size).toBe(0);
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/projects/tree`)).rejects.toThrow();
  });

  test("the boot's own answer is served offline, so the app opens with no connection", async () => {
    await signIn("7");
    await settle();
    offline();
    const boot = await fetcher(`${ORIGIN}/api/auth/me`);
    expect(await boot.json()).toEqual({ user: { id: "7" } });
  });

  // NOTE: Codex r1 on #437. A read sent for one person that answers after someone else signed in is
  // not written into the new person's store.
  test("an answer that lands after the person changed is not kept", async () => {
    await signIn("7");
    let finish: (r: Response) => void = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      });
    const late = fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    await signIn("8");
    finish(json({ id: "12", title: "of 7" }));
    await late;
    await settle();
    expect(
      [...(mem.users.get("8")?.keys() ?? [])].filter((k) =>
        k.includes("/tasks/12"),
      ),
    ).toEqual([]);
  });

  // NOTE: fazer-ai/projects#887 (Codex r13 on #895). A read in flight when another tab announces the
  // page's organization suspended is not written back into the store it dropped.
  test("an answer that lands after the writes were fenced is not kept", async () => {
    await signIn("7");
    let finish: (r: Response) => void = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      });
    const late = fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    fenceOfflineWrites();
    finish(json({ id: "12", title: "before the suspension" }));
    await late;
    await settle();
    expect(
      [...(mem.users.get("7")?.keys() ?? [])].filter((k) =>
        k.includes("/tasks/12"),
      ),
    ).toEqual([]);
  });

  // NOTE: Codex r2 on #437. The owner is checked again once the body is in, and it is the owner the
  // request was sent for: another tab switching person changes localStorage, not this tab's counter.
  test("a body still being read when the person changes is not kept", async () => {
    await signIn("7");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    answer = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            await gate;
            controller.enqueue(new TextEncoder().encode('{"id":"12"}'));
            controller.close();
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    const late = fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    await signIn("8");
    release();
    await late;
    await settle();
    expect(
      [...(mem.users.get("8")?.keys() ?? [])].filter((k) =>
        k.includes("/tasks/12"),
      ),
    ).toEqual([]);
  });

  test("an answer that lands after another tab switched person is not kept", async () => {
    await signIn("7");
    let finish: (r: Response) => void = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      });
    const late = fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    localStorage.setItem(OFFLINE_USER_KEY, "8");
    finish(json({ id: "12" }));
    await late;
    await settle();
    expect(mem.users.get("8")?.size ?? 0).toBe(0);
    expect(
      [...(mem.users.get("7")?.keys() ?? [])].filter((k) =>
        k.includes("/tasks/12"),
      ),
    ).toEqual([]);
  });

  // NOTE: Codex r3 on #437. A read that fails is answered from the copy of whom it was sent for, and
  // only while that is still who is signed in.
  test("a read that fails after another tab switched person gets no copy", async () => {
    await signIn("7");
    await mem.store.put("8", `GET /api/v1/tasks/12 `, {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "12", title: "of 8" }),
      savedAt: Date.now(),
    });
    let fail: () => void = () => {};
    answer = () =>
      new Promise<Response>((_, reject) => {
        fail = () => reject(new TypeError("Failed to fetch"));
      });
    const late = fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    localStorage.setItem(OFFLINE_USER_KEY, "8");
    fail();
    await expect(late).rejects.toThrow();
  });

  test("a copy looked up while the person changes is not served", async () => {
    await signIn("7");
    answer = () => json({ id: "12", title: "of 7" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    const get = mem.store.get;
    let release: () => void = () => {};
    mem.store.get = async (user, key) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return get(user, key);
    };
    offline();
    const late = fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    localStorage.setItem(OFFLINE_USER_KEY, "8");
    release();
    await expect(late).rejects.toThrow();
  });

  test("a logout while the previous person's store is dropped stays a logout", async () => {
    await signIn("7");
    const drop = mem.store.drop;
    let release: () => void = () => {};
    mem.store.drop = async (user) => {
      if (user === "7")
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return drop(user);
    };
    answer = () => me("8");
    const boot = fetcher(`${ORIGIN}/api/auth/me`);
    await settle();
    mem.store.drop = drop;
    await clearOfflineData();
    release();
    await boot;
    await settle();
    expect(localStorage.getItem(OFFLINE_USER_KEY)).toBeNull();
    expect(mem.users.get("8")?.size ?? 0).toBe(0);
  });

  // NOTE: Codex r4 on #437. Two reads of one task overlap and the older answers last: the copy keeps
  // the newer answer.
  test("an older answer that arrives last does not replace a newer one", async () => {
    await signIn("7");
    let finishOld: (r: Response) => void = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        finishOld = resolve;
      });
    const older = fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    answer = () => json({ id: "12", title: "new" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    finishOld(json({ id: "12", title: "old" }));
    await older;
    await settle();
    offline();
    const shown = await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    expect((await shown.json()).title).toBe("new");
  });

  // NOTE: Codex r5 on #437.
  test("a read the server now refuses loses its copy", async () => {
    await signIn("7");
    answer = () => json({ id: "12", title: "x" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    answer = () => json({ error: "Task not found" }, 404);
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/tasks/12`)).rejects.toThrow();
  });

  test("a boot answer that cannot be read keeps the copy and its owner", async () => {
    await signIn("7");
    answer = () => json({ data: [] });
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    answer = () =>
      new Response("<html>portal</html>", {
        headers: { "content-type": "text/html" },
      });
    await fetcher(`${ORIGIN}/api/auth/me`);
    await settle();
    expect(localStorage.getItem(OFFLINE_USER_KEY)).toBe("7");
    offline();
    const tree = await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    expect(await tree.json()).toEqual({ data: [] });
  });

  // NOTE: Codex r6 on #437.
  test("a 2xx that cannot be read keeps the copy there was", async () => {
    await signIn("7");
    answer = () => json({ id: "12", title: "x" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    answer = () => new Response("<html>portal</html>", { status: 200 });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    offline();
    expect(
      (await (await fetcher(`${ORIGIN}/api/v1/tasks/12`)).json()).title,
    ).toBe("x");
  });

  test("an older refusal that arrives last does not remove a newer copy", async () => {
    await signIn("7");
    let refuse: (r: Response) => void = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        refuse = resolve;
      });
    const older = fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    answer = () => json({ id: "12", title: "new" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    refuse(json({ error: "Task not found" }, 404));
    await older;
    await settle();
    offline();
    expect(
      (await (await fetcher(`${ORIGIN}/api/v1/tasks/12`)).json()).title,
    ).toBe("new");
  });

  // NOTE: Codex r7 on #437.
  test("a read answered from the copy says so on its own answer", async () => {
    await signIn("7");
    answer = () => json({ id: "12" });
    const live = await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    expect(live.headers.has(OFFLINE_CACHED_HEADER)).toBe(false);
    offline();
    const copy = await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    expect(copy.headers.has(OFFLINE_CACHED_HEADER)).toBe(true);
  });

  // NOTE: Codex r18 on #437.
  test("a read answered from the copy carries the clock of the read it keeps", async () => {
    const { clockNow, tick } = await import("@/client/lib/taskParts");
    await signIn("7");
    answer = () => json({ id: "12" });
    tick();
    const sentOn = clockNow();
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    tick();
    offline();
    const copy = await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    expect(copy.headers.get(OFFLINE_READ_STAMP_HEADER)).toBe(String(sentOn));
  });

  test("the read stamps kept are one per key, and go with the person", async () => {
    const { keptReadStampsForTests } = await import(
      "@/client/lib/offlineCache"
    );
    await signIn("7");
    answer = () => json({ id: "12" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    const once = keptReadStampsForTests();
    for (let i = 0; i < 3; i++) {
      await fetcher(`${ORIGIN}/api/v1/tasks/12`);
      await settle();
    }
    expect(keptReadStampsForTests()).toBe(once);
    await clearOfflineData();
    expect(keptReadStampsForTests()).toBe(0);
  });

  // NOTE: Codex r25 on #437. Two tabs share the store: a read sent before one another tab already
  // kept does not replace it.
  test("an answer to a read sent before the one another tab kept does not replace it", async () => {
    await signIn("7");
    answer = () => json({ id: "12", title: "older" });
    const key = "GET /api/v1/tasks/12 ";
    await mem.store.put("7", key, {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ id: "12", title: "newer" }),
      savedAt: Date.now(),
      sentAt: Date.now() + 60_000,
    });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    offline();
    const copy = await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    expect((await copy.json()).title).toBe("newer");
  });

  // NOTE: Codex r26 on #437.
  test("a logout while an answer is on its way to the store leaves no copy behind", async () => {
    await signIn("7");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setAnswerStoreForTests({
      ...mem.store,
      async get(user, key) {
        await gate;
        return mem.store.get(user, key);
      },
    });
    answer = () => json({ id: "12" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    const clearing = clearOfflineData();
    release();
    await clearing;
    await settle();
    expect(mem.users.has("7")).toBe(false);
  });

  // NOTE: Codex r27 on #437. A refusal another tab kept, newer than this read, stays in place of
  // the copy.
  test("an answer to a read sent before a refusal another tab kept does not bring the copy back", async () => {
    await signIn("7");
    answer = () => json({ id: "12", title: "older" });
    const key = "GET /api/v1/tasks/12 ";
    await mem.store.put("7", key, {
      status: 404,
      contentType: null,
      body: "",
      savedAt: Date.now(),
      sentAt: Date.now() + 60_000,
      gone: true,
    });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/tasks/12`)).rejects.toThrow();
  });

  test("a refusal leaves its mark in place of the copy", async () => {
    await signIn("7");
    answer = () => json({ id: "12", title: "x" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    answer = () => json({ error: "Task not found" }, 404);
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    const kept = await mem.store.get("7", "GET /api/v1/tasks/12 ");
    expect(kept?.gone).toBe(true);
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/tasks/12`)).rejects.toThrow();
  });

  // NOTE: Codex r28 on #437.
  test("a part the server refused is not answered as an empty page from the task's count", async () => {
    await signIn("7");
    answer = () => json({ id: "12", commentsCount: 0 });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    answer = () => json({ error: "Task not found" }, 404);
    await fetcher(`${ORIGIN}/api/v1/tasks/12/comments?limit=200&offset=0`);
    await settle();
    offline();
    await expect(
      fetcher(`${ORIGIN}/api/v1/tasks/12/comments?limit=200&offset=0`),
    ).rejects.toThrow();
  });

  // NOTE: Codex r30 on #437.
  test("a task deleted here is not answered from its copy", async () => {
    await signIn("7");
    answer = () => json({ id: "12", title: "x" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    answer = () => json({ ok: true });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`, { method: "DELETE" });
    await settle();
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/tasks/12`)).rejects.toThrow();
  });

  // NOTE: Codex r31 on #437.
  test("a read sent while a delete ran, answered after it, does not bring the deleted task back", async () => {
    await signIn("7");
    let finishDelete: (r: Response) => void = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        finishDelete = resolve;
      });
    const deleting = fetcher(`${ORIGIN}/api/v1/tasks/12`, { method: "DELETE" });
    await settle();
    answer = () => json({ id: "12", title: "x" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    finishDelete(json({ ok: true }));
    await deleting;
    await settle();
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/tasks/12`)).rejects.toThrow();
  });

  // NOTE: Codex r34 on #437. Two tabs within one millisecond: the refusal kept stands.
  test("a refusal kept by another tab in the same millisecond as this read stands over its answer", async () => {
    const realNow = Date.now;
    const at = realNow();
    try {
      await signIn("7");
      Date.now = () => at;
      await mem.store.put("7", "GET /api/v1/tasks/12 ", {
        status: 404,
        contentType: null,
        body: "",
        savedAt: at,
        sentAt: at,
        gone: true,
      });
      answer = () => json({ id: "12", title: "x" });
      await fetcher(`${ORIGIN}/api/v1/tasks/12`);
      await settle();
      offline();
      await expect(fetcher(`${ORIGIN}/api/v1/tasks/12`)).rejects.toThrow();
    } finally {
      Date.now = realNow;
    }
  });

  // NOTE: Codex r34 on #437. An older write refused by the store does not take the read stamp a
  // newer answer laid since.
  test("an older write refused by the store leaves the newer answer's read stamp", async () => {
    const realNow = Date.now;
    let now = realNow();
    const start = now;
    try {
      await signIn("7");
      Date.now = () => now;
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      setAnswerStoreForTests({
        ...mem.store,
        async get(user, key) {
          await gate;
          return mem.store.get(user, key);
        },
      });
      let answerA: (r: Response) => void = () => {};
      answer = () =>
        new Promise<Response>((resolve) => {
          answerA = resolve;
        });
      const a = fetcher(`${ORIGIN}/api/v1/tasks/12`);
      await settle();
      let answerB: (r: Response) => void = () => {};
      now = start + 200;
      answer = () =>
        new Promise<Response>((resolve) => {
          answerB = resolve;
        });
      const b = fetcher(`${ORIGIN}/api/v1/tasks/12`);
      await settle();
      answerA(json({ id: "12", title: "a" }));
      await a;
      await settle();
      answerB(json({ id: "12", title: "b" }));
      await b;
      await settle();
      await mem.store.put("7", "GET /api/v1/tasks/12 ", {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ id: "12", title: "other tab" }),
        savedAt: now,
        sentAt: start + 100,
      });
      open();
      await settle();
      await settle();
      offline();
      const copy = await fetcher(`${ORIGIN}/api/v1/tasks/12`);
      expect((await copy.json()).title).toBe("b");
      expect(copy.headers.has(OFFLINE_READ_STAMP_HEADER)).toBe(true);
    } finally {
      Date.now = realNow;
    }
  });

  // NOTE: Codex r35 on #437.
  test("a task deleted by its id is not answered from the copy read under the id with leading zeros", async () => {
    await signIn("7");
    answer = () => json({ id: "12", title: "x" });
    await fetcher(`${ORIGIN}/api/v1/tasks/0012`);
    await settle();
    answer = () => json({ ok: true });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`, { method: "DELETE" });
    await settle();
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/tasks/0012`)).rejects.toThrow();
  });

  test("a copy read before a write this tab saw confirmed says so", async () => {
    const { OFFLINE_BEHIND_WRITE_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    await signIn("7");
    answer = () => json({ data: [] });
    await fetcher(`${ORIGIN}/api/v1/saved-views`);
    await settle();
    offline();
    const before = await fetcher(`${ORIGIN}/api/v1/saved-views`);
    expect(before.headers.has(OFFLINE_BEHIND_WRITE_HEADER ?? "-")).toBe(false);
    answer = () => json({ id: "3" });
    await fetcher(`${ORIGIN}/api/v1/saved-views`, {
      method: "POST",
      body: "{}",
    });
    offline();
    const after = await fetcher(`${ORIGIN}/api/v1/saved-views`);
    expect(after.headers.has(OFFLINE_BEHIND_WRITE_HEADER ?? "-")).toBe(true);
  });

  // NOTE: Codex r46 on #437. Another tab signs the same person back in while a logout waits for a
  // write in flight: the store is theirs again, and stays.
  test("a logout's drop leaves the store of the same person signed back in meanwhile", async () => {
    await signIn("7");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    setAnswerStoreForTests({
      ...mem.store,
      async get(user, key) {
        await gate;
        return mem.store.get(user, key);
      },
    });
    answer = () => json({ id: "12" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    const clearing = clearOfflineData();
    localStorage.setItem(OFFLINE_USER_KEY, "7");
    release();
    await clearing;
    await settle();
    expect(mem.users.has("7")).toBe(true);
  });

  // NOTE: Codex r51 on #437. Naming the new owner fails: nothing is kept under the previous one.
  test("an owner that could not be named keeps nothing under the previous one", async () => {
    await signIn("7");
    const real = globalThis.localStorage;
    const full = {
      getItem: (key: string) => real.getItem(key),
      removeItem: (key: string) => real.removeItem(key),
      clear: () => real.clear(),
      key: (index: number) => real.key(index),
      get length() {
        return real.length;
      },
      setItem: (key: string, value: string) => {
        if (key === OFFLINE_USER_KEY)
          throw new DOMException("full", "QuotaExceededError");
        real.setItem(key, value);
      },
    };
    Object.defineProperty(globalThis, "localStorage", {
      value: full,
      configurable: true,
    });
    try {
      answer = () => me("8");
      await fetcher(`${ORIGIN}/api/auth/me`);
      await settle();
      answer = () => json({ id: "12", title: "of 8" });
      await fetcher(`${ORIGIN}/api/v1/tasks/12`);
      await settle();
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        value: real,
        configurable: true,
      });
    }
    expect(mem.users.get("7")?.has("GET /api/v1/tasks/12 ") ?? false).toBe(
      false,
    );
  });

  // NOTE: Codex r51 on #437. A write that never settles does not hold a logout past the wait.
  test("a logout waits for a write that never settles at most the drop's wait", async () => {
    const { DROP_WAIT_MS } = (await import("@/client/lib/offlineCache")) as {
      DROP_WAIT_MS?: number;
    };
    await signIn("7");
    // NOTE: released at the end, so no write is left pending for the files run after this one.
    let release: () => void = () => {};
    const stuck = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined);
    });
    setAnswerStoreForTests({
      ...mem.store,
      async get() {
        return stuck;
      },
    });
    try {
      answer = () => json({ id: "12" });
      await fetcher(`${ORIGIN}/api/v1/tasks/12`);
      const outcome = await Promise.race([
        clearOfflineData().then(() => "settled"),
        new Promise((resolve) =>
          setTimeout(() => resolve("pending"), (DROP_WAIT_MS ?? 3000) + 500),
        ),
      ]);
      expect(outcome).toBe("settled");
    } finally {
      release();
      await settle();
    }
  }, 10_000);

  // NOTE: Codex r53 on #437. A refusal or a delete whose mark the store could not take still keeps
  // the older copy out.
  test.each(["refusal", "delete"] as const)(
    "a %s whose mark the store could not take still keeps the copy out",
    async (kind) => {
      await signIn("7");
      answer = () => json({ id: "12", title: "x" });
      await fetcher(`${ORIGIN}/api/v1/tasks/12`);
      await settle();
      setAnswerStoreForTests({
        ...mem.store,
        async put(user, key, value) {
          if (value.gone) throw new Error("transaction aborted");
          return mem.store.put(user, key, value);
        },
      });
      if (kind === "refusal") {
        answer = () => json({ error: "Task not found" }, 404);
        await fetcher(`${ORIGIN}/api/v1/tasks/12`);
      } else {
        answer = () => json({ ok: true });
        await fetcher(`${ORIGIN}/api/v1/tasks/12`, { method: "DELETE" });
      }
      await settle();
      offline();
      await expect(fetcher(`${ORIGIN}/api/v1/tasks/12`)).rejects.toThrow();
    },
  );

  // NOTE: Codex r55 on #437. A part never kept, refused with a mark the store could not take, is not
  // inferred empty from the task's count.
  test("a part refused with a mark the store could not take is not inferred empty", async () => {
    await signIn("7");
    answer = () => json({ id: "12", commentsCount: 0 });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    setAnswerStoreForTests({
      ...mem.store,
      async put(user, key, value) {
        if (value.gone) throw new Error("transaction aborted");
        return mem.store.put(user, key, value);
      },
    });
    answer = () => json({ error: "Task not found" }, 404);
    await fetcher(`${ORIGIN}/api/v1/tasks/12/comments?limit=200&offset=0`);
    await settle();
    offline();
    await expect(
      fetcher(`${ORIGIN}/api/v1/tasks/12/comments?limit=200&offset=0`),
    ).rejects.toThrow();
  });

  // NOTE: the verifier on #437. A screen the issue does not name keeps its "no connection" state:
  // its list reads are not answered from the copy; the sidebar's are.
  test("a screen's list is answered from the copy only while a named screen is open", async () => {
    await signIn("7");
    answer = () => json({ data: [{ id: "1" }] });
    await fetcher(`${ORIGIN}/api/v1/views/reviews`);
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    releaseScreen?.();
    offline();
    await expect(fetcher(`${ORIGIN}/api/v1/views/reviews`)).rejects.toThrow();
    expect((await fetcher(`${ORIGIN}/api/v1/projects/tree`)).ok).toBe(true);
  });

  // NOTE: the verifier on #437. A task's links come with the task: a Links tab never opened online
  // still shows them offline.
  test("a task's links are answered from its own copy when they were never read", async () => {
    await signIn("7");
    answer = () =>
      json({ id: "9", links: [{ id: "1", toTaskId: "10", title: "Sub" }] });
    await fetcher(`${ORIGIN}/api/v1/tasks/9`);
    await settle();
    offline();
    const links = await fetcher(`${ORIGIN}/api/v1/tasks/9/links`);
    expect((await links.json()).data[0].toTaskId).toBe("10");
  });

  test("an answer goes to the store through its own compare-and-put when it has one", async () => {
    await signIn("7");
    const putNewer: string[] = [];
    setAnswerStoreForTests({
      ...mem.store,
      async put() {
        throw new Error("not by put");
      },
      async putNewer(_user, key) {
        putNewer.push(key);
        return true;
      },
    });
    answer = () => json({ id: "12" });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    expect(putNewer).toEqual(["GET /api/v1/tasks/12 "]);
  });

  test("an aborted read is never answered from the copy", async () => {
    await signIn("7");
    answer = () => json({ data: [] });
    await fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    const controller = new AbortController();
    controller.abort();
    answer = () => {
      throw new DOMException("aborted", "AbortError");
    };
    await expect(
      fetcher(`${ORIGIN}/api/v1/projects/tree`, { signal: controller.signal }),
    ).rejects.toThrow();
  });
});

// NOTE: Codex r8 on #437. A transaction that aborts at commit (a full quota) fires `abort` and no
// request error; the write fails instead of waiting forever with the database open.
// NOTE: Codex r9 on #437.
describe("offlineCaching, r9", () => {
  test("a late 401 of a session another tab replaced does not drop the new person's copy", async () => {
    await signIn("7");
    let release = () => {};
    answer = () =>
      new Promise<Response>((resolve) => {
        release = () => resolve(json({ error: "no" }, 401));
      });
    const late = fetcher(`${ORIGIN}/api/v1/projects/tree`);
    await settle();
    mem.users.set(
      "8",
      new Map([
        [
          "GET /api/v1/projects/tree ",
          {
            status: 200,
            contentType: "application/json",
            body: "{}",
            savedAt: Date.now(),
          },
        ],
      ]),
    );
    localStorage.setItem(OFFLINE_USER_KEY, "8");
    release();
    await late;
    expect(mem.users.has("8")).toBe(true);
  });

  // NOTE: Codex r19 on #437.
  test("a part kept past its age is told empty by a fresh count of none", async () => {
    await signIn("7");
    answer = () => json({ id: "12", commentsCount: 0 });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    await mem.store.put(
      "7",
      "GET /api/v1/tasks/12/comments?limit=200&offset=0 ",
      {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ data: [{ id: "c1" }], total: 1 }),
        savedAt: Date.now() - OFFLINE_MAX_AGE_MS - 1,
      },
    );
    offline();
    const comments = await fetcher(
      `${ORIGIN}/api/v1/tasks/12/comments?limit=200&offset=0`,
    );
    expect((await comments.json()).data).toEqual([]);
  });

  test("a part the task counted none of answers empty offline, and one it counted is not made up", async () => {
    await signIn("7");
    answer = () => json({ id: "12", commentsCount: 0, attachmentsCount: 2 });
    await fetcher(`${ORIGIN}/api/v1/tasks/12`);
    await settle();
    offline();
    const comments = await fetcher(
      `${ORIGIN}/api/v1/tasks/12/comments?limit=200&offset=0`,
    );
    expect(await comments.json()).toEqual({
      data: [],
      total: 0,
      offset: 0,
      limit: 200,
    });
    expect(comments.headers.get(OFFLINE_CACHED_HEADER)).not.toBeNull();
    await expect(
      fetcher(`${ORIGIN}/api/v1/tasks/12/attachments`),
    ).rejects.toThrow();
  });
});

describe("indexedDbStore", () => {
  const original = globalThis.indexedDB;
  afterEach(() => {
    globalThis.indexedDB = original;
  });

  function abortingDb() {
    let closed = 0;
    const db = {
      objectStoreNames: { contains: () => true },
      close: () => {
        closed += 1;
      },
      transaction() {
        const tx: Record<string, unknown> = {
          error: null,
          objectStore: () => ({ put() {}, delete() {}, get: () => ({}) }),
        };
        setTimeout(() => (tx.onabort as () => void)?.(), 0);
        return tx;
      },
    };
    globalThis.indexedDB = {
      open() {
        const req: Record<string, unknown> = { result: db };
        setTimeout(() => (req.onsuccess as () => void)?.(), 0);
        return req;
      },
    } as unknown as IDBFactory;
    return () => closed;
  }

  // NOTE: fazer-ai/projects#781.
  test("asking whether a store is there makes none, and one that will not open is not taken for missing", async () => {
    const ask = (steps: (req: Record<string, () => void>) => void) => {
      let undone = 0;
      let closed = 0;
      globalThis.indexedDB = {
        open() {
          const req = {
            error: new Error("no"),
            result: { close: () => (closed += 1) },
            transaction: { abort: () => (undone += 1) },
          } as unknown as Record<string, () => void>;
          setTimeout(() => steps(req), 0);
          return req;
        },
      } as unknown as IDBFactory;
      return (indexedDbStore.exists as (user: string) => Promise<boolean>)(
        "7~o3",
      ).then(
        (there) => [there, undone, closed],
        () => ["rejected", undone, closed],
      );
    };
    const failed = (req: Record<string, (event?: unknown) => void>) =>
      req.onerror?.({ preventDefault() {} });
    expect(await ask((req) => req.onsuccess?.())).toEqual([true, 0, 1]);
    expect(
      await ask((req) => {
        req.onupgradeneeded?.();
        failed(req);
      }),
    ).toEqual([false, 1, 0]);
    expect(await ask(failed)).toEqual(["rejected", 0, 0]);
  });

  // NOTE: Codex r52 on #437. An open queued behind a blocked drop is given up, and the connection it
  // brings later is closed.
  test("a read whose database does not open in time fails, and the late connection is closed", async () => {
    const { OPEN_WAIT_MS } = (await import("@/client/lib/offlineCache")) as {
      OPEN_WAIT_MS?: number;
    };
    let closed = 0;
    let late: (() => void) | undefined;
    globalThis.indexedDB = {
      open() {
        const req: Record<string, unknown> = {
          result: {
            close: () => {
              closed += 1;
            },
          },
        };
        late = () => (req.onsuccess as () => void)?.();
        return req;
      },
    } as unknown as IDBFactory;
    const outcome = await Promise.race([
      indexedDbStore.get("1", "k").then(
        () => "resolved",
        () => "rejected",
      ),
      new Promise((resolve) =>
        setTimeout(() => resolve("pending"), (OPEN_WAIT_MS ?? 3000) + 500),
      ),
    ]);
    expect(outcome).toBe("rejected");
    late?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toBe(1);
  }, 10_000);

  // NOTE: Codex r69 on #437. The database opens, but the read waits behind another tab's
  // transaction: it is given up past its own wait, its transaction aborted.
  test("a read queued behind another transaction fails in time", async () => {
    const { setReadWaitForTests } = (await import(
      "@/client/lib/offlineCache"
    )) as { setReadWaitForTests?: (ms: number | null) => void };
    setReadWaitForTests?.(20);
    let aborted = 0;
    const db = {
      objectStoreNames: { contains: () => true },
      onversionchange: null,
      close() {},
      transaction() {
        return {
          abort: () => {
            aborted += 1;
          },
          // NOTE: a request that never answers.
          objectStore: () => ({ get: () => ({}) }),
        };
      },
    };
    globalThis.indexedDB = {
      open() {
        const req: Record<string, unknown> = { result: db };
        setTimeout(() => (req.onsuccess as () => void)?.(), 0);
        return req;
      },
    } as unknown as IDBFactory;
    try {
      const outcome = await Promise.race([
        indexedDbStore.get("1", "k").then(
          () => "resolved",
          () => "rejected",
        ),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 1000)),
      ]);
      expect(outcome).toBe("rejected");
      expect(aborted).toBe(1);
    } finally {
      setReadWaitForTests?.(null);
    }
  });

  // NOTE: Codex r105 on #438. A list waits behind another tab's transaction as a read does.
  test("a list queued behind another transaction fails in time", async () => {
    const { setReadWaitForTests } = await import("@/client/lib/offlineCache");
    setReadWaitForTests(20);
    let aborted = 0;
    const db = {
      objectStoreNames: { contains: () => true },
      onversionchange: null,
      close() {},
      transaction() {
        return {
          abort: () => {
            aborted += 1;
          },
          // NOTE: requests that never answer.
          objectStore: () => ({ getAll: () => ({}), getAllKeys: () => ({}) }),
        };
      },
    };
    globalThis.indexedDB = {
      open() {
        const req: Record<string, unknown> = { result: db };
        setTimeout(() => (req.onsuccess as () => void)?.(), 0);
        return req;
      },
    } as unknown as IDBFactory;
    const keyRange = globalThis.IDBKeyRange;
    globalThis.IDBKeyRange = {
      bound: () => ({}),
    } as unknown as typeof IDBKeyRange;
    try {
      const outcome = await Promise.race([
        Promise.resolve(indexedDbStore.list?.("1", "#q/")).then(
          () => "resolved",
          () => "rejected",
        ),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 1000)),
      ]);
      expect(outcome).toBe("rejected");
      expect(aborted).toBe(1);
    } finally {
      setReadWaitForTests(null);
      globalThis.IDBKeyRange = keyRange;
    }
  });

  // NOTE: Codex r50 on #437. A drop another connection blocks does not hold the logout.
  test("a drop blocked by another connection settles without waiting for it", async () => {
    globalThis.indexedDB = {
      deleteDatabase() {
        const req: Record<string, unknown> = {};
        setTimeout(() => (req.onblocked as () => void)?.(), 0);
        return req;
      },
    } as unknown as IDBFactory;
    const outcome = await Promise.race([
      indexedDbStore.drop("1").then(() => "settled"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 200)),
    ]);
    expect(outcome).toBe("settled");
  });

  // NOTE: Codex r48 on #438. The change is made to what is kept when the transaction reads it, and
  // written in that same transaction.
  test("a rewrite changes the answer read in its own transaction", async () => {
    const kept = {
      status: 200,
      contentType: null,
      body: '{"n":2}',
      savedAt: 5,
    };
    const put: unknown[] = [];
    let transactions = 0;
    globalThis.indexedDB = {
      open() {
        const req: Record<string, unknown> = {
          result: {
            objectStoreNames: { contains: () => true },
            close() {},
            transaction(_store: string, mode: string) {
              transactions += 1;
              expect(mode).toBe("readwrite");
              const tx: Record<string, unknown> = { error: null };
              tx.objectStore = () => ({
                get() {
                  const read: Record<string, unknown> = { result: kept };
                  setTimeout(() => {
                    (read.onsuccess as () => void)?.();
                    setTimeout(() => (tx.oncomplete as () => void)?.(), 0);
                  }, 0);
                  return read;
                },
                put(value: unknown, key: string) {
                  put.push([key, value]);
                },
              });
              return tx;
            },
          },
        };
        setTimeout(() => (req.onsuccess as () => void)?.(), 0);
        return req;
      },
    } as unknown as IDBFactory;
    await indexedDbStore.rewrite?.("1", "k", (answer) =>
      answer
        ? {
            ...answer,
            body: JSON.stringify({ n: JSON.parse(answer.body).n + 1 }),
          }
        : undefined,
    );
    expect(transactions).toBe(1);
    expect(put).toEqual([["k", { ...kept, body: '{"n":3}' }]]);
  });

  test.each(["put", "putNewer", "remove"] as const)(
    "an aborted %s rejects and closes the database",
    async (method) => {
      const closed = abortingDb();
      const write =
        method === "remove"
          ? indexedDbStore.remove?.("1", "k")
          : method === "put"
            ? indexedDbStore.put("1", "k", {
                status: 200,
                contentType: null,
                body: "{}",
                savedAt: 0,
              })
            : indexedDbStore.putNewer?.("1", "k", {
                status: 200,
                contentType: null,
                body: "{}",
                savedAt: 0,
              });
      const outcome = await Promise.race([
        write?.then(
          () => "resolved",
          () => "rejected",
        ),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 200)),
      ]);
      expect(outcome).toBe("rejected");
      expect(closed()).toBe(1);
    },
  );
});

// NOTE: fazer-ai/projects#887 (Codex r34 on #895).
describe("suspension tracking", () => {
  const SEEN = "@app:organization-active-seen:";

  test("a logout forgets the departing person's sightings and signal, and keeps another person's", async () => {
    await signIn("1");
    noteOrganizationActive("5", 10);
    localStorage.setItem(`${SEEN}2~5`, "20");
    localStorage.setItem(
      ORGANIZATION_SUSPENDED_SIGNAL,
      JSON.stringify({ user: "1", orgId: "5", at: 1 }),
    );
    expect(localStorage.getItem(`${SEEN}1~5`)).toBe("10");

    await clearOfflineData();

    expect(localStorage.getItem(`${SEEN}1~5`)).toBeNull();
    expect(localStorage.getItem(ORGANIZATION_SUSPENDED_SIGNAL)).toBeNull();
    expect(localStorage.getItem(`${SEEN}2~5`)).toBe("20");
  });

  test("a logout keeps a suspension signal another person left", async () => {
    await signIn("1");
    const signal = JSON.stringify({ user: "2", orgId: "5", at: 1 });
    localStorage.setItem(ORGANIZATION_SUSPENDED_SIGNAL, signal);

    await clearOfflineData();

    expect(localStorage.getItem(ORGANIZATION_SUSPENDED_SIGNAL)).toBe(signal);
  });

  test("another organization's suspension is announced once and dropped every time, announced again after another tab saw it active", async () => {
    await signIn("1");
    const drops: string[] = [];
    const drop = mem.store.drop;
    mem.store.drop = async (scope) => {
      drops.push(scope);
      await drop(scope);
    };
    const announced = async () => {
      localStorage.removeItem(ORGANIZATION_SUSPENDED_SIGNAL);
      await clearOtherOrganizationOfflineData("5");
      return localStorage.getItem(ORGANIZATION_SUSPENDED_SIGNAL) !== null;
    };

    expect(await announced()).toBe(true);
    expect(await announced()).toBe(false);
    expect(drops).toEqual(["1~o5", "1~o5"]);

    // NOTE: Codex r35 on #895. Another tab saw it active (a reactivation) and wrote the shared sighting;
    // this tab's memory still holds the first announcement, and the second suspension is announced.
    localStorage.setItem(`${SEEN}1~5`, String(Date.now()));
    expect(await announced()).toBe(true);
    expect(await announced()).toBe(false);
    expect(drops).toHaveLength(4);

    noteOrganizationActive("5", Date.now() + 1);
    expect(await announced()).toBe(true);
    expect(drops).toHaveLength(5);
  });

  test("a logout lets the next session announce the same suspension again", async () => {
    await signIn("1");
    await clearOtherOrganizationOfflineData("5");
    await clearOfflineData();
    await signIn("1");
    localStorage.removeItem(ORGANIZATION_SUSPENDED_SIGNAL);

    await clearOtherOrganizationOfflineData("5");

    expect(localStorage.getItem(ORGANIZATION_SUSPENDED_SIGNAL)).not.toBeNull();
  });
});
