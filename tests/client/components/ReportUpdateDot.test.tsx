/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { i18nWrapper } from "@/tests/utils/i18n";
import { setSectionsWidth } from "@/tests/utils/sections-width";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: #524. A report of the person with an update they have not seen puts a dot, with no count, on
// the user menu's trigger, on its "Report a problem" item, on the panel's "See my reports" link and on
// the Settings → Reports tab, each with an accessible label; opening the menu reads it again. The mocks wrap the real modules and answer for
// this file only while its tests run (bun keeps a mocked module for the whole process).
let active = false;
let updates = false;
const refreshes: number[] = [];
const realAuth = await import("@/client/contexts/AuthContext");
const realAuthHook = realAuth.useAuth;
const realEnabledHook = realAuth.useBugReportsEnabled;
await stubModule("@/client/contexts/AuthContext", {
  ...realAuth,
  useBugReportsEnabled: () => (active ? true : realEnabledHook()),
  useAuth: () =>
    active
      ? {
          user: { email: "ana@example.com", name: "Ana" },
          logout: async () => {},
          bugReportsEnabled: true,
        }
      : realAuthHook(),
});
const realUpdates = await import("@/client/lib/myBugReportUpdates");
const realUpdatesHook = realUpdates.useMyBugReportUpdates;
const realRefresh = realUpdates.refreshMyBugReportUpdates;
await stubModule("@/client/lib/myBugReportUpdates", {
  ...realUpdates,
  useMyBugReportUpdates: (enabled: boolean) =>
    active ? enabled && updates : realUpdatesHook(enabled),
  refreshMyBugReportUpdates: () => {
    if (!active) return realRefresh();
    refreshes.push(Date.now());
    return Promise.resolve();
  },
});
const { UserMenu } = await import("@/client/components/UserMenu");
const { BugReportRoot } = await import("@/client/contexts/BugReportContext");
const { ToastProvider } = await import("@/client/components/Toast");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { SettingsLayout } = await import(
  "@/client/pages/settings/SettingsLayout"
);

afterEach(() => {
  cleanup();
  active = false;
  updates = false;
  refreshes.length = 0;
});

function renderMenu() {
  render(
    <ThemeProvider>
      <TooltipPrimitive.Provider>
        <ToastProvider>
          <MemoryRouter initialEntries={["/"]}>
            <BugReportRoot
              account="1"
              enabled
              reporter={{ email: "ana@example.com", name: "Ana" }}
              transport={{
                preview: async () => ({ ok: true as const, value: {} }),
                send: async () => ({
                  ok: true as const,
                  value: { deduplicated: false },
                }),
              }}
            >
              <Routes>
                <Route path="/" element={<UserMenu />} />
                <Route
                  path="/settings/bug-reports"
                  element={<div>MY_REPORTS_MARKER</div>}
                />
              </Routes>
            </BugReportRoot>
          </MemoryRouter>
        </ToastProvider>
      </TooltipPrimitive.Provider>
    </ThemeProvider>,
    { wrapper: i18nWrapper() },
  );
  return screen.getByRole("button", { name: /Ana/ });
}

function open(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
}

test("an unseen update puts a labelled dot on the menu trigger, on Report a problem and on the panel's See my reports", async () => {
  active = true;
  updates = true;
  localStorage.clear();
  const trigger = renderMenu();
  expect(trigger.getAttribute("aria-describedby")).toBeTruthy();
  const description = document.getElementById(
    trigger.getAttribute("aria-describedby") ?? "",
  );
  expect(description?.textContent).toBe("Update in your reports");
  open(trigger);
  // NOTE: opening the menu reads the dot again.
  expect(refreshes).toHaveLength(1);
  // NOTE: one way in from the menu: no separate "My reports" item.
  expect(screen.queryByRole("menuitem", { name: /My reports/ })).toBeNull();
  const item = await screen.findByRole("menuitem", {
    name: /Report a problem/,
  });
  expect(item.textContent).toContain("Update in your reports");
  fireEvent.click(item);
  const panel = await screen.findByRole("dialog", { name: "Report a problem" });
  fireEvent.change(within(panel).getByRole("textbox"), {
    target: { value: "half a report" },
  });
  const link = within(panel).getByRole("button", { name: /See my reports/ });
  expect(link.textContent).toContain("Update in your reports");
  fireEvent.click(link);
  expect(await screen.findByText("MY_REPORTS_MARKER")).toBeTruthy();
  // NOTE: leaving by the link minimizes the panel; the draft is kept and the pill offers it back.
  expect(screen.queryByRole("dialog", { name: "Report a problem" })).toBeNull();
  fireEvent.click(screen.getByText("Report in progress"));
  expect(
    (
      within(
        await screen.findByRole("dialog", { name: "Report a problem" }),
      ).getByRole("textbox") as HTMLTextAreaElement
    ).value,
  ).toBe("half a report");
  localStorage.clear();
});

test("without an unseen update there is no dot and no label anywhere", async () => {
  active = true;
  updates = false;
  const trigger = renderMenu();
  expect(trigger.getAttribute("aria-describedby")).toBeNull();
  open(trigger);
  const item = await screen.findByRole("menuitem", {
    name: /Report a problem/,
  });
  expect(item.textContent).not.toContain("Update in your reports");
  fireEvent.click(item);
  const panel = await screen.findByRole("dialog", { name: "Report a problem" });
  expect(
    within(panel).getByRole("button", { name: /See my reports/ }).textContent,
  ).not.toContain("Update in your reports");
  expect(screen.queryByText("Update in your reports")).toBeNull();
});

// NOTE: fazer-ai/projects#1112. In both layouts of the sections: the column beside the content and
// the list at the root.
test("the Settings → Reports section carries the dot, and only that section, in both layouts", () => {
  for (const [width, path] of [
    [1024, "/settings/profile"],
    [390, "/settings"],
  ] as const) {
    const restoreWidth = setSectionsWidth(width);
    try {
      expectReportsDotOnly(path);
    } finally {
      cleanup();
      restoreWidth();
    }
  }
});

function expectReportsDotOnly(path: string) {
  active = true;
  updates = true;
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/settings" element={<SettingsLayout />}>
          <Route index element={null} />
          <Route path="profile" element={<div>Profile</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
    { wrapper: i18nWrapper() },
  );
  const links = Array.from(
    screen.getByRole("navigation").querySelectorAll("a"),
  );
  const marked = links.filter((a) =>
    a.textContent?.includes("Update in your reports"),
  );
  expect(
    marked.map((a) => a.getAttribute("href")),
    path,
  ).toEqual(["/settings/bug-reports"]);
}
