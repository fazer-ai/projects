/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { NOTIFICATION_EVENT_KINDS } from "@/shared/notifications";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi, reply } from "../../utils/fakeApi";

// NOTE: the browser section (fazer-ai/projects#186) keys its choice by the person signed in.
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1" } }),
  useBugReportsEnabled: () => false,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { SettingsNotificationsPage } = await import(
  "@/client/pages/settings/SettingsNotificationsPage"
);

// NOTE: Settings → Notifications of fazer-ai/projects#88: the channels per event, each change saved
// as it is made, the old value back when a save fails.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  operator = false;
  mail = false;
});

// NOTE: the server answers only the kinds this person is offered: a member's, unless `operator`
// (fazer-ai/projects#1251: new bug reports, for an instance operator while the reports are on).
let operator = false;
// NOTE: fazer-ai/projects#1374: whether the server sends email, which is when the screen offers it.
let mail = false;
function prefs() {
  return {
    available: { email: mail },
    channels: Object.fromEntries(
      NOTIFICATION_EVENT_KINDS.filter(
        (kind) => operator || kind !== "bug_report",
      ).map((kind) => [
        kind,
        kind === "bug_report"
          ? { web: true }
          : { web: true, email: kind === "bug_report_update" },
      ]),
    ),
  };
}

function setup({
  fail = false,
  delays = [] as number[],
  failures = [] as number[],
} = {}) {
  let current = prefs();
  let patches = 0;
  const api = installFakeApi({
    "GET /api/v1/me/notification-preferences": () => current,
    "PATCH /api/v1/me/notification-preferences": async (call) => {
      const index = patches++;
      if (fail || failures.includes(index))
        return reply(500, { error: "boom" });
      // NOTE: A server that persists a write only when it answers, so a slow first PATCH lands
      // after a fast second one when both are in flight.
      const delay = delays[index] ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      const body = call.body as {
        channels?: Record<string, { web?: boolean }>;
      };
      current = {
        ...current,
        channels: Object.fromEntries(
          Object.entries(current.channels).map(([kind, value]) => [
            kind,
            { ...value, ...(body.channels?.[kind] ?? {}) },
          ]),
        ),
      };
      return current;
    },
  });
  restore = api.restore;
  const server = () => current;
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MemoryRouter>
          <SettingsNotificationsPage />
        </MemoryRouter>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  return Object.assign(api, { server });
}

describe("SettingsNotificationsPage", () => {
  test("a channel switch saves just that event and channel", async () => {
    const api = setup();
    const toggle = await screen.findByRole("switch", {
      name: "Comments on tasks I follow on the web",
    });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await waitFor(() =>
      expect(api.writes().map((c) => c.body)).toEqual([
        { channels: { comment: { web: false } }, locale: "en" },
      ]),
    );
  });

  // NOTE: fazer-ai/projects#622. Without Web Push on the server (here GET /me/push is not answered,
  // which reads as off), the web is the only channel: one switch per event and nothing else to set,
  // so a control that reaches no channel cannot linger on the page. With it, fazer-ai/projects#705
  // adds the Push column (SettingsNotificationsPush.test.tsx).
  test("offers one switch per event, on the web, and nothing else", async () => {
    setup();
    await screen.findByRole("switch", { name: "Mentions on the web" });
    const names = screen
      .getAllByRole("switch")
      .map((node) => node.getAttribute("aria-label"));
    expect(names.slice(0, NOTIFICATION_EVENT_KINDS.length - 1)).toEqual([
      "Mentions on the web",
      "Assigned to me on the web",
      "Created for me by an agent on the web",
      "Comments on tasks I follow on the web",
      "Reminders on the web",
      "Review requests on the web",
      "A task I follow merged into another on the web",
      "Updates on my reports on the web",
    ]);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(document.querySelector('input[type="time"]')).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1251. The rows are the events the server answers for this person: an
  // operator's includes new bug reports, and its switch saves that kind like any other.
  test("an operator's preferences show new bug reports, and its switch saves that kind", async () => {
    operator = true;
    const api = setup();
    const toggle = await screen.findByRole("switch", {
      name: "New bug reports on the web",
    });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(api.writes().map((c) => c.body)).toEqual([
        { channels: { bug_report: { web: false } }, locale: "en" },
      ]),
    );
  });

  // NOTE: fazer-ai/projects#1377. Every event has a switch of it but new bug reports, which an operator
  // sees.
  test("every event but new bug reports has an email switch, where the server sends email", async () => {
    mail = true;
    operator = true;
    const api = setup();
    const toggle = await screen.findByRole("switch", {
      name: "Updates on my reports by email",
    });
    expect(screen.getAllByRole("switch", { name: / by email$/ })).toHaveLength(
      NOTIFICATION_EVENT_KINDS.length - 1,
    );
    expect(
      screen.queryByRole("switch", { name: "New bug reports by email" }),
    ).toBeNull();
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    await waitFor(() =>
      expect(api.writes().map((c) => c.body)).toEqual([
        { channels: { bug_report_update: { email: false } }, locale: "en" },
      ]),
    );
  });

  test("a member's preferences have no row for new bug reports", async () => {
    setup();
    await screen.findByRole("switch", { name: "Mentions on the web" });
    expect(
      screen.queryByRole("switch", { name: "New bug reports on the web" }),
    ).toBeNull();
  });

  // NOTE: Codex r2 on fazer-ai/projects#92: off then on, quickly. With both PATCHes in flight, the
  // slow "off" persisted after the fast "on" and the preference ended off while the screen showed
  // on. Saves go one at a time, in the order they were made.
  test("quick toggles are saved in order, one at a time, so the server ends where the screen does", async () => {
    const api = setup({ delays: [150, 0] });
    const toggle = await screen.findByRole("switch", {
      name: "Mentions on the web",
    });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "true");
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(api.writes().map((c) => c.body)).toEqual([
      { channels: { mention: { web: false } }, locale: "en" },
      { channels: { mention: { web: true } }, locale: "en" },
    ]);
    expect(api.server().channels.mention?.web).toBe(true);
    expect(
      screen.getByRole("switch", { name: "Mentions on the web" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  // NOTE: Codex r3 on fazer-ai/projects#92: two queued saves that both fail. The second one's
  // snapshot already held the first optimistic change, so restoring it left the screen showing a
  // change the server never took. The screen goes back to what the server last confirmed.
  test("when queued saves all fail, the screen goes back to what the server last confirmed", async () => {
    const api = setup({ fail: true });
    const comment = await screen.findByRole("switch", {
      name: "Comments on tasks I follow on the web",
    });
    const mention = screen.getByRole("switch", {
      name: "Mentions on the web",
    });
    fireEvent.click(comment);
    fireEvent.click(mention);
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect([
      comment.getAttribute("aria-checked"),
      mention.getAttribute("aria-checked"),
    ]).toEqual(["true", "true"]);
  });

  test("a queued save that fails after one that succeeded keeps the one the server took", async () => {
    const api = setup({ failures: [1] });
    const comment = await screen.findByRole("switch", {
      name: "Comments on tasks I follow on the web",
    });
    const mention = screen.getByRole("switch", {
      name: "Mentions on the web",
    });
    fireEvent.click(comment);
    fireEvent.click(mention);
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
    expect([
      comment.getAttribute("aria-checked"),
      mention.getAttribute("aria-checked"),
    ]).toEqual(["false", "true"]);
    expect(api.server().channels.comment?.web).toBe(false);
  });

  test("a failed save puts the switch back and says so", async () => {
    setup({ fail: true });
    const toggle = await screen.findByRole("switch", {
      name: "Mentions on the web",
    });
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(
      await screen.findByText("Could not save the change"),
    ).toBeInTheDocument();
  });
});
