/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi, reply } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";

// NOTE: fazer-ai/projects#186: with the person's opt-in and the browser's permission, a new
// notification of an enabled kind raises one OS notification while the tab is hidden, none while it
// is visible, and clicking it focuses the tab, marks it read and opens the task.

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1" } }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { MeContext } = await import("@/client/contexts/MeContext");
const { NotificationsProvider } = await import(
  "@/client/contexts/NotificationsContext"
);
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { writeBrowserPrefs } = await import("@/client/lib/browserNotifications");
const { backgroundLocationOf } = await import("@/client/lib/taskLinks");

const { BrowserNotifier } = await import(
  "@/client/components/notifications/BrowserNotifier"
);

interface Shown {
  title: string;
  options: NotificationOptions;
  onclick: (() => void) | null;
  closed: boolean;
}

let shown: Shown[] = [];
let permission: NotificationPermission = "granted";
let visibility: DocumentVisibilityState = "hidden";
let restoreApi: (() => void) | null = null;
const realNotification = Object.getOwnPropertyDescriptor(
  window,
  "Notification",
);
const realFocus = window.focus;
let focused = 0;

class FakeNotification {
  static get permission() {
    return permission;
  }
  static requestPermission = async () => permission;
  onclick: (() => void) | null = null;
  readonly entry: Shown;
  constructor(title: string, options: NotificationOptions = {}) {
    this.entry = { title, options, onclick: null, closed: false };
    shown.push(this.entry);
    const entry = this.entry;
    Object.defineProperty(this, "onclick", {
      get: () => entry.onclick,
      set: (fn) => {
        entry.onclick = fn;
      },
    });
  }
  close() {
    this.entry.closed = true;
  }
}

beforeEach(() => {
  control.failReads = 0;
  control.hold = null;
  control.push = { enabled: true, subscribed: true, disabled: false };
  control.pushKinds = ["mention", "reminder"];
  control.afterUnreadPage = null;
  shown = [];
  permission = "granted";
  visibility = "hidden";
  focused = 0;
  Object.defineProperty(window, "Notification", {
    configurable: true,
    writable: true,
    value: FakeNotification,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  window.focus = () => {
    focused++;
  };
});

afterEach(() => {
  delete (navigator as { locks?: unknown }).locks;
  cleanup();
  restoreApi?.();
  restoreApi = null;
  localStorage.clear();
  if (realNotification) {
    Object.defineProperty(window, "Notification", realNotification);
  } else {
    delete (window as { Notification?: unknown }).Notification;
  }
  delete (document as { visibilityState?: unknown }).visibilityState;
  window.focus = realFocus;
});

function item(id: string, kind: string, readAt: string | null = null) {
  return {
    id,
    kind,
    actor:
      kind === "reminder"
        ? null
        : { id: "2", handle: "bruno", name: "Bruno", kind: "HUMAN" },
    entityType: "TASK",
    entityId: `5${id}`,
    path: `/t/5${id}`,
    task: { id: `5${id}`, title: `Tarefa ${id}` },
    project: { id: "9", title: "Clientes" },
    excerpt: null,
    dueAt: null,
    readAt,
    archivedAt: null,
    createdAt: "2026-10-06T12:00:00.000Z",
  };
}

function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="where">{location.pathname}</output>
      <output data-testid="behind">
        {backgroundLocationOf(location)?.pathname ?? ""}
      </output>
      <button type="button" onClick={() => navigate("/hoje")}>
        go today
      </button>
    </>
  );
}

// NOTE: what a test can do to the list route: fail the next N reads, or hold the next unread read
// until it lets go.
const control = {
  failReads: 0,
  hold: null as Promise<void> | null,
  // NOTE: runs after each unread page is served, to insert notifications between two page reads.
  afterUnreadPage: null as (() => void) | null,
  // NOTE: what GET /me/push answers about this browser's subscription.
  push: { enabled: true, subscribed: true, disabled: false },
  // NOTE: the events this person keeps on push, as GET /me/notification-preferences answers them.
  pushKinds: ["mention", "reminder"] as string[],
};

function setup(
  tabs = 1,
  initial = [item("10", "mention", "2026-10-06T11:00:00.000Z")],
) {
  let items = initial;
  const reads: unknown[] = [];
  const api = installFakeApi({
    "GET /api/v1/notifications/counts": () => ({
      unread: items.filter((n) => n.readAt === null).length,
    }),
    "GET /api/v1/notifications": async (call) => {
      if (control.failReads > 0) {
        control.failReads--;
        return reply(503, { error: "unavailable" });
      }
      const unread = call.query.get("unread") === "true";
      if (unread && control.hold) await control.hold;
      const archived = call.query.get("archived") === "true";
      const limit = Number(call.query.get("limit") ?? 50);
      const offset = Number(call.query.get("offset") ?? 0);
      const ids = call.query.get("ids")?.split(",");
      const all = archived
        ? []
        : items
            .filter((n) => !unread || n.readAt === null)
            .filter((n) => !ids || ids.includes(n.id))
            .sort((a, b) => Number(b.id) - Number(a.id));
      const data = all.slice(offset, offset + limit);
      if (unread) control.afterUnreadPage?.();
      return { data, total: all.length, unread: 0, limit, offset };
    },
    "GET /api/v1/me/push": () => ({ ...control.push, publicKey: "k" }),
    "GET /api/v1/me/notification-preferences": () => ({
      channels: Object.fromEntries(
        ["mention", "assignment", "comment", "reminder"].map((kind) => [
          kind,
          { web: true, push: control.pushKinds.includes(kind) },
        ]),
      ),
    }),
    "POST /api/v1/notifications/read": (call) => {
      reads.push(call.body);
      return { updated: 1, unread: 0 };
    },
  });
  restoreApi = api.restore;
  const sockets = fakeSockets();
  const tree = (
    <MeContext.Provider
      value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
    >
      <MemoryRouter initialEntries={["/minhas"]}>
        <TasksLiveProvider enabled socket={sockets.factory}>
          <NotificationsProvider enabled>
            {Array.from({ length: tabs }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed list of simulated tabs
              <BrowserNotifier key={i} />
            ))}
            <Where />
          </NotificationsProvider>
        </TasksLiveProvider>
      </MemoryRouter>
    </MeContext.Provider>
  );
  render(tree);
  return {
    sockets,
    reads,
    insertQuietly: (...fresh: ReturnType<typeof item>[]) => {
      items = [...items, ...fresh];
    },
    readElsewhere: (ids: string[]) => {
      items = items.map((n) =>
        ids.includes(n.id) ? { ...n, readAt: "2026-10-06T12:30:00.000Z" } : n,
      );
    },
    // NOTE: an Inbox change that created nothing (a read or an archive elsewhere): no `created`.
    changeWithoutCreating: () => {
      act(() => {
        for (const socket of sockets.opened) {
          socket.message({ type: "notifications.changed" });
        }
      });
    },
    arrive: async (...fresh: ReturnType<typeof item>[]) => {
      items = [...items, ...fresh];
      act(() => {
        for (const socket of sockets.opened) {
          socket.message({
            type: "notifications.changed",
            ...(fresh.length > 0 ? { created: fresh.map((n) => n.id) } : {}),
          });
        }
      });
    },
  };
}

// NOTE: the socket is up before anything is announced.
const started = (sockets: ReturnType<typeof fakeSockets>) =>
  waitFor(() => expect(sockets.opened.length).toBeGreaterThan(0)).then(() =>
    act(() => new Promise((resolve) => setTimeout(resolve, 20))),
  );

describe("BrowserNotifier", () => {
  test("off by default: nothing is shown", async () => {
    const { sockets, arrive } = setup();
    await started(sockets);
    await arrive(item("11", "reminder"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(shown).toEqual([]);
  });

  test("with the tab hidden, a new reminder or mention raises exactly one, with the task title; a kind left off raises none", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["reminder", "mention"] });
    const { sockets, arrive } = setup();
    await started(sockets);
    await arrive(item("11", "reminder"), item("12", "comment"));
    await waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]?.title).toBe("Tarefa 11");
    expect(shown[0]?.options.tag).toBe("task-511");
    await arrive(item("13", "mention"));
    await waitFor(() => expect(shown).toHaveLength(2));
    expect(shown[1]?.title).toBe("Tarefa 13");
    expect(shown[1]?.options.body).toBe("Bruno mentioned you");
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(shown.map((s) => s.options.tag)).toEqual(["task-511", "task-513"]);
  });

  // NOTE: fazer-ai/projects#705. A browser that receives Web Push shows the push; the tab raising its
  // own would show the same event twice. A subscription the server disabled after the failures, or a
  // server with push off, gets no PUSH rows, and the tab notification stays (Codex r1 on #758).
  async function withBrowserSubscription(run: () => Promise<void>) {
    const had = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(window, "PushManager", {
      configurable: true,
      value: function PushManager() {},
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: async () => ({
          pushManager: {
            getSubscription: async () => ({ endpoint: "https://push/x" }),
          },
        }),
      },
    });
    try {
      await run();
    } finally {
      delete (window as { PushManager?: unknown }).PushManager;
      if (had) Object.defineProperty(navigator, "serviceWorker", had);
      else delete (navigator as { serviceWorker?: unknown }).serviceWorker;
    }
  }

  test("in a browser whose subscription the server delivers to, none: the push is the OS notification", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    await withBrowserSubscription(async () => {
      const { sockets, arrive } = setup();
      await started(sockets);
      await arrive(item("11", "mention"));
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(shown).toEqual([]);
    });
  });

  // NOTE: push carries only the events the person keeps on push; an event kept on the tab and not on
  // push gets no PUSH row, so suppressing it would leave no OS notification at all (Codex r16 on #758).
  test("in a subscribed browser, an event not kept on push still raises the tab notification", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention", "assignment"] });
    await withBrowserSubscription(async () => {
      const { sockets, arrive } = setup();
      await started(sockets);
      await arrive(item("11", "mention"));
      await arrive(item("12", "assignment"));
      await waitFor(() => expect(shown).toHaveLength(1));
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(shown.map((s) => s.options.tag)).toEqual(["task-512"]);
    });
  });

  test("a subscription the server disabled, or push off on the server, leaves the tab notification", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    await withBrowserSubscription(async () => {
      control.push = { enabled: true, subscribed: true, disabled: true };
      const { sockets, arrive } = setup();
      await started(sockets);
      await arrive(item("11", "mention"));
      await waitFor(() => expect(shown).toHaveLength(1));
      control.push = { enabled: false, subscribed: false, disabled: false };
      await arrive(item("12", "mention"));
      await waitFor(() => expect(shown).toHaveLength(2));
      expect(shown.map((s) => s.options.tag)).toEqual(["task-511", "task-512"]);
    });
  });

  test("with the tab visible, none; and what arrived then does not pop up once it is hidden", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    visibility = "visible";
    const { sockets, arrive } = setup();
    await started(sockets);
    await arrive(item("11", "mention"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(shown).toEqual([]);
    visibility = "hidden";
    await arrive(item("12", "mention"));
    await waitFor(() => expect(shown).toHaveLength(1));
    expect(shown[0]?.options.tag).toBe("task-512");
  });

  test("without the browser's permission, none", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    permission = "denied";
    const { sockets, arrive } = setup();
    await started(sockets);
    await arrive(item("11", "mention"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(shown).toEqual([]);
  });

  test("two tabs open: one OS notification per notification", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, arrive } = setup(2);
    await started(sockets);
    await arrive(item("11", "mention"));
    await waitFor(() => expect(shown).toHaveLength(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(shown).toHaveLength(1);
  });

  test("clicking it focuses the tab, marks it read and opens the task", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, arrive, reads } = setup();
    await started(sockets);
    await arrive(item("11", "mention"));
    await waitFor(() => expect(shown).toHaveLength(1));
    act(() => {
      shown[0]?.onclick?.();
    });
    expect(focused).toBe(1);
    expect(shown[0]?.closed).toBe(true);
    await waitFor(() => expect(reads).toEqual([{ ids: ["11"] }]));
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/t/511"),
    );
  });

  // NOTE: Codex r1 on fazer-ai/projects#189: the five ways the mark could stop telling the truth.
  test("a burst bigger than one page still reaches an enabled kind further back", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["reminder"] });
    const { sockets, arrive } = setup();
    await started(sockets);
    const burst = Array.from({ length: 70 }, (_, i) =>
      item(String(100 + i), "comment"),
    );
    await arrive(item("20", "reminder"), ...burst);
    await waitFor(() =>
      expect(shown.map((s) => s.options.tag)).toEqual(["task-520"]),
    );
  });

  test("a check still waiting on the server when the person turns it off shows nothing", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, arrive } = setup();
    await started(sockets);
    let release = () => {};
    control.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await arrive(item("11", "mention"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    act(() => {
      writeBrowserPrefs("1", { enabled: false, kinds: ["mention"] });
    });
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(shown).toEqual([]);
  });

  test("a constructor that throws marks the browser unsupported", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    Object.defineProperty(window, "Notification", {
      configurable: true,
      writable: true,
      value: class {
        static permission = "granted";
        constructor() {
          throw new TypeError(
            "Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.",
          );
        }
      },
    });
    const { sockets, arrive } = setup();
    await started(sockets);
    await arrive(item("11", "mention"));
    await waitFor(() =>
      expect(
        localStorage.getItem("projects.browserNotifications.unsupported"),
      ).toBe("1"),
    );
  });

  // NOTE: Codex r2 on fazer-ai/projects#189.
  test("ids are not a cursor: a smaller id that commits after a larger one is still announced", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, arrive } = setup();
    await started(sockets);
    await arrive(item("12", "mention"));
    await waitFor(() => expect(shown).toHaveLength(1));
    await arrive(item("11", "mention"));
    await waitFor(() =>
      expect(shown.map((s) => s.options.tag)).toEqual(["task-512", "task-511"]),
    );
  });

  test("a tab brought to the front while it waited for the cross-tab lock shows nothing and leaves the claim", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (_name: string, callback: () => unknown) =>
          gate.then(callback),
      },
    });
    const { sockets, arrive } = setup();
    await started(sockets);
    await arrive(item("11", "mention"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    visibility = "visible";
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(shown).toEqual([]);
    expect(
      localStorage.getItem("projects.browserNotifications.shown") ?? "",
    ).not.toContain('"11"');
  });

  // NOTE: Codex r3 on fazer-ai/projects#189: what is new is what the server says it created.
  test("an Inbox change that created nothing (a read or an archive elsewhere) raises none, even with unread items around", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, changeWithoutCreating } = setup(1, [
      item("9", "mention"),
      item("10", "mention"),
    ]);
    await started(sockets);
    changeWithoutCreating();
    act(() => {
      sockets.opened[0]?.open();
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(shown).toEqual([]);
  });

  test("announced while the tab was in front: none, even if the tab is hidden before the lookup ends", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    visibility = "visible";
    const { sockets, arrive } = setup();
    await started(sockets);
    let release = () => {};
    control.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await arrive(item("11", "mention"));
    visibility = "hidden";
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(shown).toEqual([]);
  });

  test("a lookup that fails drops only that announcement", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, arrive } = setup();
    await started(sockets);
    control.failReads = 1;
    await arrive(item("11", "mention"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    await arrive(item("12", "mention"));
    await waitFor(() =>
      expect(shown.map((s) => s.options.tag)).toEqual(["task-512"]),
    );
  });

  test("501 unread when it turned on, the newest 500 read elsewhere: the old one is never announced", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const backlog = Array.from({ length: 501 }, (_, i) =>
      item(String(1000 + i), "mention"),
    );
    const { sockets, readElsewhere, changeWithoutCreating } = setup(1, backlog);
    await started(sockets);
    readElsewhere(backlog.slice(1).map((n) => n.id));
    changeWithoutCreating();
    await act(() => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(shown).toEqual([]);
  });

  test("an id announced late, behind more than a page of newer unread ones, is still raised", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const newer = Array.from({ length: 60 }, (_, i) =>
      item(String(100 + i), "comment"),
    );
    const { sockets, arrive } = setup(1, newer);
    await started(sockets);
    await arrive(item("50", "mention"));
    await waitFor(() =>
      expect(shown.map((s) => s.options.tag)).toEqual(["task-550"]),
    );
  });

  test("an announcement that arrived in front stays quiet even when it waits behind a slower one", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, arrive } = setup();
    await started(sockets);
    let release = () => {};
    control.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await arrive(item("11", "mention"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    visibility = "visible";
    await arrive(item("12", "mention"));
    visibility = "hidden";
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(shown.map((s) => s.options.tag)).toEqual(["task-511"]);
  });

  // NOTE: Codex r4 on fazer-ai/projects#189.
  test("notifications inserted between two page reads do not cut the lookup short", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, arrive, insertQuietly } = setup();
    await started(sockets);
    let inserted = false;
    control.afterUnreadPage = () => {
      if (inserted) return;
      inserted = true;
      insertQuietly(
        ...Array.from({ length: 10 }, (_, i) =>
          item(String(500 + i), "comment"),
        ),
      );
    };
    const batch = Array.from({ length: 100 }, (_, i) =>
      item(String(100 + i), "mention"),
    );
    await arrive(...batch);
    await waitFor(() => expect(shown).toHaveLength(100));
    await act(() => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(new Set(shown.map((s) => s.options.tag)).size).toBe(100);
  });

  // NOTE: Codex r5 on fazer-ai/projects#189.
  test("an item read elsewhere between two reads does not hide the announced ones after it", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const newer = Array.from({ length: 50 }, (_, i) =>
      item(String(100 + i), "comment"),
    );
    const { sockets, arrive, readElsewhere } = setup(1, newer);
    await started(sockets);
    let read = false;
    control.afterUnreadPage = () => {
      if (read) return;
      read = true;
      readElsewhere(["149"]);
    };
    await arrive(item("50", "mention"));
    await waitFor(() =>
      expect(shown.map((s) => s.options.tag)).toEqual(["task-550"]),
    );
  });

  test("clicking it opens the task over the view the person is on now, not the one it was shown on", async () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    const { sockets, arrive } = setup();
    await started(sockets);
    await arrive(item("11", "mention"));
    await waitFor(() => expect(shown).toHaveLength(1));
    act(() => {
      screen.getByRole("button", { name: "go today" }).click();
    });
    expect(screen.getByTestId("where").textContent).toBe("/hoje");
    act(() => {
      shown[0]?.onclick?.();
    });
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/t/511"),
    );
    expect(screen.getByTestId("behind").textContent).toBe("/hoje");
  });
});
