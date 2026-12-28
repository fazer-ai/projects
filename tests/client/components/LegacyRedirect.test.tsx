/// <reference lib="dom" />

import { afterEach, expect, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render as renderBare,
  screen,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#649 (Codex r1 on #771). An address from before the slugs, opened signed out,
// goes to the login page with the way back in `?redirect=`, which is what the login page reads.

let authState: {
  user: { id: string; role?: string } | null;
  organizations: { id: string; slug: string; name: string; role: string }[];
  lastOrganizationId: string | null;
  organizationsLoad: "loading" | "loaded" | "failed";
  logout?: () => Promise<void>;
  loadSignInMethods?: () => Promise<boolean>;
  organizationCreation?: boolean;
} = {
  user: null,
  organizations: [],
  lastOrganizationId: null,
  organizationsLoad: "loaded",
};

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => authState,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

// NOTE: the account deletion notice on the no-organization screen (fazer-ai/projects#942) reads the
// API and raises toasts; these tests are about where the gate sends the person.
await stubModule("@/client/components/AccountDeletionBanner", {
  AccountDeletionBanner: () => null,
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

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: "en" },
  }),
});

const { LegacyRedirect } = await import("@/client/components/OrganizationGate");
const { ToastProvider } = await import("@/client/components/Toast");

// NOTE: the app's toasts wrap every route, and the creation dialog says a refusal in one.
const render = (ui: ReactElement) => renderBare(ui, { wrapper: ToastProvider });

function LoginProbe() {
  const location = useLocation();
  return <div data-testid="login-search">{location.search}</div>;
}

afterEach(() => {
  cleanup();
  authState = {
    user: null,
    organizations: [],
    lastOrganizationId: null,
    organizationsLoad: "loaded",
  };
});

test("signed out, a legacy address sends the login page back to it through ?redirect=", () => {
  render(
    <MemoryRouter initialEntries={["/t/12?tab=links#c4"]}>
      <Routes>
        <Route path="/login" element={<LoginProbe />} />
        <Route path="*" element={<LegacyRedirect />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(screen.getByTestId("login-search").textContent).toBe(
    `?redirect=${encodeURIComponent("/t/12?tab=links#c4")}`,
  );
});

// NOTE: Codex r2 on #771. The login page follows `?redirect=/acme/t/12` with the router, in a page
// mounted with no slug: the address already names its organization, so it is loaded as it is, never
// prefixed with another slug (`/org/acme/t/12`).
test("an address that already names an organization is loaded as it is", () => {
  authState = {
    user: { id: "5" },
    organizations: [
      { id: "1", slug: "org", name: "Org", role: "member" },
      { id: "7", slug: "acme", name: "Acme", role: "member" },
    ],
    lastOrganizationId: "1",
    organizationsLoad: "loaded",
  };
  const replace = spyOn(window.location, "replace").mockImplementation(
    () => {},
  );
  try {
    render(
      <MemoryRouter initialEntries={["/acme/t/12?tab=links"]}>
        <Routes>
          <Route path="*" element={<LegacyRedirect />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls[0]?.[0]).toBe("/acme/t/12?tab=links");
  } finally {
    replace.mockRestore();
  }
});

// NOTE: Codex r3 on #771. Someone signed in with no organization left has no menu to sign out from,
// and /login sends them back here: the screen itself offers it.
test("with no organization left, the screen still signs the person out", async () => {
  let loggedOut = 0;
  authState = {
    user: { id: "5" },
    organizations: [],
    lastOrganizationId: null,
    organizationsLoad: "loaded",
    logout: async () => {
      loggedOut += 1;
    },
  };
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="*" element={<LegacyRedirect />} />
        </Routes>
      </MemoryRouter>,
    );
    await act(async () => {
      screen.getByRole("button", { name: "Logout" }).click();
    });
    expect(loggedOut).toBe(1);
    expect(assign).toHaveBeenCalledWith("/login");
  } finally {
    assign.mockRestore();
  }
});

// NOTE: Codex r9 on #771. Right after a sign-in the list is still on its way, and a failed read of it
// leaves it empty: neither is "no organization". The screen waits, and on a failure offers a retry.
test("a list still loading or that failed to load is not read as no organization", async () => {
  let retried = 0;
  authState = {
    user: { id: "5" },
    organizations: [],
    lastOrganizationId: null,
    organizationsLoad: "loading",
    loadSignInMethods: async () => {
      retried += 1;
      return true;
    },
  };
  const view = () => (
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="*" element={<LegacyRedirect />} />
      </Routes>
    </MemoryRouter>
  );
  const { rerender } = render(view());
  expect(screen.getByRole("status")).toBeInTheDocument();
  expect(screen.queryByText("No organization")).toBeNull();

  authState = { ...authState, organizationsLoad: "failed" };
  rerender(view());
  expect(screen.queryByText("No organization")).toBeNull();
  expect(
    screen.getByText("Could not load your organizations"),
  ).toBeInTheDocument();
  await act(async () => {
    screen.getByRole("button", { name: "Retry" }).click();
  });
  expect(retried).toBe(1);
  expect(screen.getByRole("button", { name: "Logout" })).toBeInTheDocument();

  authState = { ...authState, organizationsLoad: "loaded" };
  rerender(view());
  expect(screen.getByText("No organization")).toBeInTheDocument();
});

// NOTE: fazer-ai/projects#651 (Codex r3 on #797). In `multi`, someone who left or was removed from their
// last organization creates one from this screen; with creation off it offers none.
test("with no organization left and creation on, the screen offers New organization", async () => {
  const view = () => (
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="*" element={<LegacyRedirect />} />
      </Routes>
    </MemoryRouter>
  );
  authState = {
    user: { id: "5" },
    organizations: [],
    lastOrganizationId: null,
    organizationsLoad: "loaded",
    organizationCreation: false,
  };
  const { rerender } = render(view());
  expect(screen.getByText("No organization")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "New organization" })).toBeNull();

  authState = { ...authState, organizationCreation: true };
  rerender(view());
  fireEvent.click(screen.getByRole("button", { name: "New organization" }));
  expect(
    await screen.findByRole("textbox", { name: /Name/ }),
  ).toBeInTheDocument();
});

// NOTE: fazer-ai/projects#777. The menu's Admin item lives inside an organization's pages.
test("with no organization left, the instance operator is led to the Admin", () => {
  authState = {
    user: { id: "5", role: "ADMIN" },
    organizations: [],
    lastOrganizationId: null,
    organizationsLoad: "loaded",
  };
  render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="*" element={<LegacyRedirect />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(
    screen.getByRole("link", { name: "Admin Panel" }).getAttribute("href"),
  ).toBe("/admin");
});

test("on an address of no organization of theirs, creation on offers New organization too", () => {
  authState = {
    user: { id: "5" },
    organizations: [{ id: "7", slug: "acme", name: "Acme", role: "member" }],
    lastOrganizationId: null,
    organizationsLoad: "loaded",
    organizationCreation: true,
  };
  render(
    <MemoryRouter initialEntries={["/t/12"]}>
      <Routes>
        <Route path="*" element={<LegacyRedirect />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(screen.getByText("Organization not found")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "New organization" }),
  ).toBeInTheDocument();
});
