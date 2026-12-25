/// <reference lib="dom" />

import { afterEach, expect, mock, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#649 (Codex r14 on #771). The organization a page settles in is remembered
// for the person signed in: another account signing in on the same page, with no reload, remembers
// its own.

let authState: {
  user: { id: string; role?: string } | null;
  organization: { id: string; slug: string } | null;
  organizations: {
    id: string;
    slug: string;
    name: string;
    role: string;
    suspended?: boolean;
  }[];
  organizationNotFound: boolean;
  organizationSuspended?: boolean;
  supportEmail?: string | null;
  recheck?: () => Promise<"suspended" | "active" | "inconclusive">;
} = {
  user: null,
  organization: null,
  organizations: [],
  organizationNotFound: false,
};

const remembered: string[] = [];
const reactivated: string[] = [];
let deleteFails = false;
const toasts: string[] = [];

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => authState,
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("@/client/lib/api", {
  api: {
    api: {
      admin: {
        organizations: ({ id }: { id: string }) => ({
          suspension: {
            delete: async () => {
              reactivated.push(id);
              return deleteFails
                ? {
                    data: null,
                    error: {
                      status: 409,
                      value: { error: "not suspended", code: "not_suspended" },
                    },
                  }
                : { data: { organization: { id } }, error: null };
            },
          },
        }),
      },
      v1: {
        me: {
          "last-organization": {
            put: async ({ slug }: { slug: string }) => {
              remembered.push(`${authState.user?.id}:${slug}`);
              return { data: null, error: null };
            },
          },
        },
      },
    },
  },
});

// NOTE: fazer-ai/projects#942. The account deletion notice reads its own session route; here it only
// says where it is drawn.
await stubModule("@/client/components/AccountDeletionBanner", {
  AccountDeletionBanner: () => <p>account deletion notice</p>,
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

await stubModule("@/client/components/Toast", {
  useToast: () => ({
    showToast: (
      message: string,
      _type?: string,
      options?: { description?: string },
    ) => {
      const { description } = options ?? {};
      toasts.push(description ? `${message} | ${description}` : message);
    },
  }),
});

const { OrganizationGate } = await import(
  "@/client/components/OrganizationGate"
);

afterEach(() => {
  cleanup();
  remembered.length = 0;
  reactivated.length = 0;
  toasts.length = 0;
  localStorage.removeItem("@app:last-organization");
});

test("each account signed in on the page remembers the organization for itself", () => {
  const acme = { id: "7", slug: "acme" };
  authState = {
    user: { id: "1" },
    organization: acme,
    organizations: [],
    organizationNotFound: false,
  };
  const view = () => (
    <OrganizationGate>
      <p>page</p>
    </OrganizationGate>
  );
  const { rerender } = render(view());
  rerender(view());
  expect(remembered).toEqual(["1:acme"]);

  authState = { ...authState, user: null };
  rerender(view());
  authState = { ...authState, user: { id: "2" } };
  rerender(view());
  expect(remembered).toEqual(["1:acme", "2:acme"]);
  // NOTE: fazer-ai/projects#776. And on this device, for an address with no slug opened offline.
  expect(localStorage.getItem("@app:last-organization")).toBe(
    JSON.stringify({ user: "2", orgId: "7" }),
  );

  // NOTE: signing out drops it, and the same person back on this page has it again.
  authState = { ...authState, user: null };
  rerender(view());
  localStorage.removeItem("@app:last-organization");
  authState = { ...authState, user: { id: "2" } };
  rerender(view());
  expect(localStorage.getItem("@app:last-organization")).toBe(
    JSON.stringify({ user: "2", orgId: "7" }),
  );
  expect(remembered).toEqual(["1:acme", "2:acme"]);
});

// NOTE: fazer-ai/projects#887 (docs/organizations.md, section 8.5). A suspended organization draws only
// the notice: the page under it never mounts, the person reads how to reach support and can go to
// their other organizations, and the organization is not remembered as the last one.
test("a suspended organization shows only the notice, with the support address and the person's other organizations", () => {
  const acme = { id: "7", slug: "acme" };
  authState = {
    user: { id: "1" },
    organization: acme,
    organizations: [
      { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      { id: "1", slug: "org", name: "Casa", role: "member", suspended: false },
    ],
    organizationNotFound: false,
    organizationSuspended: true,
    supportEmail: "help@example.com",
  };
  render(
    <OrganizationGate>
      <p>page</p>
    </OrganizationGate>,
  );
  expect(screen.queryByText("page")).toBeNull();
  expect(screen.getByRole("heading").textContent).toBe(
    "Organization suspended",
  );
  const mail = screen.getByRole("link", { name: "help@example.com" });
  expect(mail.getAttribute("href")).toBe("mailto:help@example.com");
  const others = screen.getByRole("navigation");
  expect(others.textContent).toContain("Casa");
  expect(others.textContent).not.toContain("Acme");
  expect(remembered).toEqual([]);
  // NOTE: Codex r3 on #946. The account's notice is the session's, so it is drawn here too.
  expect(screen.getByText("account deletion notice")).toBeTruthy();
});

test("with no support address the notice names none and points at whoever runs the instance", () => {
  authState = {
    user: { id: "1" },
    organization: { id: "7", slug: "acme" },
    organizations: [
      { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
    ],
    organizationNotFound: false,
    organizationSuspended: true,
    supportEmail: null,
  };
  render(
    <OrganizationGate>
      <p>page</p>
    </OrganizationGate>,
  );
  expect(screen.queryByText("page")).toBeNull();
  expect(screen.queryByRole("link", { name: /@/ })).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(
    "instance administrator",
  );
  expect(screen.queryByRole("navigation")).toBeNull();
});

// NOTE: fazer-ai/projects#887 (Codex r1 on #895). The instance operator may have no other organization
// to reach the Admin page from: the notice carries the reactivation for them, and only for them.
test("the instance operator reactivates the organization from the notice, a member gets no such button", async () => {
  const reload = mock(() => {});
  const original = window.location.reload;
  Object.defineProperty(window.location, "reload", {
    configurable: true,
    value: reload,
  });
  try {
    authState = {
      user: { id: "1", role: "USER" },
      organization: { id: "7", slug: "acme" },
      organizations: [
        { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      ],
      organizationNotFound: false,
      organizationSuspended: true,
      supportEmail: null,
    };
    const view = () => (
      <OrganizationGate>
        <p>page</p>
      </OrganizationGate>
    );
    const { rerender } = render(view());
    expect(screen.queryByRole("button", { name: "Reactivate" })).toBeNull();
    authState = { ...authState, user: { id: "1", role: "ADMIN" } };
    rerender(view());
    fireEvent.click(screen.getByRole("button", { name: "Reactivate" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reactivate" }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(reactivated).toEqual(["7"]);
  } finally {
    Object.defineProperty(window.location, "reload", {
      configurable: true,
      value: original,
    });
  }
});

// NOTE: fazer-ai/projects#887 (Codex r6 and r7 on #895). Behind the notice nothing else learns of a
// reactivation made from another session: "Check again" and the page's return to the foreground read
// the session again through the auth context. Only a live answer says it is still suspended, and the
// page loads again once the suspension is lifted.
test("the notice checks again, says what it learned, and loads the page once the suspension is lifted", async () => {
  const reload = mock(() => {});
  const original = window.location.reload;
  Object.defineProperty(window.location, "reload", {
    configurable: true,
    value: reload,
  });
  let outcome: "suspended" | "active" | "inconclusive" = "suspended";
  const recheck = mock(async () => outcome);
  try {
    authState = {
      user: { id: "1", role: "USER" },
      organization: { id: "7", slug: "acme" },
      organizations: [
        { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      ],
      organizationNotFound: false,
      organizationSuspended: true,
      supportEmail: null,
      recheck,
    };
    const view = () => (
      <OrganizationGate>
        <p>page</p>
      </OrganizationGate>
    );
    const { rerender } = render(view());
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() =>
      expect(toasts).toEqual(["The organization is still suspended."]),
    );
    outcome = "inconclusive";
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() =>
      expect(toasts.at(-1)).toBe(
        "Could not check right now. | Try again when you are online.",
      ),
    );
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(recheck).toHaveBeenCalledTimes(3));
    // NOTE: Codex r11 on #895. And on focus.
    window.dispatchEvent(new Event("focus"));
    await waitFor(() => expect(recheck).toHaveBeenCalledTimes(4));
    // NOTE: an answer that says it is active shows no "still suspended" (Codex r8 on #895).
    outcome = "active";
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(recheck).toHaveBeenCalledTimes(5));
    expect(toasts).toHaveLength(2);
    expect(reload).not.toHaveBeenCalled();
    // NOTE: a reread lifted it: the page loads again.
    authState = { ...authState, organizationSuspended: false };
    rerender(view());
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    // NOTE: Codex r21 on #895. The workspace is not mounted before the reload.
    expect(screen.queryByText("page")).toBeNull();
  } finally {
    Object.defineProperty(window.location, "reload", {
      configurable: true,
      value: original,
    });
  }
});

// NOTE: fazer-ai/projects#887 (Codex r23 on #895). A failed reactivation may have committed, or someone
// else reactivated it: the session is read again, so the workspace reopens when it is active.
test("a failed reactivation from the notice reads the session again", async () => {
  const recheck = mock(async () => "active" as const);
  deleteFails = true;
  try {
    authState = {
      user: { id: "1", role: "ADMIN" },
      organization: { id: "7", slug: "acme" },
      organizations: [
        { id: "7", slug: "acme", name: "Acme", role: "owner", suspended: true },
      ],
      organizationNotFound: false,
      organizationSuspended: true,
      supportEmail: null,
      recheck,
    };
    render(
      <OrganizationGate>
        <p>page</p>
      </OrganizationGate>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reactivate" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reactivate" }));
    await waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
  } finally {
    deleteFails = false;
  }
});
