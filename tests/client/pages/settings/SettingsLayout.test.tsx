/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { SettingsLayout } from "@/client/pages/settings/SettingsLayout";

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/settings" element={<SettingsLayout />}>
          <Route path="*" element={<p>page</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe("SettingsLayout", () => {
  afterEach(() => cleanup());

  test("lists the template's four sections and the project's own pages, in that order", () => {
    renderAt("/settings/profile");
    const nav = screen.getByRole("navigation", { name: /settings sections/i });
    const hrefs = within(nav)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual([
      "/settings/profile",
      "/settings/security",
      "/settings/agents",
      "/settings/organization",
      "/settings/usage",
      "/settings/export-import",
      "/settings/preferences",
      "/settings/notifications",
      "/settings/about",
    ]);
  });

  test("marks the current section", () => {
    renderAt("/settings/agents");
    const nav = screen.getByRole("navigation", { name: /settings sections/i });
    const current = within(nav)
      .getAllByRole("link")
      .filter((link) => link.getAttribute("aria-current") === "page");
    expect(current.map((link) => link.getAttribute("href"))).toEqual([
      "/settings/agents",
    ]);
  });

  // NOTE: fazer-ai/projects#703. The tabs render through the nav the Admin uses too; a tab stays
  // current below its path and on a trailing slash, as the NavLink it replaced matched.
  test("keeps a tab current below its path and on a trailing slash", () => {
    renderAt("/settings/agents/");
    const nav = screen.getByRole("navigation", { name: /settings sections/i });
    expect(
      within(nav)
        .getAllByRole("link")
        .filter((link) => link.getAttribute("aria-current") === "page")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/settings/agents"]);
  });

  // NOTE: review round 1: switching on the viewport (md) put the nav beside the content at a 768px
  // window with the sidebar expanded, leaving the content about 164px wide. The switch reads the
  // width the settings get, through a size container around them.
  test("puts the nav beside the content by the container's width, not the viewport's", () => {
    renderAt("/settings/profile");
    const nav = screen.getByRole("navigation", { name: /settings sections/i });
    expect(nav).toHaveClass("@3xl/settings:flex-col");
    expect(nav.className).not.toMatch(/(^|\s)md:/);
    const row = nav.parentElement as HTMLElement;
    expect(row).toHaveClass("@3xl/settings:flex-row");
    expect(row.className).not.toMatch(/(^|\s)md:/);
    expect(row.parentElement).toHaveClass("@container/settings");
  });
});
