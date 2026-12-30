/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import {
  createRoutesFromChildren,
  MemoryRouter,
  Route,
  Routes,
  useLocation,
} from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { setSectionsWidth } from "@/tests/utils/sections-width";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());
// NOTE: fazer-ai/projects#985. The role in the organization the page is in; unknown (outside the
// provider) by default, as the other tests here render.
let organizationRole: string | null | undefined;
let sessionReads = 0;
let bugReportsEnabled = false;
await stubModule("@/client/contexts/AuthContext", {
  useOrganizationRole: () => organizationRole,
  useAuthRefresh: () => refreshSession,
  useBugReportsEnabled: () => bugReportsEnabled,
});
const refreshSession = async () => {
  sessionReads += 1;
};
// NOTE: the pending-accounts count is one copy per process, so a file that ran before this one in the
// same shard (AdminUsersPage) would leave the Users link on its pending tab. These tests set it, and
// the reports still in New, themselves, and make no request for either.
let pendingUsers = 0;
await stubModule("@/client/lib/adminPendingUsers", {
  useAdminPendingUsers: () => pendingUsers,
});
let newReports = 0;
await stubModule("@/client/lib/adminBugReportSummary", {
  useAdminBugReportSummary: (enabled: boolean) =>
    enabled ? { new: newReports, newReplies: 0 } : null,
});

const { DrawnBehindPanelContext } = await import("@/client/lib/unsavedGuard");

const { AdminLayout } = await import("@/client/pages/admin/AdminLayout");
const { appRoutes } = await import("@/client/routes");

// NOTE: fazer-ai/projects#1112, wide unless a test says otherwise: the column of sections beside
// the content.
let restoreWidth = () => {};
beforeEach(() => {
  restoreWidth = setSectionsWidth(1024);
});

afterEach(() => {
  cleanup();
  restoreWidth();
  organizationRole = undefined;
  bugReportsEnabled = false;
  pendingUsers = 0;
  newReports = 0;
});

function narrow() {
  restoreWidth();
  restoreWidth = setSectionsWidth(390);
}

function Where() {
  const location = useLocation();
  return (
    <output data-testid="where">{location.pathname + location.search}</output>
  );
}

function renderAt(path: string, behindPanel?: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <DrawnBehindPanelContext.Provider value={behindPanel}>
        <Routes>
          <Route
            path="/admin"
            element={
              <>
                <AdminLayout />
                <Where />
              </>
            }
          >
            <Route index element={null} />
            <Route path="users" element={<p>Users section</p>} />
            <Route path="*" element={<p>section</p>} />
          </Route>
        </Routes>
      </DrawnBehindPanelContext.Provider>
    </MemoryRouter>,
  );
}

function adminNav() {
  return screen.getByRole("navigation", { name: "Admin sections" });
}

const hrefsIn = (nav: HTMLElement) =>
  within(nav)
    .getAllByRole("link")
    .map((link) => link.getAttribute("href"));
const currentIn = (nav: HTMLElement) =>
  within(nav)
    .getAllByRole("link")
    .filter((link) => link.getAttribute("aria-current") === "page")
    .map((link) => link.getAttribute("href"));

const EVERY_SECTION = [
  "/admin/users",
  "/admin/organizations",
  "/admin/agents",
  "/admin/bug-reports",
  "/admin/bug-reports/destinations",
  "/admin/mcp-clients",
  "/admin/limits",
  "/admin/deletions",
];

// NOTE: fazer-ai/projects#703. The Admin was one page about 9,000 px tall with every section
// stacked; each section now has its own route, listed by one nav that Settings shares.
describe("AdminLayout", () => {
  // NOTE: fazer-ai/docs#49. Whoever runs the instance finds install, update and backup in the
  // self-hosted guide, linked at the top of the Admin, outside the sections' nav.
  test("links the self-hosted guide in a new tab, outside the sections' nav", () => {
    renderAt("/admin/organizations");
    const guide = screen.getByRole("link", { name: /self-hosted/i });
    expect(guide.getAttribute("href")).toBe(
      "https://docs.fazer.ai/en/docs/projects/self-hosted",
    );
    expect(guide.getAttribute("target")).toBe("_blank");
    expect(adminNav().contains(guide)).toBe(false);
    // NOTE: PR#1119 r2. The Cloud's Admin shows the same header, and the guide is about running Free
    // or Pro on one's own server, so the line says so.
    expect(guide.parentElement?.textContent).toContain("Free or Pro");
  });

  test("wide, the sections in three named groups, each linked to its own route, only the one on screen current", () => {
    bugReportsEnabled = true;
    renderAt("/admin/bug-reports/destinations");
    const nav = adminNav();
    expect(nav.hasAttribute("data-section-rail")).toBe(true);
    expect(hrefsIn(nav)).toEqual(EVERY_SECTION);
    expect(
      Array.from(nav.querySelectorAll(":scope > div > p")).map(
        (p) => p.textContent,
      ),
    ).toEqual(["Accounts", "Reported problems", "Instance"]);
    // NOTE: the inbox is a prefix of the destinations; only the exact section is current.
    expect(currentIn(nav)).toEqual(["/admin/bug-reports/destinations"]);
    // NOTE: no select, no tabs, no row of short labels: every link reads its whole label.
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(
      within(nav).getByRole("link", { name: "Scheduled deletions" }),
    ).toBeTruthy();
  });

  test("wide, the root opens the users", () => {
    renderAt("/admin");
    expect(screen.getByTestId("where").textContent).toBe("/admin/users");
    expect(screen.getByText("Users section")).toBeTruthy();
    expect(currentIn(adminNav())).toEqual(["/admin/users"]);
  });

  test("narrow, the root lists the sections in a card per group, and opens none", () => {
    narrow();
    bugReportsEnabled = true;
    renderAt("/admin");
    expect(screen.getByTestId("where").textContent).toBe("/admin");
    const nav = adminNav();
    expect(nav.hasAttribute("data-section-index")).toBe(true);
    expect(
      Array.from(nav.querySelectorAll("h2")).map((h) => h.textContent),
    ).toEqual(["Accounts", "Reported problems", "Instance"]);
    expect(nav.querySelectorAll("ul")).toHaveLength(3);
    expect(hrefsIn(nav)).toEqual(EVERY_SECTION);
    expect(screen.queryByText("Users section")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Admin Panel",
    );
  });

  test("narrow, a section opens alone under the way back to the panel, with its name as the title", () => {
    narrow();
    renderAt("/admin/limits");
    expect(
      screen.queryByRole("navigation", { name: "Admin sections" }),
    ).toBeNull();
    const back = screen.getByRole("link", { name: "Admin Panel" });
    expect(back.getAttribute("href")).toBe("/admin");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Limits",
    );
    expect(screen.getByText("section")).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#1032 and #654. The accounts waiting for verification and the reports still
  // in New are counted beside their section's name in both layouts, the digits hidden and said once
  // in words, and the users' link opens their pending tab while one waits.
  test("counts beside the name in both layouts, and the users link to their pending tab while one waits", () => {
    bugReportsEnabled = true;
    pendingUsers = 2;
    newReports = 3;
    for (const [layout, path] of [
      ["wide", "/admin/limits"],
      ["narrow", "/admin"],
    ] as const) {
      if (layout === "narrow") narrow();
      renderAt(path);
      const nav = adminNav();
      const users = within(nav).getByRole("link", { name: /Users/ });
      expect(users.getAttribute("href"), layout).toBe(
        "/admin/users?status=pending",
      );
      const counts = Array.from(
        nav.querySelectorAll("[data-section-count] [aria-hidden]"),
      ).map((count) => [
        count.closest("a")?.getAttribute("data-section-to"),
        count.textContent,
      ]);
      expect(counts, layout).toEqual([
        ["/admin/users", "2"],
        ["/admin/bug-reports", "3"],
      ]);
      expect(
        screen.getAllByText("2 accounts waiting for verification"),
      ).toHaveLength(1);
      expect(screen.getAllByText("3 new reports")).toHaveLength(1);
      cleanup();
    }
  });

  test("no count when nothing waits, and no report sections when reports are off", () => {
    renderAt("/admin/limits");
    const nav = adminNav();
    expect(nav.querySelector("[data-section-count]")).toBeNull();
    expect(
      within(nav).getByRole("link", { name: "Users" }).getAttribute("href"),
    ).toBe("/admin/users");
    expect(hrefsIn(nav)).toEqual(
      EVERY_SECTION.filter((href) => !href.startsWith("/admin/bug-reports")),
    );
    // NOTE: the reports' group leaves with its sections, and no empty name stays behind.
    expect(
      Array.from(nav.querySelectorAll(":scope > div > p")).map(
        (p) => p.textContent,
      ),
    ).toEqual(["Accounts", "Instance"]);
  });

  // NOTE: /admin was the users before its root became the list of sections: an address of theirs
  // with a query still opens them, on a phone too.
  test("an old address of the users with a query still opens them, on any width", () => {
    for (const layout of ["wide", "narrow"] as const) {
      if (layout === "narrow") narrow();
      renderAt("/admin?status=pending");
      expect(screen.getByTestId("where").textContent, layout).toBe(
        "/admin/users?status=pending",
      );
      expect(screen.getByText("Users section")).toBeTruthy();
      cleanup();
    }
  });

  // NOTE: Codex r2 on #1265. A task opened from the old address keeps it behind its panel: redirecting
  // it there would replace the task's entry and close the panel.
  test("the old address of the users drawn behind a task panel is left as it is", () => {
    renderAt("/admin?status=pending", "task-entry");
    expect(screen.getByTestId("where").textContent).toBe(
      "/admin?status=pending",
    );
  });

  // NOTE: fazer-ai/projects#985 (PR#986 r15). "Agents and keys" reads the organization the page is in
  // with its admin scope: an operator who is only a member there gets no link to a section that has
  // nothing to show them, and an owner or admin keeps it.
  test("hides Agents and keys from a member of the organization, and only that link", () => {
    const hrefsAs = (role: string | null | undefined) => {
      organizationRole = role;
      renderAt("/admin/limits");
      const hrefs = within(adminNav())
        .getAllByRole("link")
        .map((link) => link.getAttribute("href"));
      cleanup();
      return hrefs;
    };
    const every = hrefsAs(undefined);
    expect(every).toContain("/admin/agents");
    expect(hrefsAs("member")).toEqual(
      every.filter((href) => href !== "/admin/agents"),
    );
    expect(hrefsAs("owner")).toEqual(every);
    expect(hrefsAs("admin")).toEqual(every);
    // NOTE: Codex r2 on #996. A role not read yet (a sign-in whose read is on its way or failed) is no
    // member: the link stays and the server decides.
    expect(hrefsAs(null)).toEqual(every);
  });

  // NOTE: Codex r1 on #1265. A member who opens Agents and keys from a bookmark has no link to it, and
  // the section is still the one on screen: its name is the title, not the panel's.
  test("a section left out of the links still names its own page on a narrow screen", () => {
    organizationRole = "member";
    narrow();
    renderAt("/admin/agents");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Agents and keys",
    );
    organizationRole = undefined;
  });

  // NOTE: Codex r7 and r16 on #996. A role changed while the tab was open (an operator made admin
  // there) is read again on entering the Admin, once, and again on entering another of its sections
  // (Back to Agents and keys after the promotion), not on a render that stays in one.
  test("reads the session again on entering the Admin and each section", () => {
    sessionReads = 0;
    renderAt("/admin/limits");
    expect(sessionReads).toBe(1);
    const nav = adminNav();
    fireEvent.click(within(nav).getAllByRole("link")[1] as HTMLElement);
    expect(sessionReads).toBe(2);
    fireEvent.click(within(nav).getAllByRole("link")[1] as HTMLElement);
    expect(sessionReads).toBe(2);
  });

  // NOTE: a section is lit on its own path only, as the router matched it: a trailing slash or
  // another letter case still name it.
  test("marks the section on screen, with a trailing slash or another case too", () => {
    for (const path of ["/admin/limits", "/admin/limits/", "/admin/Limits"]) {
      renderAt(path);
      expect(
        within(adminNav())
          .getAllByRole("link")
          .filter((link) => link.getAttribute("aria-current") === "page")
          .map((link) => link.getAttribute("href")),
        path,
      ).toEqual(["/admin/limits"]);
      cleanup();
    }
  });
});

type RouteNode = { path?: string; index?: boolean; children?: RouteNode[] };

describe("the Admin's routes", () => {
  const admin = (createRoutesFromChildren(appRoutes) as RouteNode[]).find(
    (route) => route.path === "/admin",
  );

  // NOTE: fazer-ai/projects#1112. /admin itself is the panel, whose layout opens the users or lists
  // the sections by its width, and the users are a section with a route of their own.
  test("each section is a child route of /admin, and /admin itself renders nothing of its own", () => {
    const children = (admin?.children ?? []) as (RouteNode & {
      element?: unknown;
    })[];
    const index = children.find((c) => c.index);
    expect(index).toBeTruthy();
    expect(index?.element ?? null).toBeNull();
    expect(children.filter((c) => !c.index).map((c) => c.path)).toEqual([
      "users",
      "organizations",
      "agents",
      "bug-reports",
      "bug-reports/destinations",
      "mcp-clients",
      "limits",
      "deletions",
    ]);
  });

  // NOTE: /admin/agents used to send an old bookmark to /admin; it is the agents section now.
  test("no route sends /admin/agents back to the top of the Admin", () => {
    expect(
      (createRoutesFromChildren(appRoutes) as RouteNode[]).filter(
        (route) => route.path === "/admin/agents",
      ),
    ).toEqual([]);
  });
});
