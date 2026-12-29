/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

const mockLogin = mock((_: unknown) => {});

interface AuthUser {
  id: string;
  email: string | null;
  name: string | null;
  role: string;
}

let authState: {
  passwordLoginEnabled?: boolean;
  user: AuthUser | null;
  providers: {
    google?: { clientId: string; flow?: "code" | "id_token" };
  };
  login: typeof mockLogin;
  refresh?: () => Promise<void>;
  signupEnabled?: boolean;
  passwordSignupEnabled?: boolean;
  codeSignInEnabled?: boolean;
  codeSignupEnabled?: boolean;
  legal?: { termsUrl: string | null; privacyUrl: string | null };
};

type CodeAnswer = {
  data: Record<string, unknown> | null;
  error: { status: number; value: unknown } | null;
};
const mockCodePost = mock(
  async (_body: unknown): Promise<CodeAnswer> => ({
    data: { success: true, resendAfterSeconds: 60 },
    error: null,
  }),
);
const mockCodeVerifyPost = mock(
  async (_body: unknown, _options?: unknown): Promise<CodeAnswer> => ({
    data: { user: USER_FOR_API },
    error: null,
  }),
);

const mockLoginPost = mock(
  async (_body: { email: string; password: string }): Promise<unknown> => ({
    data: { user: USER_FOR_API },
    error: null,
  }),
);
const USER_FOR_API = {
  id: "u1",
  email: "a@example.com",
  name: "A",
  role: "USER",
  avatarUrl: null,
};
const mockPasskeyOptions = mock(async () => ({
  data: { challengeId: "c1", options: { challenge: "Y2hhbGxlbmdl" } },
  error: null,
}));
const mockPasskeyLogin = mock(
  async (_body: unknown) =>
    ({ data: null, error: null }) as {
      data: { user: AuthUser } | null;
      error: { status: number; value?: { error?: string } } | null;
    },
);

const mockTwoFactorPost = mock(
  async (_body: { token: string; code: string }) =>
    ({ data: null, error: null }) as {
      data: { user: AuthUser } | null;
      error: { status: number; value?: { error?: string } } | null;
    },
);

// NOTE: happy-dom has no WebAuthn. Defining PublicKeyCredential is what
// `browserSupportsWebAuthn()` checks, and `navigator.credentials.get` is the
// browser's dialog: whatever it resolves or throws is what the person did.
function stubWebAuthn(get: () => Promise<unknown>) {
  const g = globalThis as { PublicKeyCredential?: unknown };
  g.PublicKeyCredential = class {};
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { get },
  });
}

function unstubWebAuthn() {
  delete (globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential;
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: undefined,
  });
}

const bytes = (text: string) => new TextEncoder().encode(text).buffer;
const assertion = () =>
  Promise.resolve({
    id: "cred",
    rawId: bytes("cred"),
    type: "public-key",
    response: {
      authenticatorData: bytes("ad"),
      clientDataJSON: bytes("cd"),
      signature: bytes("sig"),
      userHandle: bytes("1"),
    },
    getClientExtensionResults: () => ({}),
    authenticatorAttachment: "platform",
  });

// NOTE: a browser with conditional mediation (#299): every
// `navigator.credentials.get` waits until the test settles it or the page
// aborts it, which is what the browser does with a request the person has not
// answered. `calls` lists them in order, with the mediation each asked for.
type GetCall = {
  mediation?: string;
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};
function stubAutofill(available: () => Promise<boolean> = async () => true) {
  const calls: GetCall[] = [];
  const g = globalThis as { PublicKeyCredential?: unknown };
  g.PublicKeyCredential = Object.assign(function PublicKeyCredential() {}, {
    isConditionalMediationAvailable: available,
  });
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: {
      get: (opts: { mediation?: string; signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          calls.push({
            mediation: opts.mediation,
            signal: opts.signal,
            resolve,
            reject,
          });
          opts.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    },
  });
  return calls;
}
const conditional = (calls: GetCall[]) =>
  calls.filter((c) => c.mediation === "conditional");

await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        // NOTE: fazer-ai/projects#650. The invite a sign-in is on its way to, as its page reads it.
        invites: (_: { token: string }) => ({
          get: async () => ({
            data: { state: "open", email: "n***@example.com" },
            error: null,
          }),
        }),
        login: { post: mockLoginPost, "2fa": { post: mockTwoFactorPost } },
        code: Object.assign(
          { post: mockCodePost },
          { verify: { post: mockCodeVerifyPost } },
        ),
        passkeys: {
          login: Object.assign(
            { post: mockPasskeyLogin },
            { options: { post: mockPasskeyOptions } },
          ),
        },
      },
    },
  },
});

// NOTE: `signInExclusive` counted: a sign-in from the form runs under the lock every logout takes
// (Codex r1 on #642). The lock itself is tested in AuthContext's own files.
let exclusiveRuns = 0;
// NOTE: fazer-ai/projects#1566. What a sign-in that leaves the page waits for first, a sign-out left pending.
const pendingLogout: { settle: () => Promise<void> } = {
  settle: async () => {},
};

await stubModule("@/client/contexts/AuthContext", {
  // NOTE: fazer-ai/projects#1032. The two switches default to the template's on, as AuthContext's state
  // does; a test of the off state sets them in `authState`.
  useAuth: () => ({
    passwordLoginEnabled: true,
    accountVerification: "email" as const,
    codeSignInEnabled: false,
    codeSignupEnabled: false,
    ...authState,
  }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
  settlePendingLogout: () => pendingLogout.settle(),
  signInExclusive: <T,>(run: (signal: AbortSignal) => Promise<T>) => {
    exclusiveRuns += 1;
    return run(new AbortController().signal);
  },
});

await stubModule("@/client/contexts/ThemeContext", {
  useThemedAsset: (path: string) => ({ src: path }),
  // NOTE: consumed transitively by the `@/client/components` barrel LoginPage
  // imports from, same reason as SetupPage.test.tsx.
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

// NOTE: The real hook drives Google's own button, which needs the GSI script
// and never renders under jsdom/happy-dom. Stubbed here to capture the
// `redirectTo` LoginPage computes and hands it, proving the wiring without
// simulating the button itself.
let capturedRedirectTo: string | undefined;
let googleOnError: ((message: string) => void) | null = null;
const mockGoogleSignIn = mock(async (_credential: string) => {});
const mockGoogleCodeSignIn = mock(async (_code: string) => {});

await stubModule("@/client/hooks/useGoogleSignIn", {
  useGoogleSignIn: ({
    redirectTo,
    onError,
  }: {
    redirectTo?: string;
    onError: (message: string) => void;
  }) => {
    capturedRedirectTo = redirectTo;
    googleOnError = onError;
    return {
      pending: false,
      signIn: mockGoogleSignIn,
      signInWithCode: mockGoogleCodeSignIn,
    };
  },
});

// NOTE: The real button loads Google's GSI script, which never runs under happy-dom. The stub
// renders a marker in its place so the tests can assert where the button sits and hand a
// credential to the page the way Google's callback would.
let googleOnCredential: ((credential: string) => void) | null = null;
let googleButtonOnError: (() => void) | null = null;
await stubModule("@/client/components/GoogleSignInButton", {
  GoogleSignInButton: ({
    onCredential,
    onError,
  }: {
    onCredential: (credential: string) => void;
    onError: () => void;
  }) => {
    googleOnCredential = onCredential;
    googleButtonOnError = onError;
    return <div data-testid="google-button" />;
  },
});

// NOTE: fazer-ai/projects#239. The code client's button loads the same GSI script, so it is stubbed
// the same way; the tests hand it a code the way Google's popup callback would.
let googleOnCode: ((code: string) => void) | null = null;
await stubModule("@/client/components/GoogleCodeSignInButton", {
  GoogleCodeSignInButton: ({
    onCode,
    onError,
  }: {
    onCode: (code: string) => void;
    onError: () => void;
  }) => {
    googleOnCode = onCode;
    googleButtonOnError = onError;
    return <div data-testid="google-code-button" />;
  },
});

const { LoginPage } = await import("@/client/pages/LoginPage");

const USER: AuthUser = {
  id: "u1",
  email: "a@example.com",
  name: "A",
  role: "USER",
};

function TaskPage() {
  return <div>Task page</div>;
}

function ForgotProbe() {
  const location = useLocation();
  return <div>{`Forgot page ${JSON.stringify(location.state)}`}</div>;
}

function renderAt(
  path: string | string[] | { pathname: string; state: unknown },
  initialIndex?: number,
) {
  return render(
    <MemoryRouter
      initialEntries={Array.isArray(path) ? path : [path as string]}
      initialIndex={initialIndex}
    >
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/t/:id" element={<TaskPage />} />
        <Route path="/" element={<div>Home page</div>} />
        <Route path="/forgot-password" element={<ForgotProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

// NOTE: from bunfire with the passkey and two-step tests (fazer-ai/projects#633).
async function submitLogin() {
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: "a@example.com" },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: "password123" },
  });
  // NOTE: `handleSubmit` awaits `mockLoginPost` before updating state
  // (`login`, `navigate`); awaiting its recorded return value inside `act`
  // flushes that continuation instead of letting it land outside any act
  // boundary (see ConfirmDialog.test.tsx for the same pattern).
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    await mockLoginPost.mock.results.at(-1)?.value;
  });
}

// NOTE: the URL set below is the one happy-dom window every later file shares; left on
// http://localhost/login, it changed how the Back guard's traversal lands in TaskPanel.test.tsx under
// `--randomize` (fazer-ai/projects#120). Hand the default back when this file ends.
afterAll(() => {
  (
    window as unknown as { happyDOM: { setURL: (url: string) => void } }
  ).happyDOM.setURL("about:blank");
});

describe("LoginPage", () => {
  beforeEach(() => {
    // NOTE: happy-dom defaults to an opaque `about:blank` origin
    // (`window.location.origin === "null"`), but LoginPage resolves
    // `?redirect=` against the real origin, so the test needs one.
    (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM.setURL("http://localhost/login");
    authState = {
      user: null,
      providers: { google: { clientId: "client.apps.googleusercontent.com" } },
      login: mockLogin,
    };
    mockLogin.mockClear();
    mockGoogleSignIn.mockClear();
    mockGoogleCodeSignIn.mockClear();
    googleOnCode = null;
    capturedRedirectTo = undefined;
    googleOnError = null;
    googleOnCredential = null;
  });

  afterEach(() => {
    cleanup();
  });

  test("the screen is exactly the viewport tall and scrolls inside, so the document never scrolls and a short window still reaches the sign-in (fazer-ai/projects#108)", () => {
    const { container } = renderAt("/login");
    const screenBox = container.firstElementChild as Element;
    const classes = (element: Element) =>
      (element.getAttribute("class") ?? "").split(/\s+/);
    // NOTE: `min-h-dvh` let a card taller than a short window (a phone with the keyboard up) make
    // the document taller than the viewport; `justify-center` in a box that scrolls would push the
    // card's top out of reach, so the card centers itself with `my-auto` instead.
    expect(classes(screenBox)).toEqual(
      expect.arrayContaining(["h-dvh", "overflow-y-auto"]),
    );
    expect(classes(screenBox)).not.toContain("min-h-dvh");
    expect(classes(screenBox)).not.toContain("justify-center");
    expect(classes(screenBox.firstElementChild as Element)).toContain(
      "my-auto",
    );
  });

  // NOTE: fazer-ai/projects#650. On the way back to an invite, the sign-in says which address it is
  // for, masked as the invite's page shows it, and fills in nothing: the full address would be handed
  // to whoever holds the link.
  test("on its way to an invite, it names the invite's address masked and leaves the field empty", async () => {
    renderAt(
      `/login?redirect=${encodeURIComponent(`/convite/${"T".repeat(43)}`)}`,
    );
    // NOTE: this file's i18n does not interpolate; the address itself is InviteSignInNote's test.
    expect(await screen.findByText(/^This invite is for/)).toBeTruthy();
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("");
  });

  test("with no invite in its redirect, it names none", async () => {
    renderAt("/login?redirect=%2Ft%2F42");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(/This invite is for/)).toBeNull();
  });

  // NOTE: fazer-ai/projects#861. The footer links both pages, only when they are set.
  test("links the terms of use and the privacy policy in the footer when they are set", () => {
    renderAt("/login");
    expect(screen.queryByRole("link", { name: "Terms of Use" })).toBeNull();
    cleanup();
    authState.legal = {
      termsUrl: "https://fazer.ai/termos-projects",
      privacyUrl: "https://fazer.ai/privacidade",
    };
    renderAt("/login");
    for (const [name, href] of [
      ["Terms of Use", "https://fazer.ai/termos-projects"],
      ["Privacy Policy", "https://fazer.ai/privacidade"],
    ] as const) {
      const link = screen.getByRole("link", { name });
      expect(link.getAttribute("href")).toBe(href);
      expect(link.getAttribute("target")).toBe("_blank");
    }
  });

  // NOTE: fazer-ai/projects#1032, as the template's #331. Off, the page offers Google and the passkey only.
  test("with password sign-in off, there is no password form, only Google", () => {
    authState.passwordLoginEnabled = false;
    const { container } = renderAt("/login");
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(screen.queryByRole("link", { name: "Forgot password?" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Login" })).toBeNull();
    expect(screen.getByTestId("google-button")).toBeTruthy();
  });

  test("defaults to / when there is no redirect param", () => {
    renderAt("/login");
    expect(capturedRedirectTo).toBe("/");
  });

  test("resolves a same-origin redirect param and hands it to Google sign-in", () => {
    renderAt("/login?redirect=%2Ft%2F42");
    expect(capturedRedirectTo).toBe("/t/42");
  });

  test.each([
    ["an absolute URL", "https%3A%2F%2Fevil.example"],
    ["a protocol-relative URL", "%2F%2Fevil.example"],
    ["a backslash treated as a slash", "%2F%5Cevil.example"],
  ])("falls back to / for %s", (_label, encodedRedirect) => {
    renderAt(`/login?redirect=${encodedRedirect}`);
    expect(capturedRedirectTo).toBe("/");
  });

  test("an already-authenticated visitor is sent straight to the deep link", () => {
    authState.user = USER;
    renderAt("/login?redirect=%2Ft%2F42");
    expect(screen.getByText("Task page")).toBeDefined();
  });

  test("an already-authenticated visitor coming from the MCP authorization endpoint goes back to it with a full navigation (fazer-ai/projects#190)", async () => {
    authState.user = USER;
    const replace = spyOn(window.location, "replace").mockImplementation(
      () => {},
    );
    try {
      renderAt(
        `/login?redirect=${encodeURIComponent("/api/mcp/oauth/authorize?client_id=x&state=y")}`,
      );
      await waitFor(() =>
        expect(replace).toHaveBeenCalledWith(
          "/api/mcp/oauth/authorize?client_id=x&state=y",
        ),
      );
      expect(screen.queryByText("Home page")).toBeNull();
    } finally {
      replace.mockRestore();
    }
  });

  test("an already-authenticated visitor with a malicious redirect lands on /", () => {
    authState.user = USER;
    renderAt("/login?redirect=https%3A%2F%2Fevil.example");
    expect(screen.getByText("Home page")).toBeDefined();
  });

  test("a Google credential goes to the sign-in hook", async () => {
    renderAt("/login");

    await act(async () => {
      googleOnCredential?.("google-credential");
    });

    expect(mockGoogleSignIn).toHaveBeenCalledWith("google-credential");
  });

  // NOTE: the server refuses a first-time Google account outside ALLOWED_SIGNUP_DOMAINS with 400
  // and this message; the hook hands it to the page, which must show it rather than swallow it.
  test("a refused Google sign-in shows the server's reason on the login screen", () => {
    renderAt("/login");

    act(() => {
      googleOnError?.("This email is not allowed to sign up");
    });

    expect(
      screen.getByText("This email is not allowed to sign up"),
    ).toBeDefined();
  });

  test("a Google button that fails to draw keeps the reason, and the code button's failure replaces it", () => {
    renderAt("/login");
    act(() => googleButtonOnError?.());
    expect(screen.getByText("Google sign-in failed")).toBeDefined();
    act(() => googleOnError?.("This email is not allowed to sign up"));
    act(() => googleButtonOnError?.());
    expect(
      screen.getByText("This email is not allowed to sign up"),
    ).toBeDefined();
    cleanup();

    authState.providers = { google: { clientId: "cid", flow: "code" } };
    renderAt("/login");
    act(() => googleOnError?.("This email is not allowed to sign up"));
    act(() => googleButtonOnError?.());
    expect(screen.getByText("Google sign-in failed")).toBeDefined();
  });
});

// NOTE: fazer-ai/projects#632. The email and password form, ported from bunfire, next to Google.
describe("LoginPage with a password", () => {
  beforeEach(() => {
    (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM.setURL("http://localhost/login");
    authState = {
      user: null,
      providers: { google: { clientId: "client.apps.googleusercontent.com" } },
      login: mockLogin,
      signupEnabled: false,
      passwordSignupEnabled: false,
    };
    mockLogin.mockClear();
    mockLoginPost.mockClear();
    mockGoogleSignIn.mockClear();
    googleOnCredential = null;
  });

  afterEach(() => {
    cleanup();
  });

  const fill = (password = "password123") => {
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "a@example.com" },
    });
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: password },
    });
  };

  // NOTE: the request goes out under the session lock (`signInExclusive`), a tick after the click.
  async function submit() {
    const before = mockLoginPost.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    await waitFor(() =>
      expect(mockLoginPost.mock.calls.length).toBeGreaterThan(before),
    );
    await act(async () => {
      await mockLoginPost.mock.results.at(-1)?.value;
    });
  }

  test("the form sits next to Google, and without Google it is still there", () => {
    renderAt("/login");
    expect(screen.getByLabelText("Email")).toBeDefined();
    expect(screen.getByLabelText("Password")).toBeDefined();
    expect(screen.getByTestId("google-button")).toBeDefined();
    cleanup();

    authState.providers = {};
    renderAt("/login");
    expect(screen.getByLabelText("Password")).toBeDefined();
    expect(screen.queryByTestId("google-button")).toBeNull();
  });

  test("a password login signs in and goes to the deep link", async () => {
    exclusiveRuns = 0;
    renderAt("/login?redirect=%2Ft%2F42");
    fill();
    await submit();

    expect(mockLoginPost).toHaveBeenCalledWith(
      { email: "a@example.com", password: "password123" },
      { fetch: { signal: expect.any(AbortSignal) } },
    );
    expect(mockLogin).toHaveBeenCalledWith(USER_FOR_API);
    expect(await screen.findByText("Task page")).toBeDefined();
    expect(exclusiveRuns).toBeGreaterThan(0);
  });

  test("a refused password shows the server's message and signs nobody in", async () => {
    mockLoginPost.mockImplementationOnce(async () => ({
      data: null,
      error: { status: 401, value: { error: "Invalid email or password" } },
    }));
    renderAt("/login");
    fill("wrong-password");
    await submit();

    expect(screen.getByText("Invalid email or password")).toBeDefined();
    expect(mockLogin).not.toHaveBeenCalled();
  });

  // NOTE: the Google button stays live during a password login (disabling it would tear the GIS
  // widget down and rebuild it), so a credential can land then; dropping it would leave the person
  // signed in at Google but not here.
  test("a Google credential that lands during a failing password login is used afterwards", async () => {
    let finish: (value: unknown) => void = () => {};
    mockLoginPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderAt("/login");
    fill("wrong-password");
    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    googleOnCredential?.("google-credential");
    await waitFor(() => expect(mockLoginPost).toHaveBeenCalled());
    expect(mockGoogleSignIn).not.toHaveBeenCalled();

    await act(async () => {
      finish({ data: null, error: { value: { error: "Invalid" } } });
    });

    expect(mockGoogleSignIn).toHaveBeenCalledWith("google-credential");
  });

  test("a queued Google credential is dropped when the password login succeeds", async () => {
    let finish: (value: unknown) => void = () => {};
    mockLoginPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderAt("/login");
    fill();
    fireEvent.click(screen.getByRole("button", { name: "Login" }));
    googleOnCredential?.("google-credential");
    await waitFor(() => expect(mockLoginPost).toHaveBeenCalled());

    await act(async () => {
      finish({ data: { user: USER_FOR_API }, error: null });
    });

    expect(mockLogin).toHaveBeenCalledWith(USER_FOR_API);
    expect(mockGoogleSignIn).not.toHaveBeenCalled();
  });

  // NOTE: Codex r1 on #642. The MCP authorization endpoint sends an anonymous browser here with
  // itself as `redirect`; one who signs up instead must still end there.
  test("the signup link keeps where the visitor was going", () => {
    authState.signupEnabled = true;
    authState.passwordSignupEnabled = true;
    renderAt(
      "/login?redirect=%2Fapi%2Fmcp%2Foauth%2Fauthorize%3Fclient_id%3Dc1",
    );
    expect(
      screen.getByRole("link", { name: "Sign Up" }).getAttribute("href"),
    ).toBe(
      `/signup?redirect=${encodeURIComponent("/api/mcp/oauth/authorize?client_id=c1")}`,
    );
    cleanup();
    renderAt("/login");
    expect(
      screen.getByRole("link", { name: "Sign Up" }).getAttribute("href"),
    ).toBe("/signup");
  });

  test("the forgot-password link carries the typed email in the router state", () => {
    renderAt("/login");
    fill();
    fireEvent.click(screen.getByRole("link", { name: "Forgot password?" }));
    expect(
      screen.getByText('Forgot page {"email":"a@example.com"}'),
    ).toBeDefined();
  });

  test("coming back from a reset, the page confirms it and fills the email", () => {
    renderAt({
      pathname: "/login",
      state: { notice: "passwordReset", email: "a@example.com" },
    });
    expect(screen.getByRole("status").textContent).toContain(
      "Your password has changed",
    );
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe(
      "a@example.com",
    );
  });

  test("marks the password as the saved one, so a password manager fills it", () => {
    renderAt("/login");
    expect(screen.getByLabelText("Password").getAttribute("autocomplete")).toBe(
      "current-password",
    );
  });

  // NOTE: signup open with no way in (no mail provider for the code, no Google) would be a link to
  // a page that bounces straight back.
  test("links to signup only when there is a way to sign up", () => {
    authState.providers = {};
    authState.signupEnabled = true;
    renderAt("/login");
    expect(screen.queryByRole("link", { name: "Sign Up" })).toBeNull();
    cleanup();

    authState.passwordSignupEnabled = true;
    renderAt("/login");
    expect(screen.getByRole("link", { name: "Sign Up" })).toBeDefined();
  });
});

// NOTE: fazer-ai/projects#239. `/auth/me` says which Google client to load: the code client when
// the server holds a client secret, the ID-token button otherwise (and when an older server sends no
// `flow` at all).
describe("LoginPage picks the Google client the server asks for", () => {
  beforeEach(() => {
    (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM.setURL("http://localhost/login");
    mockGoogleSignIn.mockClear();
    mockGoogleCodeSignIn.mockClear();
    googleOnCode = null;
    googleOnCredential = null;
  });

  afterEach(() => {
    cleanup();
  });

  const withFlow = (flow?: "code" | "id_token") => {
    authState = {
      user: null,
      providers: {
        google: {
          clientId: "client.apps.googleusercontent.com",
          ...(flow ? { flow } : {}),
        },
      },
      login: mockLogin,
    };
  };

  test("flow code renders the code client and hands its code to the code sign-in", async () => {
    withFlow("code");
    renderAt("/login");

    expect(screen.getByTestId("google-code-button")).toBeDefined();
    expect(screen.queryByTestId("google-button")).toBeNull();

    await act(async () => {
      googleOnCode?.("4/code");
    });

    expect(mockGoogleCodeSignIn).toHaveBeenCalledWith("4/code");
    expect(mockGoogleSignIn).not.toHaveBeenCalled();
  });

  test.each([
    ["flow id_token", "id_token" as const],
    ["no flow", undefined],
  ])("%s renders the ID-token button", (_label, flow) => {
    withFlow(flow);
    renderAt("/login");

    expect(screen.getByTestId("google-button")).toBeDefined();
    expect(screen.queryByTestId("google-code-button")).toBeNull();
  });

  // NOTE: inside the collab's iframe Google's button is not offered: the frame opens /login in a
  // tab of its own and follows the session once it exists.
  describe("inside a frame", () => {
    const realTop = Object.getOwnPropertyDescriptor(window, "top");
    let openSpy: ReturnType<typeof spyOn<Window, "open">>;
    const mockRefresh = mock(async () => {});

    beforeEach(() => {
      Object.defineProperty(window, "top", {
        configurable: true,
        get: () => ({}),
      });
      openSpy = spyOn(window, "open").mockImplementation(() => null);
      mockRefresh.mockClear();
      mockRefresh.mockImplementation(async () => {});
      withFlow();
      authState = { ...authState, refresh: mockRefresh };
    });

    afterEach(() => {
      openSpy.mockRestore();
      if (realTop) Object.defineProperty(window, "top", realTop);
    });

    test("shows the button that opens the sign-in in a new tab, and no Google button", () => {
      renderAt("/login?redirect=%2Ft%2F42");
      expect(screen.queryByTestId("google-button")).toBeNull();
      expect(screen.queryByTestId("google-code-button")).toBeNull();

      act(() => {
        screen.getByRole("button", { name: "Sign in to projects" }).click();
      });

      expect(openSpy).toHaveBeenCalledWith(
        "/login?redirect=%2Ft%2F42",
        "_blank",
        "noopener",
      );
      expect(screen.getByRole("status").textContent).toContain(
        "Sign in on the tab that opened",
      );
    });

    test("rereads the session when the frame gets focus back, and only after the tab was opened", async () => {
      renderAt("/login");
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(mockRefresh).not.toHaveBeenCalled();

      act(() => {
        screen.getByRole("button", { name: "Sign in to projects" }).click();
      });
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(mockRefresh).toHaveBeenCalledTimes(1);
    });

    test("never starts a second read while one is still answering, so an old answer cannot land last", async () => {
      let answer: () => void = () => {};
      mockRefresh.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            answer = resolve;
          }),
      );
      renderAt("/login");
      act(() => {
        screen.getByRole("button", { name: "Sign in to projects" }).click();
      });
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(mockRefresh).toHaveBeenCalledTimes(1);
      await act(async () => {
        answer();
      });
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(mockRefresh).toHaveBeenCalledTimes(2);
    });

    test("once the session shows up the page moves on to the redirect", async () => {
      const { rerender } = renderAt("/login?redirect=%2Ft%2F42");
      authState = { ...authState, user: USER };
      rerender(
        <MemoryRouter initialEntries={["/login?redirect=%2Ft%2F42"]}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/t/:id" element={<TaskPage />} />
          </Routes>
        </MemoryRouter>,
      );
      await waitFor(() => expect(screen.getByText("Task page")).toBeDefined());
    });
  });

  test("outside a frame the Google button is there and the new-tab button is not", () => {
    withFlow();
    renderAt("/login");
    expect(screen.getByTestId("google-button")).toBeDefined();
    expect(
      screen.queryByRole("button", { name: "Sign in to projects" }),
    ).toBeNull();
  });
});

// NOTE: fazer-ai/projects#633, ported from bunfire: the passkey sign-in and the code step of two-step
// verification.
describe("LoginPage with a passkey or a second factor", () => {
  beforeEach(() => {
    (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM.setURL("http://localhost/login");
    authState = {
      user: null,
      providers: {},
      login: mockLogin,
      signupEnabled: false,
      passwordSignupEnabled: false,
    };
    mockLogin.mockClear();
    mockLoginPost.mockClear();
    mockTwoFactorPost.mockClear();
    mockGoogleSignIn.mockClear();
    googleOnCredential = null;
  });

  afterEach(() => {
    cleanup();
  });

  describe("passkey sign-in", () => {
    beforeEach(() => {
      mockPasskeyLogin.mockClear();
      mockPasskeyOptions.mockClear();
    });
    afterEach(unstubWebAuthn);

    // NOTE: Codex r1 on fazer-ai/projects#633. Inside a frame of another origin the ceremony needs
    // the page around it to delegate WebAuthn, so the frame offers the new tab instead, as it does
    // for Google.
    test("inside a frame there is no passkey button and no autofill, and the new tab is offered", () => {
      const realTop = Object.getOwnPropertyDescriptor(window, "top");
      Object.defineProperty(window, "top", {
        configurable: true,
        get: () => ({}),
      });
      const calls = stubAutofill();
      try {
        renderAt("/login");
        expect(
          screen.queryByRole("button", { name: "Sign in with a passkey" }),
        ).toBeNull();
        expect(
          screen.getByRole("button", { name: "Sign in to projects" }),
        ).toBeDefined();
        expect(conditional(calls)).toHaveLength(0);
      } finally {
        if (realTop) Object.defineProperty(window, "top", realTop);
      }
    });

    test("offers no passkey button in a browser without WebAuthn", () => {
      renderAt("/login");
      expect(
        screen.queryByRole("button", { name: "Sign in with a passkey" }),
      ).toBeNull();
    });

    test("signs in and lands on the redirect target", async () => {
      stubWebAuthn(assertion);
      mockPasskeyLogin.mockImplementationOnce(async () => ({
        data: { user: USER },
        error: null,
      }));
      renderAt("/login?redirect=/t/1");
      const before = exclusiveRuns;
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Sign in with a passkey" }),
        );
      });
      await waitFor(() => expect(screen.getByText("Task page")).toBeDefined());
      expect(mockLogin).toHaveBeenCalledWith(USER);
      // NOTE: the verify that sets the cookie runs under the lock every logout takes, as the
      // password sign-in does.
      expect(exclusiveRuns).toBe(before + 1);
    });

    // NOTE: the browser reports a closed dialog, a timeout and "no passkey
    // for this site" all as NotAllowedError; none is the person's mistake.
    test("closing the browser's dialog shows nothing", async () => {
      stubWebAuthn(() =>
        Promise.reject(new DOMException("cancelled", "NotAllowedError")),
      );
      renderAt("/login");
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Sign in with a passkey" }),
        );
      });
      await waitFor(() =>
        expect(
          (
            screen.getByRole("button", {
              name: "Sign in with a passkey",
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(false),
      );
      expect(mockPasskeyLogin).not.toHaveBeenCalled();
      expect(screen.queryByText(/could not sign in/i)).toBeNull();
      expect(mockLogin).not.toHaveBeenCalled();
    });

    // NOTE: the Google button stays live during a passkey attempt, so a
    // credential can land then; dropping it would leave the person signed in
    // at Google but not here.
    test("a Google credential that lands during a cancelled passkey attempt is used afterwards", async () => {
      authState = { ...authState, providers: { google: { clientId: "cid" } } };
      let cancel: (reason: unknown) => void = () => {};
      stubWebAuthn(
        () =>
          new Promise((_, reject) => {
            cancel = reject;
          }),
      );
      renderAt("/login");
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Sign in with a passkey" }),
        );
      });
      await waitFor(() => expect(mockPasskeyOptions).toHaveBeenCalled());
      googleOnCredential?.("google-credential");
      expect(mockGoogleSignIn).not.toHaveBeenCalled();
      await act(async () => {
        cancel(new DOMException("cancelled", "NotAllowedError"));
      });
      await waitFor(() =>
        expect(mockGoogleSignIn).toHaveBeenCalledWith("google-credential"),
      );
    });

    // NOTE: Codex r7 on fazer-ai/projects#633. Options that land after the person followed a link
    // away open no dialog on the next page.
    test("leaving the page while the options are on their way opens no passkey dialog", async () => {
      const get = mock(assertion);
      stubWebAuthn(get);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockPasskeyOptions.mockImplementationOnce(async () => {
        await gate;
        return {
          data: { challengeId: "c1", options: { challenge: "Y2hhbGxlbmdl" } },
          error: null,
        };
      });
      renderAt("/login");
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Sign in with a passkey" }),
        );
      });
      await waitFor(() => expect(mockPasskeyOptions).toHaveBeenCalled());
      await act(async () => {
        fireEvent.click(screen.getByRole("link", { name: "Forgot password?" }));
      });
      expect(screen.getByText(/Forgot page/)).toBeDefined();
      await act(async () => {
        release();
        await gate;
      });
      expect(get).not.toHaveBeenCalled();
      expect(mockPasskeyLogin).not.toHaveBeenCalled();
      expect(screen.getByText(/Forgot page/)).toBeDefined();
    });

    test("a passkey the server refuses shows the server's reason", async () => {
      stubWebAuthn(assertion);
      mockPasskeyLogin.mockImplementationOnce(async () => ({
        data: null,
        error: { status: 401, value: { error: "Not linked to any account" } },
      }));
      renderAt("/login");
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Sign in with a passkey" }),
        );
      });
      await waitFor(() =>
        expect(screen.getByText("Not linked to any account")).toBeDefined(),
      );
      expect(mockLogin).not.toHaveBeenCalled();
    });
  });
  describe("passkey in the email autofill", () => {
    beforeEach(() => {
      mockPasskeyLogin.mockClear();
      mockPasskeyOptions.mockClear();
      mockLoginPost.mockClear();
    });
    afterEach(unstubWebAuthn);

    test("the email field offers saved passkeys, and picking one signs in", async () => {
      const calls = stubAutofill();
      mockPasskeyLogin.mockImplementationOnce(async () => ({
        data: { user: USER },
        error: null,
      }));
      renderAt("/login?redirect=/t/1");
      expect(screen.getByLabelText("Email").getAttribute("autocomplete")).toBe(
        "username webauthn",
      );
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      await act(async () => {
        conditional(calls)[0]?.resolve(await assertion());
      });
      await waitFor(() => expect(screen.getByText("Task page")).toBeDefined());
      expect(mockLogin).toHaveBeenCalledWith(USER);
    });

    // NOTE: one WebAuthn request at a time: the button's would fail while the
    // autofill request is pending, and a cancelled button must not leave the
    // field without its suggestions.
    test("the button aborts the pending request, and a cancelled button arms it again", async () => {
      const calls = stubAutofill();
      renderAt("/login");
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Sign in with a passkey" }),
        );
      });
      await waitFor(() =>
        expect(calls.some((c) => c.mediation !== "conditional")).toBe(true),
      );
      expect(conditional(calls)[0]?.signal?.aborted).toBe(true);
      await act(async () => {
        calls
          .find((c) => c.mediation !== "conditional")
          ?.reject(new DOMException("cancelled", "NotAllowedError"));
      });
      await waitFor(() => expect(conditional(calls)).toHaveLength(2));
      expect(conditional(calls)[1]?.signal?.aborted).toBe(false);
      expect(screen.queryByText(/could not sign in/i)).toBeNull();
    });

    test("a password login stops it, and a wrong password arms it again", async () => {
      const calls = stubAutofill();
      mockLoginPost.mockImplementationOnce(async () => ({
        data: null,
        error: { value: { error: "Invalid email or password" } },
      }));
      renderAt("/login");
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      await submitLogin();
      expect(conditional(calls)[0]?.signal?.aborted).toBe(true);
      await waitFor(() => expect(conditional(calls)).toHaveLength(2));
    });

    // NOTE: the capability check is async; when it answers after the person
    // already clicked the button, starting the autofill request then would
    // put a second WebAuthn request next to the button's.
    test("a capability check that answers after the button click waits for the button", async () => {
      let answer: (value: boolean) => void = () => {};
      const calls = stubAutofill(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      renderAt("/login");
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Sign in with a passkey" }),
        );
      });
      await waitFor(() => expect(calls).toHaveLength(1));
      await act(async () => {
        answer(true);
      });
      expect(conditional(calls)).toHaveLength(0);
      await act(async () => {
        calls[0]?.reject(new DOMException("cancelled", "NotAllowedError"));
      });
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
    });

    // NOTE: a failed password hands over to a Google credential that landed
    // meanwhile instead of re-arming; when that one fails too, the field must
    // still get its suggestions back.
    test("a queued Google sign-in that fails arms it again", async () => {
      authState = { ...authState, providers: { google: { clientId: "cid" } } };
      const calls = stubAutofill();
      let failPassword: () => void = () => {};
      mockLoginPost.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            failPassword = () =>
              resolve({
                data: null,
                error: { value: { error: "Invalid email or password" } },
              });
          }),
      );
      renderAt("/login");
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      fireEvent.change(screen.getByLabelText("Email"), {
        target: { value: "a@example.com" },
      });
      fireEvent.change(screen.getByLabelText("Password"), {
        target: { value: "password123" },
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Login" }));
      });
      googleOnCredential?.("google-credential");
      await act(async () => {
        failPassword();
      });
      await waitFor(() =>
        expect(mockGoogleSignIn).toHaveBeenCalledWith("google-credential"),
      );
      await waitFor(() => expect(conditional(calls)).toHaveLength(2));
    });

    // NOTE: fazer-ai/projects#875. On a host the passkeys are not for (an alias of PUBLIC_URL), the
    // browser refuses the conditional request at once with SecurityError; the page showed a sign-in
    // error on load, with nobody having touched anything.
    test("a request the browser refuses before any pick stays silent", async () => {
      const calls = stubAutofill();
      renderAt("/login");
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      await act(async () => {
        conditional(calls)[0]?.reject(
          new DOMException("rp id mismatch", "SecurityError"),
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByText(/could not sign in/i)).toBeNull();
      expect(mockPasskeyLogin).not.toHaveBeenCalled();
    });

    test("options the server refuses before any pick stay silent", async () => {
      const calls = stubAutofill();
      mockPasskeyOptions.mockImplementationOnce(
        async () =>
          ({
            data: null,
            error: { status: 503, value: { error: "Service unavailable" } },
          }) as never,
      );
      renderAt("/login");
      await waitFor(() => expect(mockPasskeyOptions).toHaveBeenCalled());
      await act(async () => {
        await Promise.resolve();
      });
      expect(conditional(calls)).toHaveLength(0);
      expect(screen.queryByText("Service unavailable")).toBeNull();
      expect(screen.queryByText(/could not sign in/i)).toBeNull();
    });

    test("a picked passkey the server refuses still shows the server's reason", async () => {
      const calls = stubAutofill();
      mockPasskeyLogin.mockImplementationOnce(async () => ({
        data: null,
        error: { status: 401, value: { error: "Not linked to any account" } },
      }));
      renderAt("/login");
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      await act(async () => {
        conditional(calls)[0]?.resolve(await assertion());
      });
      await waitFor(() =>
        expect(screen.getByText("Not linked to any account")).toBeDefined(),
      );
      expect(mockLogin).not.toHaveBeenCalled();
    });

    // NOTE: #692. An authenticator that answers on its own hands over the same removed passkey on every
    // request, and each refusal started the next one until the server answered 429.
    test("a passkey refused again is not asked for once more, and another one still can be picked", async () => {
      const calls = stubAutofill();
      const refused = async () => ({
        data: null,
        error: { status: 401, value: { error: "Not linked to any account" } },
      });
      mockPasskeyLogin
        .mockImplementationOnce(refused)
        .mockImplementationOnce(refused)
        .mockImplementationOnce(refused);
      const pick = (at: number, id: string) =>
        act(async () => {
          conditional(calls)[at]?.resolve({ ...(await assertion()), id });
        });
      renderAt("/login");
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      await pick(0, "removed");
      await waitFor(() => expect(conditional(calls)).toHaveLength(2));
      await pick(1, "another");
      await waitFor(() => expect(conditional(calls)).toHaveLength(3));
      await pick(2, "removed");
      await waitFor(() => expect(mockPasskeyLogin).toHaveBeenCalledTimes(3));
      expect(
        await screen.findByText("Not linked to any account"),
      ).toBeDefined();
      const button = screen.getByRole("button", {
        name: "Sign in with a passkey",
      });
      await waitFor(() => expect(button).toHaveProperty("disabled", false));
      await act(async () => {});
      expect(conditional(calls)).toHaveLength(3);
      expect(mockPasskeyOptions).toHaveBeenCalledTimes(3);
    });

    // NOTE: #692. The wrong password arms the autofill again, and an authenticator that answers on its
    // own had the passkey's refusal take the place of what the person had just been told.
    test("a passkey refused in the autofill leaves the wrong password's message on the screen", async () => {
      const calls = stubAutofill();
      const refused = async () => ({
        data: null,
        error: { status: 401, value: { error: "Not linked to any account" } },
      });
      mockPasskeyLogin
        .mockImplementationOnce(refused)
        .mockImplementationOnce(refused);
      mockLoginPost.mockImplementationOnce(async () => ({
        data: null,
        error: { value: { error: "Invalid email or password" } },
      }));
      const pick = (at: number) =>
        act(async () => {
          conditional(calls)[at]?.resolve(await assertion());
        });
      renderAt("/login");
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      await pick(0);
      await screen.findByText("Not linked to any account");
      await waitFor(() => expect(conditional(calls)).toHaveLength(2));
      await submitLogin();
      await screen.findByText("Invalid email or password");
      await waitFor(() => expect(conditional(calls)).toHaveLength(3));
      await pick(2);
      await waitFor(() => expect(mockPasskeyLogin).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(screen.getByText("Invalid email or password")).toBeDefined();
      expect(screen.queryByText("Not linked to any account")).toBeNull();
    });

    test("a passkey picked after a wrong password says why it failed", async () => {
      const calls = stubAutofill();
      mockPasskeyLogin.mockImplementationOnce(async () => ({
        data: null,
        error: { status: 401, value: { error: "Not linked to any account" } },
      }));
      mockLoginPost.mockImplementationOnce(async () => ({
        data: null,
        error: { value: { error: "Invalid email or password" } },
      }));
      renderAt("/login");
      await waitFor(() => expect(conditional(calls)).toHaveLength(1));
      await submitLogin();
      await screen.findByText("Invalid email or password");
      await waitFor(() => expect(conditional(calls)).toHaveLength(2));
      await act(async () => {
        conditional(calls)[1]?.resolve(await assertion());
      });
      expect(
        await screen.findByText("Not linked to any account"),
      ).toBeDefined();
      expect(screen.queryByText("Invalid email or password")).toBeNull();
    });

    test("a browser without conditional mediation keeps only the button", async () => {
      stubWebAuthn(assertion);
      renderAt("/login");
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockPasskeyOptions).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: "Sign in with a passkey" }),
      ).toBeDefined();
    });
  });
  describe("two-step verification", () => {
    const pending = () =>
      mockLoginPost.mockImplementationOnce(
        async () =>
          ({
            data: { twoFactorRequired: true, twoFactorToken: "pending-1" },
            error: null,
          }) as never,
      );

    // NOTE: the password alone must not sign in an account with 2FA; the
    // code goes out with the token the password step returned.
    test("a pending login asks for the code and signs in with it", async () => {
      pending();
      mockTwoFactorPost.mockImplementationOnce(async () => ({
        data: { user: USER },
        error: null,
      }));
      renderAt("/login");
      await submitLogin();
      expect(mockLogin).not.toHaveBeenCalled();
      expect(screen.getByText("Two-step verification")).toBeDefined();
      const before = exclusiveRuns;
      const boxes = screen.getAllByRole("textbox");
      await act(async () => {
        fireEvent.paste(boxes[0] as HTMLElement, {
          clipboardData: { getData: () => "123456" },
        });
      });
      await waitFor(() =>
        expect(mockTwoFactorPost).toHaveBeenCalledWith(
          { token: "pending-1", code: "123456" },
          { fetch: { signal: expect.any(AbortSignal) } },
        ),
      );
      await waitFor(() => expect(mockLogin).toHaveBeenCalledWith(USER));
      expect(exclusiveRuns).toBe(before + 1);
    });

    test("a recovery code goes through the same step", async () => {
      pending();
      mockTwoFactorPost.mockImplementationOnce(async () => ({
        data: { user: USER },
        error: null,
      }));
      renderAt("/login");
      await submitLogin();
      fireEvent.click(
        screen.getByRole("button", { name: "Use a recovery code" }),
      );
      fireEvent.change(screen.getByLabelText("Recovery code"), {
        target: { value: "abcde-fghjk" },
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Verify" }));
      });
      expect(mockTwoFactorPost).toHaveBeenCalledWith(
        { token: "pending-1", code: "abcde-fghjk" },
        { fetch: { signal: expect.any(AbortSignal) } },
      );
      await waitFor(() => expect(mockLogin).toHaveBeenCalledWith(USER));
    });

    // NOTE: a rejected code clears the boxes; focus goes back to the first
    // one so the next code can be typed without reaching for the mouse.
    test("a wrong code clears the boxes and puts focus back on the first", async () => {
      pending();
      mockTwoFactorPost.mockImplementationOnce(async () => ({
        data: null,
        error: { status: 400, value: { error: "That code did not work." } },
      }));
      renderAt("/login");
      await submitLogin();
      const boxes = screen.getAllByRole("textbox");
      await act(async () => {
        fireEvent.paste(boxes[0] as HTMLElement, {
          clipboardData: { getData: () => "123456" },
        });
      });
      await waitFor(() =>
        expect(screen.getByText("That code did not work.")).toBeDefined(),
      );
      // NOTE: compared as a boolean: an assertion that fails carrying a DOM
      // node crashes Bun's runner (measured on 1.4.2).
      await waitFor(() =>
        expect(
          document.activeElement === screen.getAllByRole("textbox")[0],
        ).toBe(true),
      );
    });

    // NOTE: the password checked out, so a Google credential that landed
    // while it ran is dropped, as on a plain success: running it next to the
    // code step could sign in two accounts.
    test("a Google credential queued during the password step is dropped when a code is due", async () => {
      authState = { ...authState, providers: { google: { clientId: "cid" } } };
      let finishLogin: (value: unknown) => void = () => {};
      mockLoginPost.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishLogin = resolve;
          }) as never,
      );
      renderAt("/login");
      fireEvent.change(screen.getByLabelText("Email"), {
        target: { value: "a@example.com" },
      });
      fireEvent.change(screen.getByLabelText("Password"), {
        target: { value: "password123" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Login" }));
      googleOnCredential?.("google-credential");
      await act(async () => {
        finishLogin({
          data: { twoFactorRequired: true, twoFactorToken: "pending-1" },
          error: null,
        });
      });
      expect(screen.getByText("Two-step verification")).toBeDefined();
      expect(mockGoogleSignIn).not.toHaveBeenCalled();
    });

    // NOTE: Codex r6 on fazer-ai/projects#633. A Google popup that answers while the code step is
    // up would sign in a second account next to it.
    test("a Google credential that arrives during the code step is dropped", async () => {
      authState = { ...authState, providers: { google: { clientId: "cid" } } };
      pending();
      renderAt("/login");
      const callback = googleOnCredential;
      await submitLogin();
      expect(screen.getByText("Two-step verification")).toBeDefined();
      await act(async () => {
        callback?.("late-google-credential");
      });
      expect(mockGoogleSignIn).not.toHaveBeenCalled();
    });

    // NOTE: a 401 is the pending login being dead: the person goes back to
    // the password with the reason, instead of typing codes into a token
    // that can no longer work.
    test("a dead pending login goes back to the password with the reason", async () => {
      pending();
      mockTwoFactorPost.mockImplementationOnce(async () => ({
        data: null,
        error: { status: 401, value: { error: "Your sign-in timed out." } },
      }));
      renderAt("/login");
      await submitLogin();
      fireEvent.click(
        screen.getByRole("button", { name: "Use a recovery code" }),
      );
      fireEvent.change(screen.getByLabelText("Recovery code"), {
        target: { value: "abcde-fghjk" },
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Verify" }));
      });
      await waitFor(() =>
        expect(screen.getByText("Your sign-in timed out.")).toBeDefined(),
      );
      expect(screen.getByLabelText("Password")).toBeDefined();
      expect(mockLogin).not.toHaveBeenCalled();
    });
  });
});

describe("LoginPage with a code by email", () => {
  const codeBoxes = () => screen.getAllByRole("textbox", { name: /^Digit/ });

  beforeEach(() => {
    (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM.setURL("http://localhost/login");
    authState = {
      user: null,
      providers: {},
      login: mockLogin,
      signupEnabled: false,
      passwordSignupEnabled: false,
      passwordLoginEnabled: false,
      codeSignInEnabled: true,
    };
    mockLogin.mockClear();
    mockLoginPost.mockClear();
    mockCodePost.mockClear();
    mockCodeVerifyPost.mockClear();
    mockCodePost.mockImplementation(async () => ({
      data: { success: true, resendAfterSeconds: 60 },
      error: null,
    }));
    mockCodeVerifyPost.mockImplementation(async () => ({
      data: { user: USER_FOR_API },
      error: null,
    }));
  });

  afterEach(() => {
    cleanup();
  });

  async function askForCode(address = "a@example.com") {
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: address },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Email me a code" }));
      await mockCodePost.mock.results.at(-1)?.value;
    });
    await screen.findByText("Check your email");
  }

  async function typeCode(code: string) {
    const before = mockCodeVerifyPost.mock.calls.length;
    fireEvent.paste(codeBoxes()[0] as HTMLElement, {
      clipboardData: { getData: () => code },
    });
    await waitFor(() =>
      expect(mockCodeVerifyPost.mock.calls.length).toBeGreaterThan(before),
    );
    await act(async () => {
      await mockCodeVerifyPost.mock.results.at(-1)?.value;
    });
  }

  // NOTE: fazer-ai/projects#1032. EMAIL_CODE_LOGIN_ENABLED off, the default: no screen offers the code.
  test("with the code sign-in off, the page offers no code and keeps the password", () => {
    authState.codeSignInEnabled = false;
    authState.passwordLoginEnabled = true;
    renderAt("/login");
    expect(screen.getByLabelText("Password")).toBeDefined();
    expect(
      screen.queryByRole("button", { name: "Email me a code" }),
    ).toBeNull();
    expect(screen.queryByText("Sign in with a code by email")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1032. The internal instance: passwords off and the code off leave Google and the
  // passkey, with no email field at all.
  test("with passwords and the code both off, there is no email field and no code", () => {
    authState.codeSignInEnabled = false;
    authState.passwordLoginEnabled = false;
    authState.providers = {
      google: { clientId: "client.apps.googleusercontent.com" },
    };
    renderAt("/login");
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Email me a code" }),
    ).toBeNull();
  });

  test("with password sign-in off there is no password field and no way to it", () => {
    renderAt("/login");
    expect(screen.getByLabelText("Email")).toBeDefined();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByText("Continue with password")).toBeNull();
    expect(screen.queryByText("Forgot password?")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Email me a code" }),
    ).toBeDefined();
  });

  test("a code mailed to the address signs in and goes to the deep link", async () => {
    exclusiveRuns = 0;
    renderAt("/login?redirect=%2Ft%2F42");
    await askForCode();
    expect(mockCodePost).toHaveBeenCalledWith(
      { email: "a@example.com", inviteToken: undefined },
      {},
    );
    await typeCode("123456");
    expect(mockCodeVerifyPost).toHaveBeenCalledWith(
      { email: "a@example.com", code: "123456", inviteToken: undefined },
      { fetch: { signal: expect.any(AbortSignal) } },
    );
    expect(mockLogin).toHaveBeenCalledWith(USER_FOR_API);
    expect(await screen.findByText("Task page")).toBeDefined();
    expect(exclusiveRuns).toBeGreaterThan(0);
    expect(mockLoginPost).not.toHaveBeenCalled();
  });

  test("a wrong code stays on the step with the server's message", async () => {
    mockCodeVerifyPost.mockImplementation(async () => ({
      data: null,
      error: { status: 400, value: { error: "Invalid or expired code." } },
    }));
    renderAt("/login");
    await askForCode();
    await typeCode("000000");
    expect(await screen.findByText("Invalid or expired code.")).toBeDefined();
    expect(mockLogin).not.toHaveBeenCalled();
    expect(screen.getByText("Check your email")).toBeDefined();
  });

  test("an account with two-step verification goes on to its code step", async () => {
    mockCodeVerifyPost.mockImplementation(async () => ({
      data: { twoFactorRequired: true, twoFactorToken: "pending" },
      error: null,
    }));
    renderAt("/login");
    await askForCode();
    await typeCode("123456");
    expect(await screen.findByText("Two-step verification")).toBeDefined();
    expect(mockLogin).not.toHaveBeenCalled();
  });

  test("Change email goes back to the form with the address kept", async () => {
    renderAt("/login");
    await askForCode("b@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Change email" }));
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe(
      "b@example.com",
    );
  });

  // NOTE: fazer-ai/projects#1032. The house model: the password first, the code one click away.
  test("with both on, the password comes first and the code is one click away", async () => {
    authState.passwordLoginEnabled = true;
    renderAt("/login");
    expect(screen.getByLabelText("Password")).toBeDefined();
    fireEvent.click(
      screen.getByRole("button", { name: "Sign in with a code by email" }),
    );
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Email me a code" }),
    ).toBeDefined();
    fireEvent.click(
      screen.getByRole("button", { name: "Continue with password" }),
    );
    expect(screen.getByLabelText("Password")).toBeDefined();
    expect(screen.getByRole("button", { name: "Login" })).toBeDefined();
  });

  // NOTE: Codex r1 on #1029. The sixth digit can create the account, so the terms are said first.
  test("where the code may create the account, the terms are said before and on the code step", async () => {
    authState.codeSignupEnabled = true;
    authState.legal = {
      termsUrl: "https://example.com/terms",
      privacyUrl: null,
    };
    renderAt("/login");
    expect(screen.getByText(/By creating an account/)).toBeDefined();
    await askForCode();
    expect(screen.getByText(/By creating an account/)).toBeDefined();
    cleanup();

    authState.codeSignupEnabled = false;
    renderAt("/login");
    expect(screen.queryByText(/By creating an account/)).toBeNull();
  });

  // NOTE: Codex r1 on #1029. Going back would not cancel a code already being checked.
  test("Change email is off while the code is being checked", async () => {
    let release: (value: CodeAnswer) => void = () => {};
    mockCodeVerifyPost.mockImplementation(
      () =>
        new Promise<CodeAnswer>((resolve) => {
          release = resolve;
        }),
    );
    renderAt("/login");
    await askForCode();
    fireEvent.paste(codeBoxes()[0] as HTMLElement, {
      clipboardData: { getData: () => "123456" },
    });
    await waitFor(() => expect(mockCodeVerifyPost).toHaveBeenCalled());
    expect(
      (
        screen.getByRole("button", {
          name: "Change email",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await act(async () => {
      release({
        data: null,
        error: { status: 400, value: { error: "Invalid or expired code." } },
      });
    });
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Change email",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
  });

  // NOTE: Codex r4 on #1029. A proxy's 200 page is not the API's acknowledgment.
  test("a 200 that is not the API's acknowledgment keeps the address form", async () => {
    mockCodePost.mockImplementation(async () => ({
      data: "<html>proxy</html>" as never,
      error: null,
    }));
    renderAt("/login");
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "a@example.com" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Email me a code" }));
      await mockCodePost.mock.results.at(-1)?.value;
    });
    expect(
      await screen.findByText("Something went wrong. Please try again."),
    ).toBeDefined();
    expect(screen.queryByText("Check your email")).toBeNull();
  });

  test("a 2xx with no user signs nobody in and says so", async () => {
    mockCodeVerifyPost.mockImplementation(async () => ({
      data: {},
      error: null,
    }));
    renderAt("/login?redirect=%2Ft%2F42");
    await askForCode();
    await typeCode("123456");
    expect(
      await screen.findByText("Something went wrong. Please try again."),
    ).toBeDefined();
    expect(screen.queryByText("Task page")).toBeNull();
  });

  test("where the code creates the account, no link to the password sign-up page", () => {
    authState.codeSignupEnabled = true;
    authState.signupEnabled = true;
    authState.providers = {
      google: { clientId: "client.apps.googleusercontent.com" },
    };
    renderAt("/login");
    expect(screen.queryByRole("link", { name: "Sign Up" })).toBeNull();
  });

  test("a server error that is not a string never reaches the screen as one", async () => {
    mockCodeVerifyPost.mockImplementation(async () => ({
      data: null,
      error: { status: 400, value: { error: { nested: true } } },
    }));
    renderAt("/login");
    await askForCode();
    await typeCode("123456");
    expect(screen.getByText("Check your email")).toBeDefined();
    expect(mockLogin).not.toHaveBeenCalled();
  });

  // NOTE: Codex r1 on #1036. A failed resend's message does not outlive the resend that worked.
  test("a resend that works clears the error a failed one left", async () => {
    mockCodePost.mockImplementation(async () => ({
      data: { success: true, resendAfterSeconds: 0 },
      error: null,
    }));
    renderAt("/login");
    await askForCode();
    mockCodePost.mockImplementationOnce(async () => ({
      data: null,
      error: { status: 400, value: { error: "Too many codes. Wait a bit." } },
    }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
      await mockCodePost.mock.results.at(-1)?.value;
    });
    expect(
      await screen.findByText("Too many codes. Wait a bit."),
    ).toBeDefined();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
      await mockCodePost.mock.results.at(-1)?.value;
    });
    await waitFor(() =>
      expect(screen.queryByText("Too many codes. Wait a bit.")).toBeNull(),
    );
    expect(screen.getByText("Check your email")).toBeDefined();
  });

  test("an open sign-up says the code creates the account", () => {
    authState.codeSignupEnabled = true;
    renderAt("/login");
    expect(
      screen.getByText("No account yet? The code creates one."),
    ).toBeDefined();
  });
});
