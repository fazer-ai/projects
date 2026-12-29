/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

type AuthUser = {
  id: string;
  email: string;
  name: string | null;
  role: "USER" | "ADMIN";
};

const mockLogin = mock((_user: AuthUser) => {});
let authState: {
  accountVerification?: "email" | "admin";
  user: AuthUser | null;
  login: typeof mockLogin;
  providers: { google?: { clientId: string } };
  signupEnabled: boolean;
  passwordSignupEnabled: boolean;
  passwordResetEnabled?: boolean;
  setupRequired?: boolean;
  legal?: { termsUrl: string | null; privacyUrl: string | null };
};

// NOTE: `signInExclusive` counted: a sign-in from the form runs under the lock every logout takes
// (Codex r1 on #642). The lock itself is tested in AuthContext's own files.
let exclusiveRuns = 0;
await stubModule("@/client/contexts/AuthContext", {
  settlePendingLogout: async () => {},
  // NOTE: fazer-ai/projects#1032. The two switches default to the template's on, as AuthContext's state
  // does; a test of the off state sets them in `authState`.
  useAuth: () => ({
    passwordLoginEnabled: true,
    accountVerification: "email" as const,
    ...authState,
  }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
  signInExclusive: <T,>(run: (signal: AbortSignal) => Promise<T>) => {
    exclusiveRuns += 1;
    return run(new AbortController().signal);
  },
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

// NOTE: the real hook drives Google's own button, which needs the GSI script.
const mockGoogleSignIn = mock(async (_credential: string) => {});
await stubModule("@/client/hooks/useGoogleSignIn", {
  useGoogleSignIn: () => ({ pending: false, signIn: mockGoogleSignIn }),
});

let googleOnCredential: ((credential: string) => void) | null = null;
await stubModule("@/client/components/GoogleSignInButton", {
  GoogleSignInButton: ({
    onCredential,
  }: {
    onCredential: (credential: string) => void;
  }) => {
    googleOnCredential = onCredential;
    return <div data-testid="google-button" />;
  },
});

let framed = false;
await stubModule("@/client/hooks/useFramedSignIn", {
  useFramedSignIn: () => ({ framed, waiting: false, open: () => {} }),
});

type ApiError = { status: number; value?: { error?: string } };
type Result<T> = { data: T | null; error: ApiError | null };

const signedUp: AuthUser = {
  id: "7",
  email: "new@example.com",
  name: null,
  role: "USER",
};

const mockStart = mock(
  async (_body: {
    email: string;
  }): Promise<Result<{ success: boolean; resendAfterSeconds: number }>> => ({
    data: { success: true, resendAfterSeconds: 60 },
    error: null,
  }),
);
const mockSignup = mock(
  async (_body: {
    email: string;
    code?: string;
    password: string;
  }): Promise<Result<{ user: AuthUser } | { pending: true }>> => ({
    data: { user: signedUp },
    error: null,
  }),
);

// NOTE: carries every auth route the page tests touch: mock.module is
// process-wide (docs/testing.md), so a narrower shape here would break
// whichever page test loads after this one.
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        login: { post: mock(async () => ({ data: null, error: null })) },
        signup: Object.assign(
          { post: mockSignup },
          { start: { post: mockStart } },
        ),
        password: {
          forgot: { post: mock(async () => ({ data: null, error: null })) },
          verify: { post: mock(async () => ({ data: null, error: null })) },
          reset: { post: mock(async () => ({ data: null, error: null })) },
        },
      },
    },
  },
});

const { SignupPage } = await import("@/client/pages/SignupPage");
const { ToastProvider } = await import("@/client/components");

function renderPage(path = "/signup") {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/signup" element={<SignupPage />} />
          <Route path="/login" element={<div>Login page</div>} />
          <Route path="/" element={<div>Home page</div>} />
          <Route path="/t/:id" element={<div>Task page</div>} />
          <Route path="/convite/:token" element={<div>Invite page</div>} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
}

const boxes = () => screen.getAllByRole("textbox", { name: /^Digit/ });

async function fillAndContinue() {
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "new@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "password123" },
  });
  fireEvent.change(screen.getByLabelText("Confirm Password"), {
    target: { value: "password123" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await mockStart.mock.results.at(-1)?.value;
  });
}

// NOTE: the signup request goes out under the session lock (`signInExclusive`), a tick after the
// code is complete.
async function typeCode(code: string) {
  const before = mockSignup.mock.calls.length;
  fireEvent.paste(boxes()[0] as HTMLElement, {
    clipboardData: { getData: () => code },
  });
  await waitFor(() =>
    expect(mockSignup.mock.calls.length).toBeGreaterThan(before),
  );
  await act(async () => {
    await mockSignup.mock.results.at(-1)?.value;
    await Promise.resolve();
  });
}

beforeEach(() => {
  authState = {
    user: null,
    login: mockLogin,
    providers: {},
    signupEnabled: true,
    passwordSignupEnabled: true,
  };
  mockLogin.mockClear();
  mockStart.mockClear();
  mockSignup.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("SignupPage", () => {
  // NOTE: fazer-ai/projects#1032. With ACCOUNT_VERIFICATION=admin the account is created from the email and
  // the password at once: no code is asked for and no code step is shown. Through an invite it signs in.
  test("with admin verification, creates the account from the form with no code", async () => {
    authState.accountVerification = "admin";
    renderPage();
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "password123" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "password123" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    });
    await waitFor(() => expect(mockSignup).toHaveBeenCalledTimes(1));
    expect(mockStart).not.toHaveBeenCalled();
    const body = mockSignup.mock.calls[0]?.[0];
    expect(body?.email).toBe("new@example.com");
    expect(body?.password).toBe("password123");
    expect(body && "code" in body).toBe(false);
    await waitFor(() => expect(mockLogin).toHaveBeenCalledWith(signedUp));
    expect(screen.queryByText("Confirm your email")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1032. Without an invite the account is pending: no session, and the page says
  // it waits for an administrator.
  test("with admin verification, a pending account is told it waits for approval and is not signed in", async () => {
    authState.accountVerification = "admin";
    authState.passwordResetEnabled = true;
    mockSignup.mockImplementationOnce(async () => ({
      data: { pending: true as const },
      error: null,
    }));
    renderPage();
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "password123" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "password123" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    });
    expect(await screen.findByText("Request received")).toBeTruthy();
    // NOTE: fazer-ai/projects#1053. The same answer for an address that already has an account, so the
    // screen names both next steps without saying which one applies.
    expect(
      screen.getByText(/an administrator reviews the request/),
    ).toBeTruthy();
    expect(
      screen.getByText(/If you already have an account, sign in or reset/),
    ).toBeTruthy();
    expect(mockLogin).not.toHaveBeenCalled();
  });

  // NOTE: Codex r2 on #1077. An install with no mail has no reset on the login screen, so none is promised.
  test("with no reset, the pending screen sends an existing account to sign in only", async () => {
    authState.accountVerification = "admin";
    authState.passwordResetEnabled = false;
    mockSignup.mockImplementationOnce(async () => ({
      data: { pending: true as const },
      error: null,
    }));
    renderPage();
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "password123" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "password123" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Create account" }));
    });
    expect(await screen.findByText("Request received")).toBeTruthy();
    expect(
      screen.getByText(/If you already have an account, sign in from/),
    ).toBeTruthy();
    expect(screen.queryByText(/reset/)).toBeNull();
  });

  test("with verification on, the form asks for a code first", async () => {
    renderPage();
    await fillAndContinue();
    expect(mockStart).toHaveBeenCalledTimes(1);
    expect(mockSignup).not.toHaveBeenCalled();
    expect(screen.getByText("Confirm your email")).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#861. Agreeing by going on: the line under the form, by Google or password.
  test("with the legal links set, says that creating the account agrees to both", () => {
    authState.providers = {
      google: { clientId: "client.apps.googleusercontent.com" },
    };
    authState.legal = {
      termsUrl: "https://fazer.ai/termos-projects",
      privacyUrl: "https://fazer.ai/privacidade",
    };
    renderPage();
    expect(
      screen.getByText(/By creating an account, you agree to the/),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Terms of Use" }).getAttribute("href"),
    ).toBe("https://fazer.ai/termos-projects");
    expect(
      screen.getByRole("link", { name: "Privacy Policy" }).getAttribute("href"),
    ).toBe("https://fazer.ai/privacidade");
  });

  // NOTE: Codex r2 on #862. The account is created on the code step, so the line stays under that
  // step's "Create account" too.
  test("keeps the line under the code step, where the account is created", async () => {
    authState.legal = {
      termsUrl: "https://fazer.ai/termos-projects",
      privacyUrl: "https://fazer.ai/privacidade",
    };
    renderPage();
    await fillAndContinue();
    expect(screen.getByText("Confirm your email")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Terms of Use" }).getAttribute("href"),
    ).toBe("https://fazer.ai/termos-projects");
    expect(
      screen.getByRole("link", { name: "Privacy Policy" }).getAttribute("href"),
    ).toBe("https://fazer.ai/privacidade");
  });

  test("without the legal links, the form says nothing about them", () => {
    renderPage();
    expect(screen.queryByText(/you agree to/)).toBeNull();
  });

  test("asks for a code before creating the account, then signs in", async () => {
    exclusiveRuns = 0;
    renderPage();
    await fillAndContinue();

    expect(mockStart).toHaveBeenCalledWith({ email: "new@example.com" }, {});
    expect(mockSignup).not.toHaveBeenCalled();
    expect(screen.getByText("Confirm your email")).toBeTruthy();
    expect(boxes()).toHaveLength(6);

    await typeCode("123456");

    expect(mockSignup).toHaveBeenCalledWith(
      { email: "new@example.com", code: "123456", password: "password123" },
      { fetch: { signal: expect.any(AbortSignal) } },
    );
    expect(mockLogin).toHaveBeenCalledWith(signedUp);
    expect(await screen.findByText("Home page")).toBeTruthy();
    expect(exclusiveRuns).toBe(1);
  });

  // NOTE: Codex r1 on #642. Sent here from the login screen on the way somewhere (a deep link, the
  // MCP authorization endpoint), the visitor lands there once the account exists, and the way back
  // to login keeps it too.
  test("a signup that came with a destination ends there", async () => {
    // NOTE: the destination is validated against the window's origin, which happy-dom leaves at
    // about:blank; handed back below for the next file.
    const happyDOM = (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM;
    happyDOM.setURL("http://localhost/signup");
    try {
      await signupWithDestination();
    } finally {
      happyDOM.setURL("about:blank");
    }
  });

  async function signupWithDestination() {
    renderPage("/signup?redirect=%2Ft%2F42");
    expect(
      screen.getByRole("link", { name: "Login" }).getAttribute("href"),
    ).toBe(`/login?redirect=${encodeURIComponent("/t/42")}`);
    await fillAndContinue();
    await typeCode("123456");
    expect(await screen.findByText("Task page")).toBeTruthy();
  }

  test("a wrong code stays on the code step and clears the boxes", async () => {
    mockSignup.mockResolvedValueOnce({
      data: null,
      error: { status: 400, value: { error: "Invalid or expired code." } },
    });
    renderPage();
    await fillAndContinue();
    await typeCode("000000");

    expect(screen.getByText("Invalid or expired code.")).toBeTruthy();
    expect(boxes().every((box) => (box as HTMLInputElement).value === "")).toBe(
      true,
    );
    expect(mockLogin).not.toHaveBeenCalled();
  });

  test("an address that got an account meanwhile points to login", async () => {
    mockSignup.mockResolvedValueOnce({
      data: null,
      error: {
        status: 409,
        value: { error: "This email already has an account." },
      },
    });
    renderPage();
    await fillAndContinue();
    await typeCode("123456");

    const alert = screen
      .getAllByRole("alert")
      .find((el) => el.textContent?.includes("already has an account"));
    expect(alert).toBeTruthy();
    expect(alert?.querySelector('a[href="/login"]')).toBeTruthy();
  });

  // NOTE: Codex r2 on #642. Inside a frame (collab's panel) Google's widget cannot be trusted to
  // hand the credential back, so signup offers the new tab the login screen does.
  test("inside a frame, Google gives way to a sign-in in a new tab", () => {
    authState.providers = {
      google: { clientId: "client.apps.googleusercontent.com" },
    };
    framed = true;
    try {
      renderPage();
      expect(
        screen.getByRole("button", { name: "Sign in to projects" }),
      ).toBeTruthy();
    } finally {
      framed = false;
    }
  });

  // NOTE: Codex r4 on #642. Asking for a code signs nobody in, so a Google credential that lands
  // while it is out is used rather than dropped.
  test("a Google credential that lands while a code is being asked for signs in", async () => {
    authState.providers = {
      google: { clientId: "client.apps.googleusercontent.com" },
    };
    mockGoogleSignIn.mockClear();
    let finish: (value: unknown) => void = () => {};
    mockStart.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve as (value: unknown) => void;
        }),
    );
    renderPage();
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "password123" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "password123" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(mockStart).toHaveBeenCalled());
    googleOnCredential?.("google-credential");
    expect(mockGoogleSignIn).toHaveBeenCalledWith("google-credential");
    await act(async () => {
      finish({ data: { success: true, resendAfterSeconds: 60 }, error: null });
    });
  });

  test("mismatched passwords never ask for a code", async () => {
    renderPage();
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: "password123" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "password999" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    });
    expect(mockStart).not.toHaveBeenCalled();
    expect(screen.getByText("Passwords do not match")).toBeTruthy();
  });

  test("a password over the server's limit never asks for a code", async () => {
    renderPage();
    const tooLong = "x".repeat(257);
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "new@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: tooLong },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: tooLong },
    });
    // NOTE: a submit event, not a click: a browser skips constraint validation
    // for autofilled or scripted values, which is the case the explicit check
    // covers; happy-dom would otherwise block the click on maxLength itself.
    await act(async () => {
      fireEvent.submit(
        screen
          .getByRole("button", { name: "Continue" })
          .closest("form") as HTMLFormElement,
      );
    });
    expect(mockStart).not.toHaveBeenCalled();
    expect(screen.getByText("Must be at most 256 characters")).toBeTruthy();
  });

  test("without a mail provider the password form is hidden, Google stays", () => {
    authState.passwordSignupEnabled = false;
    authState.providers = { google: { clientId: "client-id" } };
    renderPage();
    expect(screen.getByText("Create Account")).toBeTruthy();
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  test("with neither a password form nor Google, goes to login", () => {
    authState.passwordSignupEnabled = false;
    renderPage();
    expect(screen.getByText("Login page")).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#650. An invite admits the account of its address with sign-up closed:
  // on the way back to one, the form is offered (mail permitting) and the token goes with the code
  // request and the sign-up, which then lands on the invite to accept it.
  const INVITE = "A".repeat(43);
  const toInvite = `/signup?redirect=${encodeURIComponent(`/convite/${INVITE}`)}`;
  // NOTE: the destination is validated against the window's origin, about:blank under happy-dom,
  // as in the test of a destination above.
  const atOrigin = async (run: () => Promise<void> | void) => {
    const happyDOM = (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM;
    happyDOM.setURL("http://localhost/signup");
    try {
      await run();
    } finally {
      happyDOM.setURL("about:blank");
    }
  };

  test("with sign-up closed, the way back to an invite offers the form and sends the token", async () => {
    authState.signupEnabled = false;
    authState.passwordSignupEnabled = false;
    authState.passwordResetEnabled = true;
    await atOrigin(async () => {
      renderPage(toInvite);
      await fillAndContinue();
      expect(mockStart).toHaveBeenCalledWith(
        {
          email: "new@example.com",
          inviteToken: INVITE,
        },
        {},
      );
      await typeCode("123456");
      expect(mockSignup).toHaveBeenCalledWith(
        {
          email: "new@example.com",
          code: "123456",
          password: "password123",
          inviteToken: INVITE,
        },
        { fetch: { signal: expect.any(AbortSignal) } },
      );
      expect(await screen.findByText("Invite page")).toBeTruthy();
    });
  });

  test("with sign-up closed and no mail, an invite offers only Google, and nothing without one", async () => {
    authState.signupEnabled = false;
    authState.passwordSignupEnabled = false;
    authState.passwordResetEnabled = false;
    authState.providers = { google: { clientId: "client-id" } };
    await atOrigin(() => {
      renderPage(toInvite);
      expect(screen.getByText("Create Account")).toBeTruthy();
      expect(screen.queryByLabelText("Email")).toBeNull();
      cleanup();
      renderPage(
        `/signup?redirect=${encodeURIComponent("/convite/curto-demais")}`,
      );
      expect(screen.getByText("Login page")).toBeTruthy();
    });
  });
});
