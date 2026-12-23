import { describe, expect, test } from "bun:test";
import { PASSTHROUGH_SERVICE_WORKER } from "@/api/lib/service-worker";
import { installPushHandlers, PUSH_OPEN_MESSAGE } from "@/client/sw/push";

// NOTE: fazer-ai/projects#705. The worker shows what the server wrote and opens the app on a click.
// Run against a scope of our own, since happy-dom has no service worker: the real worker and the
// passthrough one (which embeds the same function as source) must behave alike.

interface Shown {
  title: string;
  options: NotificationOptions & { data?: Record<string, unknown> };
}

interface FakeWindow {
  url: string;
  focused: boolean;
  messages: unknown[];
  navigated: string[];
  focus(): Promise<FakeWindow>;
  postMessage(message: unknown, transfer?: MessagePort[]): void;
  navigate?: (url: string) => Promise<FakeWindow>;
}

// NOTE: `acks`: the tab has a PushOpener mounted, which answers on the port it was handed.
// `controlled`: the worker controls it, so it can be navigated.
function fakeWindow(
  url: string,
  { acks = true, controlled = true } = {},
): FakeWindow {
  const tab: FakeWindow = {
    url,
    focused: false,
    messages: [],
    navigated: [],
    async focus() {
      this.focused = true;
      return this;
    },
    postMessage(message, transfer) {
      this.messages.push(message);
      if (acks) transfer?.[0]?.postMessage({ handled: true });
    },
  };
  if (controlled) {
    tab.navigate = async (to: string) => {
      tab.navigated.push(to);
      return tab;
    };
  }
  return tab;
}

function fakeScope(windows: FakeWindow[] = []) {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: Shown[] = [];
  const opened: string[] = [];
  const pending: Promise<unknown>[] = [];
  const scope = {
    location: { origin: "https://projects.example.com" },
    addEventListener(type: string, listener: (event: unknown) => void) {
      listeners.set(type, listener);
    },
    registration: {
      async showNotification(title: string, options: Shown["options"]) {
        shown.push({ title, options });
      },
      // NOTE: as in a browser, a tag holds one notification: the last shown under it.
      async getNotifications({ tag }: { tag: string }) {
        return shown
          .filter((each) => each.options.tag === tag)
          .slice(-1)
          .map((each) => each.options);
      },
    },
    clients: {
      async matchAll() {
        return windows;
      },
      async openWindow(url: string) {
        opened.push(url);
        return null;
      },
    },
  };
  const waitUntil = (promise: Promise<unknown>) => pending.push(promise);
  return {
    scope,
    shown,
    opened,
    async push(data: unknown) {
      listeners.get("push")?.({
        data:
          data === undefined
            ? null
            : {
                json: () =>
                  typeof data === "string" ? JSON.parse(data) : data,
              },
        waitUntil,
      });
      await Promise.all(pending);
    },
    async click(data: unknown) {
      let closed = false;
      listeners.get("notificationclick")?.({
        notification: {
          data,
          close: () => {
            closed = true;
          },
        },
        waitUntil,
      });
      await Promise.all(pending);
      return closed;
    },
  };
}

const PAYLOAD = {
  title: "Revisar o contrato",
  body: "Ana mencionou você",
  url: "/t/7#c-12",
  tag: "41",
  notificationId: "41",
};

const installers: Array<[string, (scope: unknown) => void]> = [
  [
    "the real worker",
    (scope) => installPushHandlers(scope as ServiceWorkerGlobalScope),
  ],
  [
    "the passthrough worker",
    (scope) => {
      // NOTE: the worker's own script, run with `self` bound to the fake scope; its install and
      // activate listeners are registered too and never fired.
      new Function("self", "caches", PASSTHROUGH_SERVICE_WORKER)(scope, {});
    },
  ],
];

describe.each(installers)("Web Push in %s", (_name, install) => {
  test("a push is shown with its title, body and tag, and keeps where it leads", async () => {
    const sw = fakeScope();
    install(sw.scope);
    await sw.push(PAYLOAD);
    expect(sw.shown).toHaveLength(1);
    expect(sw.shown[0]?.title).toBe("Revisar o contrato");
    expect(sw.shown[0]?.options).toEqual(
      expect.objectContaining({
        body: "Ana mencionou você",
        tag: "41",
        data: { url: "/t/7#c-12", notificationId: "41" },
      }),
    );
  });

  test("a later event under the tag still on screen alerts again, and the same one delivered twice does not", async () => {
    const sw = fakeScope();
    install(sw.scope);
    const news = { ...PAYLOAD, tag: "bug-report-update-1" };
    await sw.push({ ...news, event: "50" });
    await sw.push({ ...news, event: "50" });
    await sw.push({ ...news, event: "51" });
    await sw.push({ ...news, event: "50" });
    await sw.push({ ...news, tag: "bug-report-update-2", event: "52" });
    expect(sw.shown.map((each) => "renotify" in each.options)).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]);
  });

  test("an event alerts over a notification shown before the events were kept", async () => {
    const sw = fakeScope();
    install(sw.scope);
    const tag = "bug-report-update-1";
    sw.shown.push({ title: "x", options: { tag, data: { url: "/" } } });
    await sw.push({ ...PAYLOAD, tag, event: "51" });
    expect("renotify" in (sw.shown[1]?.options ?? {})).toBe(true);
  });

  test("a push that is not the server's shape is still shown, and an address of another origin leads to the Inbox", async () => {
    const sw = fakeScope();
    install(sw.scope);
    await sw.push(undefined);
    await sw.push({ title: "", url: "https://evil.example/phish", tag: 5 });
    expect(sw.shown.map((each) => each.title)).toEqual([
      "projects",
      "projects",
    ]);
    expect(sw.shown[1]?.options.tag).toBeUndefined();
    expect(sw.shown[1]?.options.data).toEqual({
      url: "/inbox",
      notificationId: null,
    });
  });

  test("a click focuses an open tab of the app and tells it what to open", async () => {
    const other = fakeWindow("https://elsewhere.example/");
    const tab = fakeWindow("https://projects.example.com/hoje");
    const sw = fakeScope([other, tab]);
    install(sw.scope);
    const closed = await sw.click({ url: "/t/7#c-12", notificationId: "41" });
    expect(closed).toBe(true);
    expect(tab.focused).toBe(true);
    expect(tab.messages).toEqual([
      { type: PUSH_OPEN_MESSAGE, url: "/t/7#c-12", notificationId: "41" },
    ]);
    expect(other.focused).toBe(false);
    expect(tab.navigated).toEqual([]);
    expect(sw.opened).toEqual([]);
  });

  test("a tab that does not take the click (signed out, still booting) is sent to the address; one the worker cannot navigate gets a new window", async () => {
    const tab = fakeWindow("https://projects.example.com/login", {
      acks: false,
    });
    const sw = fakeScope([tab]);
    install(sw.scope);
    await sw.click({ url: "/t/7#c-12", notificationId: "41" });
    expect(tab.focused).toBe(true);
    // NOTE: the page loaded for the click has no listener yet: the id rides in the address.
    expect(tab.navigated).toEqual([
      "https://projects.example.com/t/7?pushNotification=41#c-12",
    ]);
    expect(sw.opened).toEqual([]);

    const stranger = fakeWindow("https://projects.example.com/login", {
      acks: false,
      controlled: false,
    });
    const sw2 = fakeScope([stranger]);
    install(sw2.scope);
    await sw2.click({ url: "/t/8", notificationId: null });
    expect(sw2.opened).toEqual(["https://projects.example.com/t/8"]);
  });

  test("with no tab open, a click opens the app at the notification's address", async () => {
    const sw = fakeScope([]);
    install(sw.scope);
    await sw.click({ url: "/t/7#c-12", notificationId: "41" });
    expect(sw.opened).toEqual([
      "https://projects.example.com/t/7?pushNotification=41#c-12",
    ]);
    await sw.click({ url: "//evil.example/x" });
    expect(sw.opened[1]).toBe("https://projects.example.com/inbox");
  });
});
