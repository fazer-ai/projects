/// <reference lib="dom" />

import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../utils/fakeApi";

const opened: Array<{ id: string }> = [];
await stubModule("@/client/components/notifications/useOpenNotification", {
  useOpenNotification: () => (notification: { id: string }) =>
    opened.push(notification),
});
let signedIn: { id: string } | null = { id: "1" };
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: signedIn }),
});
// NOTE: the unsaved-changes gate: holds the navigation until the test lets it through.
const guarded: Array<() => void> = [];
let gateOn = false;
await stubModule("@/client/lib/taskLinks", {
  useTaskNavigation: () =>
    gateOn ? { guardNavigation: (go: () => void) => guarded.push(go) } : null,
});

const { setPageOrganizationSlugForTests } = await import(
  "@/client/lib/pageOrganization"
);
const { PUSH_OPEN_MESSAGE } = await import("@/client/sw/push");

const { PushOpener } = await import(
  "@/client/components/notifications/PushOpener"
);

// NOTE: fazer-ai/projects#705. The worker tells the focused tab what a clicked push is about; the tab
// opens the web notification of the same event as the Inbox does (which marks it read), or goes to
// the push's address when there is none to open.

const listeners = new Set<(event: MessageEvent) => void>();
// NOTE: the subscription this browser holds, if any, and whether it was dropped.
let held: { endpoint: string; unsubscribe: () => Promise<boolean> } | null =
  null;
let unsubscribed = 0;
const had = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
Object.defineProperty(navigator, "serviceWorker", {
  configurable: true,
  value: {
    addEventListener: (_type: string, fn: (event: MessageEvent) => void) =>
      listeners.add(fn),
    removeEventListener: (_type: string, fn: (event: MessageEvent) => void) =>
      listeners.delete(fn),
    getRegistration: async () => ({
      pushManager: { getSubscription: async () => held },
    }),
  },
});
const hadPushManager = "PushManager" in window;
const hadNotification = "Notification" in window;
if (!hadPushManager) {
  Object.defineProperty(window, "PushManager", {
    configurable: true,
    value: function PushManager() {},
  });
}
if (!hadNotification) {
  Object.defineProperty(window, "Notification", {
    configurable: true,
    value: { permission: "granted" },
  });
}

afterAll(() => {
  if (had) Object.defineProperty(navigator, "serviceWorker", had);
  else delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  if (!hadPushManager) delete (window as { PushManager?: unknown }).PushManager;
  if (!hadNotification) {
    delete (window as { Notification?: unknown }).Notification;
  }
});

let restoreApi: (() => void) | null = null;
let assign: ReturnType<typeof spyOn> | null = null;
afterEach(() => {
  cleanup();
  setPageOrganizationSlugForTests(null);
  assign?.mockRestore();
  assign = null;
  opened.length = 0;
  guarded.length = 0;
  gateOn = false;
  held = null;
  unsubscribed = 0;
  signedIn = { id: "1" };
  restoreApi?.();
  restoreApi = null;
});

function deliver(data: unknown, ports: MessagePort[] = []) {
  for (const fn of listeners) fn(new MessageEvent("message", { data, ports }));
}

let path = "";
function Where() {
  const location = useLocation();
  path = location.pathname + location.hash;
  return null;
}

function mount(
  found: Array<{ id: string }>,
  push = { enabled: true, subscribed: false, disabled: false },
  at = "/hoje",
) {
  const api = installFakeApi({
    "GET /api/v1/me/push": () => ({ ...push, publicKey: "k" }),
    "POST /api/v1/notifications/read": () => ({ updated: 1, unread: 0 }),
    "GET /api/v1/notifications": () => ({
      data: found,
      total: found.length,
      unread: found.length,
      kindUnread: found.length,
      limit: 1,
      offset: 0,
    }),
  });
  restoreApi = api.restore;
  render(
    <MemoryRouter initialEntries={[at]}>
      <PushOpener />
      <Where />
    </MemoryRouter>,
  );
  return api;
}

describe("PushOpener", () => {
  test("a clicked push opens its web notification, asked by its id", async () => {
    const api = mount([{ id: "41" }]);
    await act(async () => {
      deliver({
        type: PUSH_OPEN_MESSAGE,
        url: "/t/7#c-12",
        notificationId: "41",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(opened.map((each) => each.id)).toEqual(["41"]);
    expect(
      api.calls
        .find((call) => call.path === "/api/v1/notifications")
        ?.query.get("ids"),
    ).toBe("41");
    expect(path).toBe("/hoje");
  });

  test("with no web notification to open, the tab goes to the push's address, never outside the app", async () => {
    mount([]);
    await act(async () => {
      deliver({
        type: PUSH_OPEN_MESSAGE,
        url: "/t/7#c-12",
        notificationId: "41",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(opened).toEqual([]);
    expect(path).toBe("/t/7#c-12");
    await act(async () => {
      deliver({
        type: PUSH_OPEN_MESSAGE,
        url: "//evil.example/x",
        notificationId: null,
      });
    });
    expect(path).toBe("/inbox");
    // NOTE: a message that is not the worker's is left alone.
    await act(async () => {
      deliver({ type: "something-else", url: "/t/9" });
    });
    expect(path).toBe("/inbox");
  });

  test("the tab answers the worker on its port when it takes the click, and not for a message of someone else", async () => {
    mount([{ id: "41" }]);
    const answers: unknown[] = [];
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => answers.push(event.data);
    const other = new MessageChannel();
    other.port1.onmessage = (event) => answers.push(event.data);
    await act(async () => {
      deliver({ type: "something-else" }, [other.port2]);
      deliver({ type: PUSH_OPEN_MESSAGE, url: "/t/7", notificationId: "41" }, [
        channel.port2,
      ]);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(answers).toEqual([{ handled: true }]);
    channel.port1.close();
    other.port1.close();
  });

  test("the push's own address waits for the unsaved-changes gate, as the Inbox does", async () => {
    gateOn = true;
    mount([]);
    await act(async () => {
      deliver({ type: PUSH_OPEN_MESSAGE, url: "/t/7", notificationId: null });
    });
    expect(path).toBe("/hoje");
    expect(guarded).toHaveLength(1);
    await act(async () => guarded[0]?.());
    expect(path).toBe("/t/7");
  });

  test("on sign-in, a subscription this browser holds for someone else is dropped; this person's own, even disabled, stays", async () => {
    const subscription = (endpoint: string) => ({
      endpoint,
      unsubscribe: async () => {
        unsubscribed++;
        return true;
      },
    });
    held = subscription("https://fcm.googleapis.com/fcm/send/other");
    mount([], { enabled: true, subscribed: false, disabled: false });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(unsubscribed).toBe(1);
    cleanup();

    held = subscription("https://fcm.googleapis.com/fcm/send/mine");
    unsubscribed = 0;
    mount([], { enabled: true, subscribed: true, disabled: true });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(unsubscribed).toBe(0);
    cleanup();

    // NOTE: with push off on the server for now, someone else's subscription goes all the same, or it
    // would deliver here once push comes back (Codex r7 on #758).
    held = subscription("https://fcm.googleapis.com/fcm/send/other");
    mount([], { enabled: false, subscribed: false, disabled: false });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(unsubscribed).toBe(1);
  });

  test("a push of this page's organization opens inside the router, its slug taken off", async () => {
    setPageOrganizationSlugForTests("org-b");
    const api = mount([]);
    await act(async () => {
      deliver({
        type: PUSH_OPEN_MESSAGE,
        url: "/org-b/t/7#c-12",
        notificationId: "41",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      api.calls
        .find((call) => call.path === "/api/v1/notifications")
        ?.query.get("ids"),
    ).toBe("41");
    expect(path).toBe("/t/7#c-12");
  });

  test("a push of another organization is a full navigation into it, carrying the id to mark read there, through the gate", async () => {
    setPageOrganizationSlugForTests("org-a");
    assign = spyOn(window.location, "assign").mockImplementation(() => {});
    gateOn = true;
    const api = mount([{ id: "41" }]);
    await act(async () => {
      deliver({
        type: PUSH_OPEN_MESSAGE,
        url: "/org-b/t/7#c-12",
        notificationId: "41",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // NOTE: this page's organization cannot see the notification: it is not asked for here.
    expect(
      api.calls.some((call) => call.path === "/api/v1/notifications"),
    ).toBe(false);
    expect(opened).toEqual([]);
    expect(assign).not.toHaveBeenCalled();
    expect(guarded).toHaveLength(1);
    await act(async () => guarded[0]?.());
    expect(assign).toHaveBeenCalledTimes(1);
    const target = new URL(
      String(assign?.mock.calls[0]?.[0]),
      "https://app.example.test",
    );
    expect(target.pathname).toBe("/org-b/t/7");
    expect(target.searchParams.get("pushNotification")).toBe("41");
    expect(target.hash).toBe("#c-12");
    expect(path).toBe("/hoje");
  });

  test("a page the worker opened for a click marks that notification read and drops the id from the address (Codex r4 on #758)", async () => {
    const api = mount(
      [],
      { enabled: true, subscribed: true, disabled: false },
      "/t/7?pushNotification=41#c-12",
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(path).toBe("/t/7#c-12");
    expect(
      api.writes().find((call) => call.path === "/api/v1/notifications/read")
        ?.body,
    ).toEqual({ ids: ["41"] });
  });
});
