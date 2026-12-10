/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (_key: string, fallback?: string, vars?: Record<string, unknown>) => {
      if (!fallback) return _key;
      if (!vars) return fallback;
      return Object.entries(vars).reduce(
        (acc, [k, v]) => acc.replaceAll(`{{${k}}}`, String(v)),
        fallback,
      );
    },
    i18n: { language: "en" },
  }),
});

const mockLogout = mock(async () => {});
let mockUser: {
  id: string;
  email: string;
  name: string | null;
  role: string;
} | null = {
  id: "1",
  email: "ana@example.com",
  name: "Ana",
  role: "USER",
};

let mockMethods: {
  password: boolean;
  google: boolean;
  twoFactor: boolean;
} | null = {
  password: false,
  google: true,
  twoFactor: false,
};
let mockResetEnabled = true;
let mockPasswordLogin = true;
let loadAnswers: boolean[] = [];
const mockLoadSignInMethods = mock(async () => loadAnswers.shift() ?? true);

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({
    user: mockUser,
    logout: mockLogout,
    signInMethods: mockMethods,
    loadSignInMethods: mockLoadSignInMethods,
    passwordResetEnabled: mockResetEnabled,
    passwordLoginEnabled: mockPasswordLogin,
    providers: {},
  }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

// NOTE: the two-step and passkey sections have their own tests; here they only have to be there
// once the methods are known (fazer-ai/projects#633).
await stubModule("@/client/pages/settings/SecurityTwoFactorSection", {
  SecurityTwoFactorSection: () => <p>two-step section</p>,
});
await stubModule("@/client/pages/settings/SecurityPasskeysSection", {
  SecurityPasskeysSection: () => <p>passkeys section</p>,
});

const { SettingsSecurityPage } = await import(
  "@/client/pages/settings/SettingsSecurityPage"
);

function ForgotProbe() {
  const location = useLocation();
  return <p>forgot screen {JSON.stringify(location.state)}</p>;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/settings/security"]}>
      <Routes>
        <Route path="/settings/security" element={<SettingsSecurityPage />} />
        <Route path="/login" element={<p>login screen</p>} />
        <Route path="/forgot-password" element={<ForgotProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("SettingsSecurityPage", () => {
  beforeEach(() => {
    mockLogout.mockClear();
    mockUser = { id: "1", email: "ana@example.com", name: "Ana", role: "USER" };
    mockMethods = { password: false, google: true, twoFactor: false };
    mockResetEnabled = true;
    mockPasswordLogin = true;
    loadAnswers = [];
    mockLoadSignInMethods.mockClear();
  });
  afterEach(() => cleanup());

  // NOTE: fazer-ai/projects#632. A Google-only account is told it has no password and offered one
  // through the emailed code, with the address handed to the reset page.
  test("an account without a password is offered one through the reset, with its address", async () => {
    const { container } = renderPage();
    expect(screen.getByText(/has no password yet/)).toBeInTheDocument();
    expect(screen.getByText("Linked")).toBeInTheDocument();
    expect(screen.queryByText("Set")).toBeNull();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Set a password" }));
    expect(
      await screen.findByText(/forgot screen .*ana@example\.com/),
    ).toBeInTheDocument();
  });

  test("an account with a password reads Set and offers to change it; no Google link reads as not linked", () => {
    mockMethods = { password: true, google: false, twoFactor: false };
    renderPage();
    expect(screen.getByText("Set")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Change password" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Linked")).toBeNull();
    expect(screen.getByText(/links it to this account/)).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1032, as the template's #331. With PASSWORD_LOGIN_ENABLED=false a stored
  // password signs in nowhere: no password row, no two-step section, the rest as before.
  test("with password sign-in off, neither the password nor the two-step section is shown", () => {
    mockPasswordLogin = false;
    mockMethods = { password: true, google: true, twoFactor: true };
    renderPage();
    expect(screen.queryByText("Password")).toBeNull();
    expect(screen.queryByRole("link", { name: /password/i })).toBeNull();
    expect(screen.queryByText("two-step section")).toBeNull();
    expect(screen.getByText("Linked")).toBeInTheDocument();
    expect(screen.getByText("passkeys section")).toBeInTheDocument();
  });

  // NOTE: with mail off the reset cannot send its code, so the page offers no link to a dead end.
  test("with the reset off, no link to it is offered", () => {
    mockResetEnabled = false;
    renderPage();
    expect(screen.queryByRole("link", { name: /password/i })).toBeNull();
  });

  // NOTE: Codex r1 on #642. Right after a sign-in the methods are not known yet; the page says
  // nothing about them rather than "no password" for an account that has one.
  test("before the methods are known it shows a placeholder, not a wrong answer, and reads them", async () => {
    mockMethods = null;
    renderPage();
    expect(screen.queryByText(/no password yet/)).toBeNull();
    expect(screen.queryByText("Linked")).toBeNull();
    expect(screen.getAllByRole("status").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Sign out" })).toBeDefined();
    await waitFor(() => expect(mockLoadSignInMethods).toHaveBeenCalled());
  });

  // NOTE: Codex r2 on #642. A read that failed would otherwise leave the placeholder for good.
  test("a failed read offers a retry, which reads them again", async () => {
    mockMethods = null;
    loadAnswers = [false, false];
    renderPage();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("alert").textContent).toContain(
      "Could not load your sign-in methods",
    );
    fireEvent.click(retry);
    await waitFor(() => expect(mockLoadSignInMethods).toHaveBeenCalledTimes(2));
  });

  test("Sign out ends the session and goes to the login screen", async () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: /sign out/i }));
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("login screen")).toBeInTheDocument();
  });

  test("still leaves for the login screen when the sign-out request fails", async () => {
    mockLogout.mockImplementationOnce(async () => {
      throw new Error("offline");
    });
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: /sign out/i }));
    expect(await screen.findByText("login screen")).toBeInTheDocument();
  });

  test("renders nothing without a signed-in user", () => {
    mockUser = null;
    const { container } = renderPage();
    expect(container.textContent).toBe("");
  });
});
