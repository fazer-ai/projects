/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { setSectionsWidth } from "@/tests/utils/sections-width";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: the switch of the reports and the dot of their section, answered by this file only.
let bugReportsEnabled = false;
let updates = false;
await stubModule("@/client/contexts/AuthContext", {
  useBugReportsEnabled: () => bugReportsEnabled,
});
await stubModule("@/client/lib/myBugReportUpdates", {
  useMyBugReportUpdates: () => updates,
});
const { SettingsLayout } = await import(
  "@/client/pages/settings/SettingsLayout"
);

// NOTE: fazer-ai/projects#1112, wide unless a test says otherwise: the column of sections beside the
// content.
let restoreWidth = () => {};
beforeEach(() => {
  restoreWidth = setSectionsWidth(1024);
});

afterEach(() => {
  cleanup();
  restoreWidth();
  bugReportsEnabled = false;
  updates = false;
});

function narrow() {
  restoreWidth();
  restoreWidth = setSectionsWidth(390);
}

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

function renderAt(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/settings"
          element={
            <>
              <SettingsLayout />
              <Where />
            </>
          }
        >
          <Route index element={null} />
          <Route path="*" element={<p>page</p>} />
          <Route path="profile" element={<p>Profile section</p>} />
          <Route path="security" element={<p>Security section</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  const nav = screen.queryByRole("navigation", { name: "Settings sections" });
  return Array.from(nav?.querySelectorAll("a") ?? []);
}

const hrefs = (links: HTMLAnchorElement[]) =>
  links.map((a) => a.getAttribute("href"));
const current = (links: HTMLAnchorElement[]) =>
  hrefs(links.filter((a) => a.getAttribute("aria-current") === "page"));

const EVERY_SECTION = [
  "/settings/profile",
  "/settings/security",
  "/settings/preferences",
  "/settings/notifications",
  "/settings/organization",
  "/settings/usage",
  "/settings/export-import",
  "/settings/agents",
  "/settings/webhooks",
  "/settings/bug-reports",
  "/settings/about",
];

describe("SettingsLayout", () => {
  test("wide, the column lists the sections in four named groups, and only the one on screen is current", () => {
    bugReportsEnabled = true;
    const links = renderAt("/settings/agents");
    expect(hrefs(links)).toEqual(EVERY_SECTION);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(nav.hasAttribute("data-section-rail")).toBe(true);
    expect(
      Array.from(nav.querySelectorAll(":scope > div > p")).map(
        (p) => p.textContent,
      ),
    ).toEqual(["Account", "Preferences", "Organization", "Tools"]);
    expect(current(links)).toEqual(["/settings/agents"]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Settings",
    );
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  test("wide, the root opens Profile", () => {
    const links = renderAt("/settings");
    expect(screen.getByTestId("where").textContent).toBe("/settings/profile");
    expect(screen.getByText("Profile section")).toBeTruthy();
    expect(current(links)).toEqual(["/settings/profile"]);
  });

  // NOTE: fazer-ai/projects#703. A section stays current below its path, on a trailing slash and in
  // another letter case, as the router matched it, and the Reports section keeps its dot.
  test("a section stays current below its path and however the router matched it, and only Reports carries the dot", () => {
    bugReportsEnabled = true;
    updates = true;
    for (const path of [
      "/settings/agents/",
      "/settings/Agents",
      "/settings/agents/x",
    ]) {
      const links = renderAt(path);
      expect(current(links), path).toEqual(["/settings/agents"]);
      const marked = links.filter((a) =>
        a.textContent?.includes("Update in your reports"),
      );
      expect(hrefs(marked)).toEqual(["/settings/bug-reports"]);
      cleanup();
    }
  });

  test("shows the Reports section only with bug reports on", () => {
    bugReportsEnabled = false;
    expect(hrefs(renderAt("/settings/profile"))).toEqual(
      EVERY_SECTION.filter((href) => href !== "/settings/bug-reports"),
    );
  });

  test("narrow, the root is the list of sections in a card per group, and opens none", () => {
    narrow();
    bugReportsEnabled = true;
    const links = renderAt("/settings");
    expect(screen.getByTestId("where").textContent).toBe("/settings");
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(nav.hasAttribute("data-section-index")).toBe(true);
    expect(
      Array.from(nav.querySelectorAll("h2")).map((h) => h.textContent),
    ).toEqual(["Account", "Preferences", "Organization", "Tools"]);
    expect(nav.querySelectorAll("ul")).toHaveLength(4);
    expect(hrefs(links)).toEqual(EVERY_SECTION);
    expect(links[0]?.textContent).toBe("Profile");
    expect(screen.queryByText("Profile section")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Settings",
    );
  });

  test("the root is the root however the router matched its address", () => {
    narrow();
    for (const path of ["/settings/", "/Settings"]) {
      renderAt(path);
      expect(
        screen
          .getByRole("navigation", { name: "Settings sections" })
          .hasAttribute("data-section-index"),
        path,
      ).toBe(true);
      expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
      cleanup();
    }
  });

  test("narrow, a section opens alone under the way back to Settings, with its name as the title", () => {
    narrow();
    const links = renderAt("/settings/security");
    expect(links).toHaveLength(0);
    const back = screen.getByRole("link", { name: "Settings" });
    expect(back.getAttribute("href")).toBe("/settings");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Security",
    );
    expect(screen.getByText("Security section")).toBeTruthy();
  });
});
