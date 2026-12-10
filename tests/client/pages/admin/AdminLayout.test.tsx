/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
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
} from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());
// NOTE: fazer-ai/projects#985. The role in the organization the page is in; unknown (outside the
// provider) by default, as the other tests here render.
let organizationRole: string | null | undefined;
let sessionReads = 0;
await stubModule("@/client/contexts/AuthContext", {
  useOrganizationRole: () => organizationRole,
  useAuthRefresh: () => refreshSession,
});
const refreshSession = async () => {
  sessionReads += 1;
};
// NOTE: the pending-accounts count is one copy per process, so a file that ran before this one in the
// same shard (AdminUsersPage) would leave the Users link on its pending tab. These tests are about the
// nav and the guide link, with no account waiting, and make no request for the count.
await stubModule("@/client/lib/adminPendingUsers", {
  useAdminPendingUsers: () => 0,
});

const { AdminLayout } = await import("@/client/pages/admin/AdminLayout");
const { appRoutes } = await import("@/client/routes");

afterEach(() => {
  cleanup();
  organizationRole = undefined;
});

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin" element={<AdminLayout />}>
          <Route path="*" element={<p>section</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

function adminNav() {
  return screen.getByRole("navigation", { name: "Admin sections" });
}

// NOTE: fazer-ai/projects#703. The Admin was one page about 9,000 px tall with every section
// stacked; each section now has its own route, listed by one nav that Settings shares.
describe("AdminLayout", () => {
  // NOTE: fazer-ai/docs#49. Whoever runs the instance finds install, update and backup in the
  // self-hosted guide, linked at the top of the Admin, outside the sections' nav.
  test("links the self-hosted guide in a new tab, outside the sections' nav", () => {
    renderAt("/admin");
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

  test("links every section to its own route, in the page's order", () => {
    renderAt("/admin");
    expect(
      within(adminNav())
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual([
      "/admin",
      "/admin/organizations",
      "/admin/agents",
      "/admin/mcp-clients",
      "/admin/limits",
      "/admin/deletions",
    ]);
  });

  // NOTE: fazer-ai/projects#985 (PR#986 r15). "Agents and keys" reads the organization the page is in
  // with its admin scope: an operator who is only a member there gets no link to a section that has
  // nothing to show them, and an owner or admin keeps it.
  test("hides Agents and keys from a member of the organization, and only that link", () => {
    const hrefsAs = (role: string | null | undefined) => {
      organizationRole = role;
      renderAt("/admin");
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

  // NOTE: Codex r7 and r16 on #996. A role changed while the tab was open (an operator made admin
  // there) is read again on entering the Admin, once, and again on entering another of its sections
  // (Back to Agents and keys after the promotion), not on a render that stays in one.
  test("reads the session again on entering the Admin and each section", () => {
    sessionReads = 0;
    renderAt("/admin");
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

  // NOTE: the phone's row shows a short label where the whole one does not fit 390 px, and the
  // link is still named by the whole label, which contains the short one (WCAG 2.5.3).
  test("a section with a short label is named in full, and the name holds the word on screen", () => {
    renderAt("/admin");
    const agents = within(adminNav()).getByRole("link", {
      name: "Agents and keys",
    });
    expect(agents.getAttribute("href")).toBe("/admin/agents");
    const deletions = within(adminNav()).getByRole("link", {
      name: "Scheduled deletions",
    });
    expect(deletions.getAttribute("href")).toBe("/admin/deletions");
    // NOTE: each link against its OWN name, so two links that swapped short labels fail (Codex r1
    // on #986).
    for (const link of within(adminNav()).getAllByRole("link")) {
      const name = (
        link.getAttribute("aria-label") ??
        link.textContent ??
        ""
      ).toLowerCase();
      const shown = Array.from(link.querySelectorAll("[data-label]")).map(
        (span) => (span.textContent ?? "").toLowerCase(),
      );
      expect(shown.length).toBeGreaterThan(0);
      for (const word of shown) {
        expect(name).toContain(word);
      }
    }
  });
});

type RouteNode = { path?: string; index?: boolean; children?: RouteNode[] };

describe("the Admin's routes", () => {
  const admin = (createRoutesFromChildren(appRoutes) as RouteNode[]).find(
    (route) => route.path === "/admin",
  );

  // NOTE: /admin itself is the users, so the sidebar's Admin item and the trail's "Admin" open a
  // section with no redirect stacking a second entry (Codex r4 on #986).
  test("each section is a child route of /admin, and /admin itself is the users", () => {
    const children = (admin?.children ?? []) as (RouteNode & {
      element?: { type?: unknown };
    })[];
    const index = children.find((c) => c.index);
    expect((index?.element?.type as { name?: string })?.name).toBe(
      "AdminUsersPage",
    );
    expect(children.filter((c) => !c.index).map((c) => c.path)).toEqual([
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
