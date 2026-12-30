/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { NOTIFICATION_EVENT_KINDS } from "@/shared/notifications";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../../utils/fakeApi";

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1" } }),
  useBugReportsEnabled: () => false,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { ToastProvider } = await import("@/client/components/Toast");

const { SettingsNotificationsPage } = await import(
  "@/client/pages/settings/SettingsNotificationsPage"
);

// NOTE: fazer-ai/projects#705, Settings → Notifications with Web Push: a Push column per event when
// the server has it, and in "This browser" the switch that subscribes this browser's worker, in place
// of the tab notifications of fazer-ai/projects#186 where push is available.

const ENDPOINT = "https://fcm.googleapis.com/fcm/send/browser-1";
// NOTE: a P-256 public key in base64url, the shape applicationServerKey takes.
const PUBLIC_KEY =
  "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM";

type Restore = () => void;
const restores: Restore[] = [];
afterEach(() => {
  cleanup();
  while (restores.length) restores.pop()?.();
});

function define(target: object, key: string, value: unknown) {
  const had = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    value,
    configurable: true,
    writable: true,
  });
  restores.push(() => {
    if (had) Object.defineProperty(target, key, had);
    else delete (target as Record<string, unknown>)[key];
  });
}

// NOTE: a browser that can take push: a worker registration whose push manager hands out one
// subscription, and a permission the prompt grants (or denies).
function pushBrowser({
  permission = "default" as NotificationPermission,
  answer = "granted" as NotificationPermission,
  subscribed = false,
  userAgent = "Mozilla/5.0 (X11; Linux x86_64) Chrome/140",
} = {}) {
  let current = subscribed ? subscription() : null;
  const subscribeCalls: unknown[] = [];
  function subscription() {
    return {
      endpoint: ENDPOINT,
      toJSON: () => ({
        endpoint: ENDPOINT,
        keys: { p256dh: "BKey", auth: "secret" },
      }),
      unsubscribe: async () => {
        current = null;
        return true;
      },
    };
  }
  const registration = {
    pushManager: {
      getSubscription: async () => current,
      subscribe: async (options: unknown) => {
        subscribeCalls.push(options);
        current = subscription();
        return current;
      },
    },
  };
  const notification = {
    permission,
    requestPermission: async () => {
      notification.permission = answer;
      return answer;
    },
  };
  define(window, "Notification", notification);
  define(window, "PushManager", function PushManager() {});
  define(navigator, "serviceWorker", {
    getRegistration: async () => registration,
    register: async () => registration,
    ready: Promise.resolve(registration),
    addEventListener() {},
    removeEventListener() {},
  });
  define(navigator, "userAgent", userAgent);
  return { subscribeCalls, current: () => current };
}

// NOTE: `putHeld`: the subscription's answer waits for the test, carrying the preferences as they
// were when the server ran it (before any save that lands meanwhile).
function server({
  enabled = true,
  subscribed = false,
  putHeld = null as Promise<void> | null,
  // NOTE: fazer-ai/projects#1419. What the server says of email; undefined, a version that says nothing.
  mail = undefined as boolean | undefined,
  // NOTE: what the person saved for each event before opening the screen.
  saved = {} as { push?: boolean; email?: boolean },
  testResults = [] as unknown[],
} = {}) {
  const available = mail === undefined ? {} : { available: { email: mail } };
  let prefs = {
    ...available,
    channels: Object.fromEntries(
      NOTIFICATION_EVENT_KINDS.map((kind) => [
        kind,
        {
          web: true,
          push: false,
          ...(mail === undefined ? {} : { email: false }),
          ...saved,
        },
      ]),
    ),
  };
  let mine = subscribed;
  const api = installFakeApi({
    "GET /api/v1/me/notification-preferences": () => prefs,
    "PATCH /api/v1/me/notification-preferences": (call) => {
      const body = call.body as {
        channels: Record<string, { web?: boolean; push?: boolean }>;
      };
      prefs = {
        ...available,
        channels: Object.fromEntries(
          Object.entries(prefs.channels).map(([kind, value]) => [
            kind,
            { ...value, ...(body.channels[kind] ?? {}) },
          ]),
        ),
      };
      return prefs;
    },
    "GET /api/v1/me/push": (call) => ({
      enabled,
      publicKey: enabled ? PUBLIC_KEY : null,
      subscribed: mine && call.query.get("endpoint") === ENDPOINT,
      disabled: false,
    }),
    "PUT /api/v1/me/push-subscription": async () => {
      mine = true;
      prefs = {
        channels: {
          ...prefs.channels,
          reminder: { web: true, push: true },
          mention: { web: true, push: true },
        },
      };
      const snapshot = prefs;
      if (putHeld) await putHeld;
      return { subscribed: true, preferences: snapshot };
    },
    "DELETE /api/v1/me/push-subscription": () => {
      mine = false;
      return { subscribed: false };
    },
    "POST /api/v1/me/push/test": () => ({ results: testResults }),
  });
  restores.push(api.restore);
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MemoryRouter>
          <SettingsNotificationsPage />
        </MemoryRouter>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  return api;
}

describe("Settings → Notifications with Web Push", () => {
  test("a Push column per event saves push for that event alone", async () => {
    pushBrowser();
    const api = server();
    const toggle = await screen.findByRole("switch", {
      name: "Comments on tasks I follow by push",
    });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        api
          .writes()
          .filter((call) => call.path.endsWith("notification-preferences"))
          .map((call) => call.body),
      ).toEqual([{ channels: { comment: { push: true } }, locale: "en" }]),
    );
  });

  test("turning push on asks the permission, subscribes the worker with the server's key and shows the events it turned on", async () => {
    const browser = pushBrowser();
    const api = server();
    const enable = await screen.findByRole("switch", {
      name: "Push notifications in this browser",
    });
    expect(enable).toHaveAttribute("aria-checked", "false");
    // NOTE: push replaces the tab notifications here.
    expect(
      screen.queryByRole("switch", { name: "Notify me in this browser" }),
    ).toBeNull();
    fireEvent.click(enable);
    await waitFor(() => expect(enable).toHaveAttribute("aria-checked", "true"));
    expect(browser.subscribeCalls).toHaveLength(1);
    expect(browser.subscribeCalls[0]).toEqual(
      expect.objectContaining({ userVisibleOnly: true }),
    );
    const put = api
      .writes()
      .find((call) => call.path === "/api/v1/me/push-subscription");
    expect(put?.method).toBe("PUT");
    expect(put?.body).toEqual({
      endpoint: ENDPOINT,
      keys: { p256dh: "BKey", auth: "secret" },
    });
    expect(
      screen.getByRole("switch", { name: "Mentions by push" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("switch", { name: "Assigned to me by push" }),
    ).toHaveAttribute("aria-checked", "false");
  });

  test("a channel saved while push is turning on keeps its value: the late answer of the subscription does not undo it (Codex r3 on #758)", async () => {
    pushBrowser();
    let release = () => {};
    const putHeld = new Promise<void>((resolve) => {
      release = resolve;
    });
    server({ putHeld });
    const enable = await screen.findByRole("switch", {
      name: "Push notifications in this browser",
    });
    fireEvent.click(enable);
    const comment = screen.getByRole("switch", {
      name: "Comments on tasks I follow by push",
    });
    await waitFor(() => expect(comment).not.toBeDisabled());
    fireEvent.click(comment);
    await waitFor(() =>
      expect(comment).toHaveAttribute("aria-checked", "true"),
    );
    release();
    await waitFor(() => expect(enable).toHaveAttribute("aria-checked", "true"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      screen.getByRole("switch", {
        name: "Comments on tasks I follow by push",
      }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("switch", { name: "Mentions by push" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  test("a sign-in check answered after push was turned on here leaves the new subscription alone (Codex r3 on #758)", async () => {
    const browser = pushBrowser({ permission: "granted", subscribed: true });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = installFakeApi({
      "GET /api/v1/me/push": async () => {
        await held;
        return {
          enabled: true,
          publicKey: PUBLIC_KEY,
          subscribed: false,
          disabled: false,
        };
      },
      "PUT /api/v1/me/push-subscription": () => ({
        subscribed: true,
        preferences: { channels: {} },
      }),
    });
    restores.push(api.restore);
    const { dropForeignBrowserPushSubscription, subscribeBrowserPush } =
      await import("@/client/lib/push");
    const check = dropForeignBrowserPushSubscription();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await subscribeBrowserPush(PUBLIC_KEY);
    release();
    expect(await check).toBe(false);
    expect(browser.current()).not.toBeNull();
  });

  test("another tab's sign-in check and turning push on here run one after the other, through a lock the tabs share (Codex r4 on #758)", async () => {
    pushBrowser({ subscribed: true });
    // NOTE: a Web Lock as the browser keeps it, one holder at a time for the whole origin.
    let tail = Promise.resolve();
    define(navigator, "locks", {
      request: (_name: string, run: () => Promise<unknown>) => {
        const result = tail.then(run);
        tail = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      },
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const api = installFakeApi({
      "GET /api/v1/me/push": async () => {
        await held;
        order.push("check answered");
        return {
          enabled: true,
          publicKey: PUBLIC_KEY,
          subscribed: false,
          disabled: false,
        };
      },
      "PUT /api/v1/me/push-subscription": () => {
        order.push("subscribed");
        return { subscribed: true, preferences: { channels: {} } };
      },
    });
    restores.push(api.restore);
    const { dropForeignBrowserPushSubscription, subscribeBrowserPush } =
      await import("@/client/lib/push");
    const check = dropForeignBrowserPushSubscription();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // NOTE: the prompt is asked from the click itself, before waiting on the lock, which would lose
    // the user gesture (Codex r5 on #758).
    const notification = window.Notification as unknown as {
      requestPermission: () => Promise<NotificationPermission>;
    };
    const ask = notification.requestPermission;
    notification.requestPermission = () => {
      order.push("permission asked");
      return ask();
    };
    const subscribing = subscribeBrowserPush(PUBLIC_KEY);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["permission asked"]);
    release();
    await Promise.all([check, subscribing]);
    expect(order).toEqual(["permission asked", "check answered", "subscribed"]);
  });

  test("turning push off waits for another tab turning it on, so the browser and the server end up agreeing (Codex r7 on #758)", async () => {
    const browser = pushBrowser({ permission: "granted", subscribed: true });
    let tail = Promise.resolve();
    define(navigator, "locks", {
      request: (_name: string, run: () => Promise<unknown>) => {
        const result = tail.then(run);
        tail = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      },
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order: string[] = [];
    const api = installFakeApi({
      "PUT /api/v1/me/push-subscription": async () => {
        await held;
        order.push("subscribed");
        return { subscribed: true, preferences: { channels: {} } };
      },
      "DELETE /api/v1/me/push-subscription": () => {
        order.push("unsubscribed");
        return { subscribed: false };
      },
    });
    restores.push(api.restore);
    const { subscribeBrowserPush, unsubscribeBrowserPush } = await import(
      "@/client/lib/push"
    );
    const on = subscribeBrowserPush(PUBLIC_KEY);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const off = unsubscribeBrowserPush();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual([]);
    release();
    await Promise.all([on, off]);
    expect(order).toEqual(["subscribed", "unsubscribed"]);
    expect(browser.current()).toBeNull();
  });

  test("on a first visit, turning push on waits for the worker that is still installing (Codex r9 on #758)", async () => {
    const browser = pushBrowser({ permission: "granted" });
    const sw = navigator.serviceWorker as unknown as {
      getRegistration: () => Promise<unknown>;
      ready: Promise<unknown>;
    };
    const active = await sw.getRegistration();
    let activate = () => {};
    // NOTE: the registration exists, its worker is not active yet; `ready` settles once it is.
    define(navigator, "serviceWorker", {
      ...sw,
      getRegistration: async () => ({
        pushManager: {
          getSubscription: async () => null,
          subscribe: async () => {
            throw new DOMException("no active worker", "InvalidStateError");
          },
        },
      }),
      ready: new Promise((resolve) => {
        activate = () => resolve({ ...(active as object), active: {} });
      }),
    });
    const api = installFakeApi({
      "PUT /api/v1/me/push-subscription": () => ({
        subscribed: true,
        preferences: { channels: {} },
      }),
    });
    restores.push(api.restore);
    const { subscribeBrowserPush } = await import("@/client/lib/push");
    const on = subscribeBrowserPush(PUBLIC_KEY);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(browser.subscribeCalls).toHaveLength(0);
    activate();
    await on;
    expect(browser.subscribeCalls).toHaveLength(1);
  });

  test("a logout while push is being turned on leaves no subscription behind, here or on the server (Codex r12 on #758)", async () => {
    const browser = pushBrowser({ permission: "granted" });
    let tail = Promise.resolve();
    define(navigator, "locks", {
      request: (_name: string, run: () => Promise<unknown>) => {
        const result = tail.then(run);
        tail = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      },
    });
    // NOTE: the worker's subscribe is slow; the logout lands while it runs.
    const sw = navigator.serviceWorker as unknown as {
      getRegistration: () => Promise<{
        pushManager: {
          getSubscription: () => Promise<unknown>;
          subscribe: (options: unknown) => Promise<unknown>;
        };
        active?: unknown;
      }>;
    };
    const registration = await sw.getRegistration();
    const realSubscribe = registration.pushManager.subscribe;
    let release = () => {};
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    registration.pushManager.subscribe = async (options) => {
      await slow;
      return realSubscribe(options);
    };
    registration.active = {};
    const api = installFakeApi({
      "PUT /api/v1/me/push-subscription": () => ({
        subscribed: true,
        preferences: { channels: {} },
      }),
    });
    restores.push(api.restore);
    const {
      subscribeBrowserPush,
      dropBrowserPushSubscriptionForLogout,
      PushOptInCancelledError,
    } = await import("@/client/lib/push");
    const on = subscribeBrowserPush(PUBLIC_KEY).catch((error) => error);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const out = dropBrowserPushSubscriptionForLogout();
    release();
    expect(await on).toBeInstanceOf(PushOptInCancelledError);
    await out;
    expect(browser.current()).toBeNull();
    expect(
      api.writes().some((call) => call.path === "/api/v1/me/push-subscription"),
    ).toBe(false);
  });

  test("a denied prompt subscribes nothing and says how to undo it", async () => {
    const browser = pushBrowser({ answer: "denied" });
    const api = server();
    const enable = await screen.findByRole("switch", {
      name: "Push notifications in this browser",
    });
    fireEvent.click(enable);
    await screen.findByText(/blocked for this site/);
    expect(enable).toHaveAttribute("aria-checked", "false");
    expect(browser.subscribeCalls).toHaveLength(0);
    expect(
      api.writes().some((call) => call.path.includes("push-subscription")),
    ).toBe(false);
  });

  test("turning push off removes this browser's subscription", async () => {
    const browser = pushBrowser({ permission: "granted", subscribed: true });
    const api = server({ subscribed: true });
    const enable = await screen.findByRole("switch", {
      name: "Push notifications in this browser",
    });
    await waitFor(() => expect(enable).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(enable);
    await waitFor(() =>
      expect(enable).toHaveAttribute("aria-checked", "false"),
    );
    const del = api
      .writes()
      .find((call) => call.path === "/api/v1/me/push-subscription");
    expect(del?.method).toBe("DELETE");
    expect(del?.body).toEqual({ endpoint: ENDPOINT });
    expect(browser.current()).toBeNull();
  });

  test("on an iPhone outside the installed app the switch is off and says why", async () => {
    pushBrowser({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
    });
    server();
    const enable = await screen.findByRole("switch", {
      name: "Push notifications in this browser",
    });
    expect(enable).toBeDisabled();
    expect(screen.getByText(/Home Screen/)).toBeInTheDocument();
  });

  test("without Web Push on the server the Push column is disabled, the note says so and the tab notifications stay", async () => {
    pushBrowser();
    server({ enabled: false, saved: { push: true } });
    await screen.findByRole("switch", { name: "Notify me in this browser" });
    const mentions = screen.getByRole("switch", { name: "Mentions by push" });
    expect(mentions).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(mentions);
    expect(mentions).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("note")).toHaveTextContent(
      "Push notifications are turned off on this instance.",
    );
    expect(
      screen.queryByRole("switch", { name: "Mentions by email" }),
    ).toBeNull();
    expect(
      screen.queryByRole("switch", {
        name: "Push notifications in this browser",
      }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Send test/ })).toBeNull();
  });

  test("one note names both channels when the server has neither, and there is none when it has both", async () => {
    pushBrowser();
    server({ enabled: false, mail: false });
    expect(await screen.findByRole("note")).toHaveTextContent(
      "Push notifications and email are turned off on this instance.",
    );
    cleanup();
    server({ mail: true });
    const mentions = await screen.findByRole("switch", {
      name: "Mentions by push",
    });
    expect(mentions).not.toHaveAttribute("aria-disabled");
    expect(
      screen.getByRole("switch", { name: "Mentions by email" }),
    ).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByRole("note")).toBeNull();
  });

  // NOTE: up to v1.41.0 the server answers an email choice and nothing about having email.
  test("a server that does not say whether it sends email gets no Email column and no note", async () => {
    pushBrowser();
    server({ saved: { email: true } });
    await screen.findByRole("switch", { name: "Mentions by push" });
    expect(
      screen.queryByRole("switch", { name: "Mentions by email" }),
    ).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1129. The test separates "the server did not send" from "the device did
  // not show it": each browser of the person, named, with what its push service answered.
  test("the test push sends this browser's endpoint and shows what each push service answered", async () => {
    pushBrowser({ permission: "granted", subscribed: true });
    const api = server({
      subscribed: true,
      testResults: [
        {
          outcome: "sent",
          status: 201,
          userAgent: "Mozilla/5.0 (Macintosh; Mac OS X 14_0) Chrome/131.0",
          thisBrowser: true,
        },
        {
          outcome: "gone",
          status: 410,
          userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0",
          thisBrowser: false,
        },
        {
          outcome: "failed",
          status: null,
          userAgent: null,
          thisBrowser: false,
        },
        { outcome: "failed", status: 500, userAgent: null, thisBrowser: false },
        {
          outcome: "disabled",
          status: 403,
          userAgent: "SomeEmbeddedWebView/1.0",
          thisBrowser: false,
        },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: /Send test/ }));
    const list = await screen.findByRole("status", { name: "Test results" });
    const call = api
      .writes()
      .find((each) => each.path === "/api/v1/me/push/test");
    expect(call?.method).toBe("POST");
    expect(call?.body).toEqual({ endpoint: ENDPOINT });
    const rows = [...list.querySelectorAll("li")].map((li) => li.textContent);
    expect(rows).toEqual([
      expect.stringMatching(
        /^Chrome 131 · macOS \(this browser\)Accepted by the push service \(201\)/,
      ),
      expect.stringMatching(
        /^Firefox 133 · LinuxThe push service says this browser dropped the subscription \(410\)/,
      ),
      "A browserThe push service did not answer.",
      "A browserThe push service refused the push (500).",
      "A browserThe push service refused the push (403). Push stopped in this browser after several failures in a row. Turn it on again there to resume.",
    ]);
  });

  test("a test push with no browser on push says so, until push is turned on here", async () => {
    pushBrowser();
    server();
    fireEvent.click(await screen.findByRole("button", { name: /Send test/ }));
    // NOTE: fazer-ai/projects#1343 (Codex r4 on #1344). An empty state, still the test's answer.
    const state = expectEmptyState(
      await screen.findByText("No browser of yours has push on"),
    );
    expect(state.textContent).toContain(
      "Turn it on in a browser and try again.",
    );
    expect(state.closest('[role="status"]')).not.toBeNull();
    const enable = screen.getByRole("switch", {
      name: "Push notifications in this browser",
    });
    fireEvent.click(enable);
    await waitFor(() => expect(enable).toHaveAttribute("aria-checked", "true"));
    expect(screen.queryByText(/No browser of yours has push on/)).toBeNull();
  });
});
