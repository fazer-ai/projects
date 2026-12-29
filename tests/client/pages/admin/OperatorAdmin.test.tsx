/// <reference lib="dom" />

import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  createRoutesFromChildren,
  MemoryRouter,
  matchRoutes,
  Navigate,
  Route,
  Routes,
} from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { setSectionsWidth } from "@/tests/utils/sections-width";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#777. The instance operator who left their last organization administers the
// instance at `/admin`, with no organization in the address.

type Organization = { id: string; slug: string; name: string; role: string };

const signedIn = (role: string, organizations: Organization[] = []) => ({
  user: { id: "5", role },
  organizations,
  lastOrganizationId: null,
  organizationsLoad: "loaded",
});
const ACME = { id: "7", slug: "acme", name: "Acme", role: "member" };

let authState: Record<string, unknown> = signedIn("ADMIN");

await stubModule("react-i18next", reactI18nextMock());
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => authState,
  useOrganizationRole: () => null,
  useAuthRefresh: () => refreshSession,
  useBugReportsEnabled: () => true,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});
const refreshSession = async () => {};
await stubModule("@/client/components/AccountDeletionBanner", {
  AccountDeletionBanner: () => null,
  useAccountDeletionNotice: () => ({
    deletion: null,
    timezone: "Pacific/Kiritimati",
    handle: "op",
  }),
});
await stubModule("@/client/contexts/ThemeContext", {
  useThemedAsset: (path: string) => ({ src: path }),
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
});
await stubModule("@/client/lib/adminPendingUsers", {
  useAdminPendingUsers: () => 0,
});
await stubModule("@/client/lib/adminBugReportSummary", {
  useAdminBugReportSummary: () => ({ new: 0, newReplies: 0 }),
});

const { useMe } = await import("@/client/contexts/MeContext");
const { useUnsavedChanges } = await import("@/client/components/Modal");
const { ToastProvider } = await import("@/client/components/Toast");
const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { LegacyRedirect } = await import("@/client/components/OrganizationGate");
const { OperatorAdmin } = await import("@/client/pages/admin/OperatorAdmin");
const { rootRoutes } = await import("@/client/routes");

let restoreWidth = () => {};
beforeEach(() => {
  restoreWidth = setSectionsWidth(1024);
});
afterEach(() => {
  cleanup();
  restoreWidth();
  authState = signedIn("ADMIN");
});

const Zone = () => <p>Zone {useMe().timezone}</p>;

function renderAt(path: string) {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/admin" element={<OperatorAdmin />}>
            <Route path="users" element={<p>Users section</p>} />
            <Route path="zone" element={<Zone />} />
          </Route>
          <Route path="/login" element={<p>Sign in</p>} />
          <Route path="*" element={<LegacyRedirect />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

test("an operator with no organization opens the Admin's sections, none of an organization's", () => {
  renderAt("/admin/users");
  expect(screen.getByText("Users section")).toBeInTheDocument();
  const links = within(
    screen.getByRole("navigation", { name: "Admin sections" }),
  )
    .getAllByRole("link")
    .map((link) => link.getAttribute("href"));
  expect(links).toContain("/admin/organizations");
  expect(links).not.toContain("/admin/agents");
  expect(screen.getByRole("button", { name: "Logout" })).toBeInTheDocument();
});

// NOTE: fazer-ai/projects#1626.
test("the sections read the operator's own timezone, with no organization to ask", () => {
  renderAt("/admin/zone");
  expect(screen.getByText("Zone Pacific/Kiritimati")).toBeInTheDocument();
});

test("a person with no organization who is not the operator gets the no-organization screen", () => {
  authState = signedIn("USER");
  renderAt("/admin/users");
  expect(screen.queryByText("Users section")).toBeNull();
  expect(screen.getByText("No organization")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Admin Panel" })).toBeNull();
});

test("an operator in an organization is sent to the Admin inside it", () => {
  authState = signedIn("ADMIN", [ACME]);
  const replace = spyOn(window.location, "replace").mockImplementation(
    () => {},
  );
  try {
    renderAt("/admin/users?status=pending");
    expect(screen.queryByText("Users section")).toBeNull();
    expect(replace).toHaveBeenCalledWith("/acme/admin/users?status=pending");
  } finally {
    replace.mockRestore();
  }
});

// NOTE: until the server's list arrives, an empty one is not "in no organization".
test("nothing of the Admin shows while the organizations are still being read", () => {
  authState = { ...signedIn("ADMIN"), organizationsLoad: "loading" };
  renderAt("/admin/users");
  expect(screen.queryByText("Users section")).toBeNull();
  expect(screen.getByRole("status")).toBeInTheDocument();
});

// NOTE: the Admin's page forms (a scheduled deletion's reason) hold drafts the sign-out would drop.
test("Logout asks before dropping a section's unsaved draft", async () => {
  let signedOut = 0;
  authState = {
    ...signedIn("ADMIN"),
    logout: async () => {
      signedOut += 1;
    },
  };
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  function Draft() {
    useUnsavedChanges(true);
    return <p>Draft section</p>;
  }
  try {
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/admin/deletions"]}>
          <NavGuardProvider>
            <Routes>
              <Route path="/admin" element={<OperatorAdmin />}>
                <Route path="deletions" element={<Draft />} />
              </Route>
            </Routes>
          </NavGuardProvider>
        </MemoryRouter>
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Logout" }));
    expect(signedOut).toBe(0);
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    });
    expect(signedOut).toBe(1);
    expect(assign).toHaveBeenCalledWith("/login");
  } finally {
    assign.mockRestore();
  }
});

test("the addresses with no organization register the instance's sections, and Agents and keys goes to the first", () => {
  const routes = createRoutesFromChildren(rootRoutes);
  const leaf = (path: string) => matchRoutes(routes, path)?.at(-1)?.route.path;
  for (const section of [
    "users",
    "organizations",
    "bug-reports",
    "bug-reports/destinations",
    "mcp-clients",
    "limits",
    "deletions",
  ])
    expect(leaf(`/admin/${section}`)).toBe(section);
  expect(
    matchRoutes(routes, "/admin/agents")?.at(-1)?.route.element,
  ).toMatchObject({ type: Navigate, props: { to: "/admin" } });
});
