/// <reference lib="dom" />

import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import en from "@/client/locales/en.json";
import { createTestI18n, i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). The invite's page: someone signed
// out is sent to sign in or sign up and back here; the person signed in accepts and lands in the
// organization; the server's refusals (another address, a spent invite) are said on the page.

await stubModule("@/client/contexts/ThemeContext", {
  useThemedAsset: (path: string) => ({ src: path }),
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
});

const mockLogout = mock(async () => {});
let authState: Record<string, unknown>;
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => authState,
});

const TOKEN = "T".repeat(43);
type Answer = {
  data: unknown;
  error: { status: number; value: unknown } | null;
};
let preview: Answer;
let acceptAnswer: Answer;
const mockAccept = mock(async () => acceptAnswer);
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        invites: (_: { token: string }) => ({
          get: async () => preview,
          accept: { post: mockAccept },
        }),
      },
    },
  },
});

const { InvitePage } = await import("@/client/pages/InvitePage");

const OPEN = {
  organization: { name: "Acme", slug: "acme" },
  invitedBy: { handle: "dona", name: "Dona" },
  role: "admin",
  email: "a***@example.com",
  expiresAt: "2026-11-24T12:00:00.000Z",
  state: "open",
};

function Where() {
  const location = useLocation();
  return <div>{`at ${location.pathname}${location.search}`}</div>;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/convite/${TOKEN}`]}>
      <Routes>
        <Route path="/convite/:token" element={<InvitePage />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
    // NOTE: the real English catalog, since the role and the closed messages are read by key.
    {
      wrapper: i18nWrapper(createTestI18n("en", { en: { translation: en } })),
    },
  );
}

beforeEach(() => {
  preview = { data: OPEN, error: null };
  acceptAnswer = {
    data: {
      organization: { id: "2", slug: "acme", name: "Acme" },
      role: "admin",
    },
    error: null,
  };
  authState = {
    user: null,
    loading: false,
    logout: mockLogout,
    signupEnabled: false,
    passwordSignupEnabled: false,
    passwordResetEnabled: true,
    passwordLoginEnabled: true,
    accountVerification: "email" as const,
    setupRequired: false,
    providers: {},
  };
  mockAccept.mockClear();
  mockLogout.mockClear();
});

afterEach(() => {
  cleanup();
});

test("signed out, it names the organization and sends the person to sign in or sign up and back", async () => {
  renderPage();
  expect(await screen.findByText("Join Acme")).toBeTruthy();
  expect(
    screen.getByText("Dona invited a***@example.com to join as Admin."),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Accept invite" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Create Account" }));
  expect(
    screen.getByText(
      `at /signup?redirect=${encodeURIComponent(`/convite/${TOKEN}`)}`,
    ),
  ).toBeTruthy();
});

test("signed out with no way to create an account here, only the sign-in is offered", async () => {
  authState.passwordResetEnabled = false;
  renderPage();
  await screen.findByText("Join Acme");
  expect(screen.queryByRole("button", { name: "Create Account" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Login" }));
  expect(
    screen.getByText(
      `at /login?redirect=${encodeURIComponent(`/convite/${TOKEN}`)}`,
    ),
  ).toBeTruthy();
});

// NOTE: fazer-ai/projects#1032. The self-hosted default (verification off, no mail, no Google): the
// invite's sign-up takes the email and the password, so it is offered.
test("signed out with verification off and no mail, the sign-up is offered", async () => {
  authState.passwordResetEnabled = false;
  authState.accountVerification = "admin";
  renderPage();
  await screen.findByText("Join Acme");
  expect(screen.getByRole("button", { name: "Create Account" })).toBeTruthy();
});

test("signed in, accepting lands in the organization's pages", async () => {
  authState.user = { id: "7", email: "ana@example.com" };
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    renderPage();
    const acceptButton = await screen.findByRole("button", {
      name: "Accept invite",
    });
    await act(async () => {
      fireEvent.click(acceptButton);
    });
    expect(mockAccept).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith("/acme/");
  } finally {
    assign.mockRestore();
  }
});

// NOTE: the invite is the address's (docs/organizations.md, section 8.3). Signed in as someone else,
// the page shows both accounts, offers signing in as the invite's (out of this one and to the sign-in,
// back here after) and going on as this one without accepting, with nothing to accept.
test("signed in as another address, it shows both accounts and offers either, with nothing to accept", async () => {
  authState.user = { id: "7", email: "dona@example.com", name: "Dona" };
  const assign = spyOn(window.location, "assign").mockImplementation(() => {});
  try {
    renderPage();
    expect(await screen.findByText("Invite for a***@example.com")).toBeTruthy();
    expect(
      screen.getByText("You are signed in as dona@example.com"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept invite" })).toBeNull();
    expect(mockAccept).not.toHaveBeenCalled();

    // NOTE: going back says it does not accept, and the line under it says until when the invite
    // still admits its address.
    expect(
      screen.getByText(
        `The invite stays valid until ${new Date(OPEN.expiresAt).toLocaleDateString("en", { dateStyle: "medium" })}.`,
      ),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Back to the app without accepting" }),
    );
    expect(assign).toHaveBeenCalledWith("/");
    expect(mockLogout).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Sign in as a***@example.com" }),
      );
    });
    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(
        `at /login?redirect=${encodeURIComponent(`/convite/${TOKEN}`)}`,
      ),
    ).toBeTruthy();
  } finally {
    assign.mockRestore();
  }
});

// NOTE: an address whose mask is the invite's is offered the acceptance, and the server's 403 then
// shows the same two accounts.
test("an account whose masked address matches is offered the acceptance, and a refusal shows both accounts", async () => {
  authState.user = { id: "7", email: "ana@example.com" };
  acceptAnswer = {
    data: null,
    error: {
      status: 403,
      value: { code: "invite_other_email", email: "a***@example.com" },
    },
  };
  renderPage();
  const acceptButton = await screen.findByRole("button", {
    name: "Accept invite",
  });
  await act(async () => {
    fireEvent.click(acceptButton);
  });
  expect(screen.getByText("Invite for a***@example.com")).toBeTruthy();
  expect(screen.getByText("You are signed in as ana@example.com")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Sign in as a***@example.com" }),
  ).toBeTruthy();
});

test("a spent invite says so instead of offering to accept, on the page and on an answer", async () => {
  authState.user = { id: "7", email: "ana@example.com" };
  preview = { data: { ...OPEN, state: "revoked" }, error: null };
  renderPage();
  expect(await screen.findByText("This invite was revoked.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Accept invite" })).toBeNull();
  cleanup();

  preview = { data: OPEN, error: null };
  acceptAnswer = {
    data: null,
    error: { status: 410, value: { code: "invite_accepted" } },
  };
  renderPage();
  const acceptButton = await screen.findByRole("button", {
    name: "Accept invite",
  });
  await act(async () => {
    fireEvent.click(acceptButton);
  });
  expect(screen.getByText("This invite was already used.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Accept invite" })).toBeNull();
});

test("a token no invite has is a page that says so, without a retry", async () => {
  preview = { data: null, error: { status: 404, value: {} } };
  renderPage();
  expect(
    await screen.findByText(
      "This invite does not exist, or it was sent again with a new link. Use the latest e-mail you received.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
});
