/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  browserNotificationsSupported,
  claimNotification,
  DEFAULT_BROWSER_KINDS,
  markBrowserNotificationsUnsupported,
  readBrowserPrefs,
  writeBrowserPrefs,
} from "@/client/lib/browserNotifications";

// NOTE: fazer-ai/projects#186: the browser-notification choice lives in this browser, per person, and
// falls back to off whenever storage is missing, garbled or refuses.

afterEach(() => {
  localStorage.clear();
});

describe("browser notification preferences", () => {
  test("are off by default, with reminders and mentions as the kinds offered first", () => {
    expect(readBrowserPrefs("1")).toEqual({
      enabled: false,
      kinds: DEFAULT_BROWSER_KINDS,
    });
    expect(DEFAULT_BROWSER_KINDS).toEqual(["reminder", "mention"]);
  });

  test("belong to the person: another account in the same browser starts off", () => {
    expect(writeBrowserPrefs("1", { enabled: true, kinds: ["comment"] })).toBe(
      true,
    );
    expect(readBrowserPrefs("1")).toEqual({
      enabled: true,
      kinds: ["comment"],
    });
    expect(readBrowserPrefs("2").enabled).toBe(false);
  });

  test("garbled storage reads as off, and unknown kinds are dropped", () => {
    localStorage.setItem("projects.browserNotifications.1", "{not json");
    expect(readBrowserPrefs("1").enabled).toBe(false);
    localStorage.setItem(
      "projects.browserNotifications.1",
      JSON.stringify({ enabled: "yes", kinds: ["mention", "agenda", 3] }),
    );
    expect(readBrowserPrefs("1")).toEqual({
      enabled: false,
      kinds: ["mention"],
    });
  });

  // NOTE: a private window or blocked site data: in some browsers even reading `localStorage` throws.
  test("storage that throws reads as off and a write says it was not kept", () => {
    const real = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    try {
      expect(readBrowserPrefs("1").enabled).toBe(false);
      expect(
        writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] }),
      ).toBe(false);
    } finally {
      if (real) Object.defineProperty(window, "localStorage", real);
    }
    expect(readBrowserPrefs("1").enabled).toBe(false);
  });
});

describe("claimNotification", () => {
  test("hands each notification to one claimant only", async () => {
    const answers = await Promise.all([
      claimNotification("41"),
      claimNotification("41"),
      claimNotification("42"),
    ]);
    expect(answers).toEqual([true, false, true]);
    expect(await claimNotification("41")).toBe(false);
  });

  // NOTE: Codex r2 on fazer-ai/projects#189: one check can read 500 notifications, and a second tab
  // working through the same backlog must not find the first claims evicted.
  test("keeps every claim of a backlog larger than one check", async () => {
    const ids = Array.from({ length: 600 }, (_, i) => String(1000 + i));
    for (const id of ids) expect(await claimNotification(id)).toBe(true);
    for (const id of ids) expect(await claimNotification(id)).toBe(false);
  });

  test("a claim that is no longer wanted when its turn comes is not taken", async () => {
    expect(await claimNotification("77", () => false)).toBe(false);
    expect(await claimNotification("77")).toBe(true);
  });
});

// NOTE: Codex r1 on fazer-ai/projects#189: mobile browsers list the API but only deliver through a
// service worker, which this does not have.
describe("browserNotificationsSupported", () => {
  const realUa = Object.getOwnPropertyDescriptor(navigator, "userAgent");
  afterEach(() => {
    if (realUa) Object.defineProperty(navigator, "userAgent", realUa);
    else delete (navigator as { userAgent?: string }).userAgent;
    delete (navigator as { userAgentData?: unknown }).userAgentData;
  });
  const ua = (value: string) =>
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      get: () => value,
    });

  test("a desktop browser with the API is supported", () => {
    (window as { Notification?: unknown }).Notification ??= class {};
    ua("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Chrome/140.0");
    expect(browserNotificationsSupported()).toBe(true);
  });

  test("Android and iOS are not, nor a browser that says it is mobile", () => {
    (window as { Notification?: unknown }).Notification ??= class {};
    ua("Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/140.0 Mobile");
    expect(browserNotificationsSupported()).toBe(false);
    ua("Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)");
    expect(browserNotificationsSupported()).toBe(false);
    ua("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Chrome/140.0");
    Object.defineProperty(navigator, "userAgentData", {
      configurable: true,
      value: { mobile: true },
    });
    expect(browserNotificationsSupported()).toBe(false);
  });

  test("a browser whose constructor threw once stays unsupported", () => {
    (window as { Notification?: unknown }).Notification ??= class {};
    ua("Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Chrome/140.0");
    markBrowserNotificationsUnsupported();
    expect(browserNotificationsSupported()).toBe(false);
  });
});
