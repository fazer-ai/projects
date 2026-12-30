/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#186: browser notifications are off until the person turns them on, the
// permission is asked only from that click, a denial or a browser without the API is shown and leaves
// it off, and the choice is kept in this browser for this person.

let userId = "1";
let role = "USER";
let bugReports = false;
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: userId, role } }),
  useBugReportsEnabled: () => bugReports,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const {
  markBrowserNotificationsUnsupported,
  readBrowserPrefs,
  writeBrowserPrefs,
} = await import("@/client/lib/browserNotifications");

const { BrowserNotificationsSection } = await import(
  "@/client/pages/settings/BrowserNotificationsSection"
);

let permission: NotificationPermission = "default";
let answer: NotificationPermission = "granted";
let asked = 0;
const realNotification = Object.getOwnPropertyDescriptor(
  window,
  "Notification",
);

function install(supported = true) {
  if (!supported) {
    delete (window as { Notification?: unknown }).Notification;
    return;
  }
  Object.defineProperty(window, "Notification", {
    configurable: true,
    writable: true,
    value: {
      get permission() {
        return permission;
      },
      requestPermission: async () => {
        asked++;
        permission = answer;
        return answer;
      },
    },
  });
}

beforeEach(() => {
  permission = "default";
  answer = "granted";
  asked = 0;
  userId = "1";
  role = "USER";
  bugReports = false;
  install();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  if (realNotification) {
    Object.defineProperty(window, "Notification", realNotification);
  } else {
    delete (window as { Notification?: unknown }).Notification;
  }
});

const label = (kind: string) =>
  ({
    mention: "Mentions",
    assignment: "Assigned to me",
    agent_created: "Created for me by an agent",
    comment: "Comments on tasks I follow",
    reminder: "Reminders",
    bug_report: "New bug reports",
  })[kind] ?? kind;

const renderSection = () =>
  render(<BrowserNotificationsSection kindLabel={label} />);
const main = () =>
  screen.getByRole("switch", { name: "Notify me in this browser" });
const kind = (name: string) =>
  screen.getByRole("switch", { name: `${name} in this browser` });

describe("BrowserNotificationsSection", () => {
  test("off by default, and nothing is asked on load", () => {
    renderSection();
    expect(main()).toHaveAttribute("aria-checked", "false");
    expect(kind("Reminders")).toBeDisabled();
    expect(asked).toBe(0);
  });

  test("turning it on asks for permission from the click and, once granted, keeps it with reminders and mentions", async () => {
    renderSection();
    await act(async () => {
      fireEvent.click(main());
    });
    expect(asked).toBe(1);
    await waitFor(() => expect(main()).toHaveAttribute("aria-checked", "true"));
    expect(readBrowserPrefs("1")).toEqual({
      enabled: true,
      kinds: ["reminder", "mention"],
    });
    expect(kind("Reminders")).toHaveAttribute("aria-checked", "true");
    expect(kind("Mentions")).toHaveAttribute("aria-checked", "true");
    expect(kind("Comments on tasks I follow")).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  test("a denial leaves it off, says why, and is not asked again", async () => {
    answer = "denied";
    renderSection();
    await act(async () => {
      fireEvent.click(main());
    });
    expect(asked).toBe(1);
    expect(main()).toHaveAttribute("aria-checked", "false");
    expect(main()).toBeDisabled();
    expect(
      screen.getByText(/Notifications are blocked for this site/),
    ).toBeInTheDocument();
    expect(readBrowserPrefs("1").enabled).toBe(false);
  });

  test("a choice kept as on reads off once the browser's permission was taken back", () => {
    writeBrowserPrefs("1", { enabled: true, kinds: ["mention"] });
    permission = "denied";
    renderSection();
    expect(main()).toHaveAttribute("aria-checked", "false");
    expect(kind("Mentions")).toBeDisabled();
  });

  // NOTE: Codex r2 on fazer-ai/projects#189: the permission is read live, not once.
  test("a permission granted elsewhere, or a browser found unsupported, reaches the screen without a reload", async () => {
    permission = "denied";
    renderSection();
    expect(main()).toBeDisabled();
    permission = "granted";
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(main()).not.toBeDisabled());
    act(() => {
      markBrowserNotificationsUnsupported();
    });
    await waitFor(() => expect(main()).toBeDisabled());
    expect(
      screen.getByText("This browser does not support notifications."),
    ).toBeInTheDocument();
  });

  test("a browser without the API shows it unavailable", () => {
    install(false);
    renderSection();
    expect(main()).toBeDisabled();
    expect(
      screen.getByText("This browser does not support notifications."),
    ).toBeInTheDocument();
  });

  test("a mobile browser, which lists the API but cannot show these, is shown unavailable", () => {
    const realUa = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      get: () => "Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/140.0 Mobile",
    });
    try {
      renderSection();
      expect(main()).toBeDisabled();
      expect(
        screen.getByText("This browser does not support notifications."),
      ).toBeInTheDocument();
    } finally {
      if (realUa) Object.defineProperty(navigator, "userAgent", realUa);
      else delete (navigator as { userAgent?: string }).userAgent;
    }
  });

  test("a kind switch adds or removes that kind; turning it off keeps the kinds for next time", async () => {
    permission = "granted";
    renderSection();
    await act(async () => {
      fireEvent.click(main());
    });
    expect(asked).toBe(0);
    await act(async () => {
      fireEvent.click(kind("Comments on tasks I follow"));
    });
    await act(async () => {
      fireEvent.click(kind("Reminders"));
    });
    expect(readBrowserPrefs("1").kinds).toEqual(["mention", "comment"]);
    await act(async () => {
      fireEvent.click(main());
    });
    expect(readBrowserPrefs("1")).toEqual({
      enabled: false,
      kinds: ["mention", "comment"],
    });
  });

  // NOTE: fazer-ai/projects#1251. A new bug report reaches only an instance operator, and only while
  // the reports are on: nobody else is offered its switch.
  test("only an operator is offered new bug reports, and only while the reports are on", () => {
    const offered = () =>
      screen.queryByRole("switch", { name: "New bug reports in this browser" });
    renderSection();
    expect(offered()).toBeNull();
    cleanup();
    role = "ADMIN";
    renderSection();
    expect(offered()).toBeNull();
    cleanup();
    bugReports = true;
    renderSection();
    expect(offered()).not.toBeNull();
    cleanup();
    role = "USER";
    renderSection();
    expect(offered()).toBeNull();
  });

  test("the choice survives a remount and belongs to the person signed in", async () => {
    permission = "granted";
    const { unmount } = renderSection();
    await act(async () => {
      fireEvent.click(main());
    });
    unmount();
    renderSection();
    expect(main()).toHaveAttribute("aria-checked", "true");
    cleanup();
    userId = "2";
    renderSection();
    expect(main()).toHaveAttribute("aria-checked", "false");
  });
});
