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
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

const mockLogin = mock((_: unknown) => {});
const mockRefresh = mock(async () => {});

let authState: {
  passwordLoginEnabled?: boolean;
  user: { email: string } | null;
  providers: { google?: { clientId: string; flow?: "code" | "id_token" } };
  setupTokenRequired: boolean;
  login: typeof mockLogin;
  refresh: typeof mockRefresh;
  legal?: { termsUrl: string | null; privacyUrl: string | null };
};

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
  signInExclusive: <T,>(run: (signal: AbortSignal) => Promise<T>) =>
    run(new AbortController().signal),
});

// NOTE: fazer-ai/projects#1021. The password setup posts through the API client; the stub stands in
// for the server's answer.
type SetupAnswer = {
  // A string stands for a page that is not the API's answer (a proxy's HTML with a 200).
  data: { user: { email: string } } | string | null;
  error: { status?: number; value: unknown } | null;
};
const mockSetupPost = mock(
  async (_body: unknown, _options?: unknown): Promise<SetupAnswer> => ({
    data: { user: { email: "admin@example.com" } },
    error: null,
  }),
);
await stubModule("@/client/lib/api", {
  api: { api: { auth: { setup: { post: mockSetupPost } } } },
});

await stubModule("@/client/contexts/ThemeContext", {
  useThemedAsset: (path: string) => ({ src: path }),
  // NOTE: `useTheme` is consumed transitively by the components barrel
  // (`@/client/components`) that SetupPage imports from, so the mock must
  // surface it even if SetupPage itself never reads the hook.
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

// NOTE: The real hook can only be driven through Google's own button, which
// needs the GSI script and never renders a clickable element under jsdom. This
// stub captures the `onError` SetupPage hands down so the failure path can be
// exercised directly.
let googleOnError: ((message: string, code?: string) => void) | null = null;
const mockGoogleSignIn = mock(
  async (
    _credential: string,
    _token?: string,
    _organization?: { name: string; slug?: string },
  ) => {},
);
const mockGoogleCodeSignIn = mock(
  async (
    _code: string,
    _token?: string,
    _organization?: { name: string; slug?: string },
  ) => {},
);

// NOTE: fazer-ai/projects#851. The setup names the organization before the Google button is used.
function typeOrganization(name = "Acme Ltda") {
  fireEvent.change(screen.getByRole("textbox", { name: /Organization name/ }), {
    target: { value: name },
  });
}

await stubModule("@/client/hooks/useGoogleSignIn", {
  useGoogleSignIn: ({ onError }: { onError: (message: string) => void }) => {
    googleOnError = onError;
    return {
      pending: false,
      signIn: mockGoogleSignIn,
      signInWithCode: mockGoogleCodeSignIn,
    };
  },
});

// NOTE: Same stub as LoginPage.test.tsx: the real button needs Google's GSI script.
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

const { SetupPage } = await import("@/client/pages/SetupPage");

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location-search">{location.search}</div>;
}

function fillPasswordForm(
  email = "admin@example.com",
  password = "password123",
  confirm = password,
) {
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: email },
  });
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value: password },
  });
  fireEvent.change(screen.getByLabelText("Confirm Password"), {
    target: { value: confirm },
  });
}

// NOTE: fazer-ai/projects#1110. What a browser does with Enter in a text field, which the DOM of the tests
// does not: unless a handler prevented the key, the form's default button is clicked, and a disabled one
// submits nothing. Outside a form nothing happens.
function pressEnter(field: HTMLInputElement) {
  if (!fireEvent.keyDown(field, { key: "Enter", code: "Enter" })) return;
  const button = field.form?.querySelector<HTMLButtonElement>(
    "button[type=submit]",
  );
  if (button && !button.disabled) fireEvent.click(button);
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/setup"
          element={
            <>
              <SetupPage />
              <LocationProbe />
            </>
          }
        />
        <Route path="/" element={<div data-testid="home" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("SetupPage", () => {
  beforeEach(() => {
    authState = {
      user: null,
      providers: { google: { clientId: "client.apps.googleusercontent.com" } },
      setupTokenRequired: true,
      login: mockLogin,
      refresh: mockRefresh,
    };
    mockLogin.mockClear();
    mockRefresh.mockClear();
    mockGoogleSignIn.mockClear();
    mockGoogleCodeSignIn.mockClear();
    googleOnCode = null;
    googleOnError = null;
    googleOnCredential = null;
  });

  afterEach(() => {
    cleanup();
  });

  // NOTE: fazer-ai/projects#861. The first administrator creates an account too.
  test("under the Google button, says creating the account agrees to the terms and the privacy policy", () => {
    renderAt("/setup");
    expect(screen.queryByText(/you agree to/)).toBeNull();
    cleanup();
    authState.legal = {
      termsUrl: "https://fazer.ai/termos-projects",
      privacyUrl: "https://fazer.ai/privacidade",
    };
    renderAt("/setup");
    expect(
      screen.getByRole("link", { name: "Terms of Use" }).getAttribute("href"),
    ).toBe("https://fazer.ai/termos-projects");
    expect(
      screen.getByRole("link", { name: "Privacy Policy" }).getAttribute("href"),
    ).toBe("https://fazer.ai/privacidade");
  });

  test("the screen is exactly the viewport tall and scrolls inside, so the document never scrolls and a short window still reaches the sign-in (fazer-ai/projects#108)", () => {
    const { container } = renderAt("/setup");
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

  // NOTE: fazer-ai/projects#1032. With PASSWORD_LOGIN_ENABLED=false (the internal instance) the first
  // administrator comes from Google and the token alone.
  test("with password sign-in off, keeps the token and Google and draws no password form", () => {
    authState.passwordLoginEnabled = false;
    renderAt("/setup");
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.getByLabelText("Setup token")).toBeTruthy();
    expect(screen.getByTestId("google-button")).toBeTruthy();
  });

  test("with password sign-in on, asks for the email and the password next to Google", () => {
    const { container } = renderAt("/setup");
    expect(container.querySelector('input[type="password"]')).not.toBeNull();
    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(screen.getByTestId("google-button")).toBeTruthy();
  });

  test("renders the token field when setupTokenRequired is true", () => {
    renderAt("/setup");
    expect(screen.getByLabelText("Setup token")).toBeDefined();
  });

  test("hides the token field when setupTokenRequired is false", () => {
    authState.setupTokenRequired = false;
    renderAt("/setup");
    expect(screen.queryByLabelText("Setup token")).toBeNull();
  });

  // NOTE: fazer-ai/projects#853. A password manager reads these attributes, and nothing else, to decide
  // whether to generate or save a password here.
  test("the token is masked and no password to a password manager, while the passwords stay passwords", () => {
    renderAt("/setup?token=abc123");
    const ignores = (el: HTMLElement) =>
      ["1p-ignore", "lpignore", "bwignore", "form-type"].map((name) =>
        el.getAttribute(`data-${name}`),
      );
    const token = screen.getByLabelText("Setup token") as HTMLInputElement;
    const isSecret = (type: string) => {
      expect(token.type).toBe(type);
      expect(token.getAttribute("autocomplete")).toBe("off");
      expect(ignores(token)).toEqual(["", "true", "", "other"]);
      expect(token.value).toBe("abc123");
    };
    isSecret("password");
    fireEvent.click(screen.getByRole("button", { name: "Show value" }));
    isSecret("text");
    fireEvent.click(screen.getByRole("button", { name: "Hide value" }));
    isSecret("password");

    for (const label of ["Password", "Confirm Password"]) {
      const password = screen.getByLabelText(label) as HTMLInputElement;
      expect(password.type).toBe("password");
      expect(password.getAttribute("autocomplete")).toBe("new-password");
      expect(ignores(password)).toEqual([null, null, null, null]);
    }
  });

  test("captures the ?token= query param and strips it from the URL", async () => {
    renderAt("/setup?token=abc123");

    // NOTE: The token is held in component state and shown in the field, but
    // the URL is cleaned on mount so it does not linger in history or in
    // Referer headers.
    const tokenInput = screen.getByLabelText("Setup token") as HTMLInputElement;
    expect(tokenInput.value).toBe("abc123");

    await waitFor(() => {
      expect(screen.getByTestId("location-search").textContent).toBe("");
    });
  });

  test("a failed Google bootstrap re-reads /auth/me instead of dead-ending on /setup", async () => {
    renderAt("/setup");

    // NOTE: The interesting failure is setup having been completed elsewhere.
    // The server answers 403 "sign-ups are disabled", which is accurate and
    // tells this client nothing: without the refresh it keeps believing setup
    // is pending and strands the operator here until a manual reload.
    expect(googleOnError).not.toBeNull();
    act(() => {
      googleOnError?.("Sign-ups are disabled");
    });

    await waitFor(() => {
      expect(mockRefresh).toHaveBeenCalled();
    });
    expect(screen.getByText("Sign-ups are disabled")).toBeDefined();
  });
});

// NOTE: fazer-ai/projects#1021. The setup creates the first administrator with an email and a
// password, with or without Google; with Google the button stays next to the form.
describe("SetupPage with a password", () => {
  beforeEach(() => {
    authState = {
      user: null,
      providers: { google: { clientId: "client.apps.googleusercontent.com" } },
      setupTokenRequired: true,
      login: mockLogin,
      refresh: mockRefresh,
    };
    mockGoogleSignIn.mockClear();
    mockLogin.mockClear();
    mockRefresh.mockClear();
    mockSetupPost.mockClear();
    googleOnCredential = null;
  });

  afterEach(() => {
    cleanup();
  });

  test("with Google configured the page shows the setup token, the password form and the Google button", () => {
    renderAt("/setup?token=abc123");

    const token = screen.getByLabelText("Setup token") as HTMLInputElement;
    expect(token.value).toBe("abc123");
    expect(screen.getByLabelText("Email")).toBeDefined();
    expect(screen.getByLabelText("Password")).toBeDefined();
    expect(screen.getByLabelText("Confirm Password")).toBeDefined();
    expect(
      screen.getByRole("button", { name: "Create admin account" }),
    ).toBeDefined();
    expect(screen.getByTestId("google-button")).toBeDefined();
  });

  test("without Google configured the password form is the way in, and nothing says sign-in is not configured", () => {
    authState.providers = {};
    renderAt("/setup?token=abc123");

    expect(screen.queryByTestId("google-button")).toBeNull();
    expect(screen.queryByText(/Sign-in is not configured/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Create admin account" }),
    ).toBeDefined();
  });

  test("the form sends the email, the password, the setup token and the organization, signs in and leaves /setup", async () => {
    authState.providers = {};
    renderAt("/setup?token=abc123");
    typeOrganization();
    fillPasswordForm();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });

    expect(mockSetupPost).toHaveBeenCalledTimes(1);
    expect(mockSetupPost.mock.calls[0]?.[0]).toEqual({
      email: "admin@example.com",
      password: "password123",
      setupToken: "abc123",
      organization: { name: "Acme Ltda" },
    });
    expect(mockLogin).toHaveBeenCalledWith({ email: "admin@example.com" });
    await waitFor(() => {
      expect(screen.getByTestId("home")).toBeDefined();
    });
  });

  test("an empty required token sends nothing, says so and focuses the token field", async () => {
    authState.providers = {};
    renderAt("/setup");
    typeOrganization();
    fillPasswordForm();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });

    expect(mockSetupPost).not.toHaveBeenCalled();
    expect(
      screen.getAllByText("Enter the setup token from the server log.").length,
    ).toBeGreaterThan(0);
    expect(document.activeElement).toBe(screen.getByLabelText("Setup token"));
  });

  test("with the token not required, the form posts without one", async () => {
    authState.providers = {};
    authState.setupTokenRequired = false;
    renderAt("/setup");
    typeOrganization();
    fillPasswordForm();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });

    expect(mockSetupPost).toHaveBeenCalledTimes(1);
    expect(mockSetupPost.mock.calls[0]?.[0]).not.toHaveProperty("setupToken");
  });

  test("passwords that do not match send nothing and say so", async () => {
    renderAt("/setup?token=abc123");
    fillPasswordForm("admin@example.com", "password123", "password124");

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });

    expect(mockSetupPost).not.toHaveBeenCalled();
    const confirm = screen.getByLabelText("Confirm Password");
    expect(document.activeElement).toBe(confirm);
    expect(confirm.getAttribute("aria-invalid")).toBe("true");
    // NOTE: fazer-ai/projects#1646. Announced too: Enter in this field moves the focus nowhere.
    const announced = () =>
      screen
        .getAllByRole("status")
        .filter((region) => region.textContent === "Passwords do not match");
    expect(announced()).toHaveLength(1);
    fireEvent.change(confirm, { target: { value: "password12" } });
    expect(announced()).toHaveLength(0);
  });

  // NOTE: fazer-ai/projects#1105. As in the template, the token is the form's last field, right before
  // its button, and before the Google button, which it gates too.
  test("the token comes after the organization, the email and the passwords, inside the form and right before its button", () => {
    renderAt("/setup?token=abc123");
    const token = screen.getByLabelText("Setup token");
    const button = screen.getByRole("button", { name: "Create admin account" });
    const before = (a: Element, b: Element) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const order = [
      screen.getByRole("textbox", { name: /Organization name/ }),
      screen.getByLabelText("Email"),
      screen.getByLabelText("Password"),
      screen.getByLabelText("Confirm Password"),
      token,
      button,
      screen.getByTestId("google-button"),
    ];
    for (let i = 0; i < order.length - 1; i++) {
      expect(before(order[i] as Element, order[i + 1] as Element)).toBe(true);
    }
    expect(token.closest("form")).not.toBeNull();
    expect(token.closest("form")).toBe(button.closest("form"));
    const fields = [
      ...(button.closest("form")?.querySelectorAll("input") ?? []),
    ];
    expect(fields.at(-1)).toBe(token as HTMLInputElement);
  });

  test("with password sign-in off, the token sits right before the Google button", () => {
    authState.passwordLoginEnabled = false;
    renderAt("/setup?token=abc123");
    const token = screen.getByLabelText("Setup token");
    const organization = screen.getByRole("textbox", {
      name: /Organization name/,
    });
    const google = screen.getByTestId("google-button");
    expect(
      organization.compareDocumentPosition(token) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      token.compareDocumentPosition(google) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(token.closest("form")).toBeNull();
  });

  test("Enter in the token field with the password still empty posts nothing and asks for no token", async () => {
    authState.providers = {};
    renderAt("/setup?token=abc123");
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "admin@example.com" },
    });
    const token = screen.getByLabelText("Setup token") as HTMLInputElement;

    await act(async () => {
      pressEnter(token);
    });

    expect(mockSetupPost).not.toHaveBeenCalled();
    expect(
      screen.queryByText("Enter the setup token from the server log."),
    ).toBeNull();
  });

  test("Enter in an empty token field posts nothing, says so and keeps the focus there", async () => {
    authState.providers = {};
    renderAt("/setup");
    typeOrganization();
    fillPasswordForm();
    const token = screen.getByLabelText("Setup token") as HTMLInputElement;

    await act(async () => {
      pressEnter(token);
    });

    expect(mockSetupPost).not.toHaveBeenCalled();
    expect(
      screen.getAllByText("Enter the setup token from the server log.").length,
    ).toBeGreaterThan(0);
    expect(document.activeElement).toBe(token);
    // NOTE: told under the token field, which is described by it and marked invalid, not in the alert
    // above the organization fields, out of view from the bottom of the form on a short screen.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(token.getAttribute("aria-invalid")).toBe("true");
    const describedBy = token.getAttribute("aria-describedby") ?? "";
    expect(
      describedBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" "),
    ).toContain("Enter the setup token from the server log.");

    // NOTE: and announced, since the focus did not move.
    expect(
      screen.getAllByRole("status").map((region) => region.textContent),
    ).toContain("Enter the setup token from the server log.");

    fireEvent.change(token, { target: { value: "abc123" } });
    expect(
      screen.queryByText("Enter the setup token from the server log."),
    ).toBeNull();
  });

  test("Enter in the token field of a complete form posts exactly one setup request", async () => {
    authState.providers = {};
    renderAt("/setup?token=abc123");
    typeOrganization();
    fillPasswordForm();
    const token = screen.getByLabelText("Setup token") as HTMLInputElement;

    await act(async () => {
      pressEnter(token);
    });

    expect(mockSetupPost).toHaveBeenCalledTimes(1);
    expect(mockSetupPost.mock.calls[0]?.[0]).toMatchObject({
      setupToken: "abc123",
    });
  });

  test("a token of blank spaces is refused like an empty one", async () => {
    authState.providers = {};
    renderAt("/setup");
    typeOrganization();
    fillPasswordForm();
    fireEvent.change(screen.getByLabelText("Setup token"), {
      target: { value: "   " },
    });

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });

    expect(mockSetupPost).not.toHaveBeenCalled();
    expect(
      screen.getAllByText("Enter the setup token from the server log.").length,
    ).toBeGreaterThan(0);
  });

  test("a proxy's JSON object on a 502 shows a safe message, never the object", async () => {
    mockSetupPost.mockResolvedValueOnce({
      data: null,
      error: { status: 502, value: { error: { upstream: "down" } } },
    });
    renderAt("/setup?token=abc123");
    typeOrganization();
    fillPasswordForm();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });

    expect(screen.getByRole("alert").textContent).not.toContain("upstream");
    expect(screen.getByRole("alert").textContent).not.toBe("");
    expect(mockLogin).not.toHaveBeenCalled();
  });

  test("a 200 with no user is inconclusive: it says so, stays on /setup and re-reads /auth/me", async () => {
    mockSetupPost.mockResolvedValueOnce({ data: "<html></html>", error: null });
    renderAt("/setup?token=abc123");
    typeOrganization();
    fillPasswordForm();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });

    expect(screen.getByText("Could not create the account.")).toBeDefined();
    expect(mockLogin).not.toHaveBeenCalled();
    expect(screen.queryByTestId("home")).toBeNull();
    await waitFor(() => {
      expect(mockRefresh).toHaveBeenCalled();
    });
  });

  // NOTE: fazer-ai/projects#1110. The server restarted after the link was opened: the token in the field is
  // no longer the one it takes. Told under the field, which gets the focus back once it is enabled again,
  // not in the alert above the organization fields.
  test("a refused token is told at its field, which takes the focus after the answer, and re-reads /auth/me", async () => {
    let answer = (_: SetupAnswer) => {};
    mockSetupPost.mockImplementationOnce(
      () =>
        new Promise<SetupAnswer>((resolve) => {
          answer = resolve;
        }),
    );
    renderAt("/setup?token=wrong");
    fillPasswordForm();
    const token = screen.getByLabelText("Setup token") as HTMLInputElement;
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });
    expect(token.disabled).toBe(true);
    token.blur();

    await act(async () => {
      answer({
        data: null,
        error: {
          status: 401,
          value: {
            code: "invalid_setup_token",
            error: "Invalid or missing setup token",
          },
        },
      });
    });

    expect(token.disabled).toBe(false);
    act(() => googleButtonOnError?.());
    expect(screen.queryByText("Google sign-in failed")).toBeNull();
    expect(document.activeElement).toBe(token);
    expect(token.getAttribute("aria-invalid")).toBe("true");
    const describedBy = token.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toBe(
      "Invalid or missing setup token",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(token.value).toBe("wrong");
    expect(mockRefresh).toHaveBeenCalled();
  });

  test("the same refused token sent again takes the focus again, and the next failure of another kind clears it", async () => {
    const refused: SetupAnswer = {
      data: null,
      error: {
        status: 401,
        value: { code: "invalid_setup_token", error: "Refused token" },
      },
    };
    mockSetupPost.mockResolvedValueOnce(refused);
    mockSetupPost.mockResolvedValueOnce(refused);
    mockSetupPost.mockResolvedValueOnce({
      data: null,
      error: { status: 403, value: { error: "Setup is already complete" } },
    });
    renderAt("/setup?token=wrong");
    fillPasswordForm();
    const token = screen.getByLabelText("Setup token") as HTMLInputElement;
    const create = screen.getByRole("button", { name: "Create admin account" });
    const send = () =>
      act(async () => {
        create.focus();
        fireEvent.click(create);
      });

    await send();
    await send();
    expect(document.activeElement).toBe(token);
    expect(token.getAttribute("aria-invalid")).toBe("true");

    await send();
    expect(token.getAttribute("aria-invalid")).not.toBe("true");
    expect(screen.queryByText("Refused token")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(
      "Setup is already complete",
    );
  });

  test("a token refused through the Google button is told at its field, and Google's own refusal above", async () => {
    renderAt("/setup?token=wrong");
    const token = screen.getByLabelText("Setup token") as HTMLInputElement;

    act(() => googleOnError?.("Refused token", "invalid_setup_token"));
    expect(document.activeElement).toBe(token);
    expect(token.getAttribute("aria-invalid")).toBe("true");
    expect(screen.queryByRole("alert")).toBeNull();

    act(() => googleOnCredential?.("google-credential"));
    expect(token.getAttribute("aria-invalid")).not.toBe("true");
    act(() => googleOnError?.("Google sign-in failed"));
    expect(screen.getByRole("alert").textContent).toBe("Google sign-in failed");
    expect(token.getAttribute("aria-invalid")).not.toBe("true");
  });

  test("a refused setup that is not the token's shows the server's reason above, stays on /setup and re-reads /auth/me", async () => {
    mockSetupPost.mockResolvedValueOnce({
      data: null,
      error: {
        status: 403,
        value: { error: "Setup is already complete" },
      },
    });
    renderAt("/setup?token=abc123");
    fillPasswordForm();

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });

    expect(screen.getByRole("alert").textContent).toBe(
      "Setup is already complete",
    );
    expect(mockLogin).not.toHaveBeenCalled();
    expect(screen.queryByTestId("home")).toBeNull();
    await waitFor(() => {
      expect(mockRefresh).toHaveBeenCalled();
    });
  });

  test("a Google button that fails to draw keeps the reason the setup was refused", async () => {
    mockSetupPost.mockResolvedValueOnce({
      data: null,
      error: { status: 403, value: { error: "Setup is already complete" } },
    });
    renderAt("/setup?token=abc123");
    act(() => googleButtonOnError?.());
    expect(screen.getByRole("alert").textContent).toBe("Google sign-in failed");
    fillPasswordForm();
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Create admin account" }),
      );
    });
    act(() => googleButtonOnError?.());
    expect(screen.getByRole("alert").textContent).toBe(
      "Setup is already complete",
    );
  });

  // NOTE: the code client's button is not drawn again on its own: its failure answers a press.
  test("the code button's failure replaces what an earlier try was answered", () => {
    authState.providers = { google: { clientId: "cid", flow: "code" } };
    renderAt("/setup?token=abc123");
    act(() => googleOnError?.("Setup is already complete"));
    act(() => googleButtonOnError?.());
    expect(screen.getByRole("alert").textContent).toBe("Google sign-in failed");
  });

  test("the Google button sends the setup token from the boot log", async () => {
    renderAt("/setup?token=abc123");
    typeOrganization();

    await act(async () => {
      googleOnCredential?.("google-credential");
    });

    expect(mockGoogleSignIn).toHaveBeenCalledWith(
      "google-credential",
      "abc123",
      { name: "Acme Ltda" },
    );
  });

  // NOTE: fazer-ai/projects#851. Without a name the Google answer is not sent, and the page says why;
  // the address follows the name until the person types one, and a typed one goes with it.
  // NOTE: fazer-ai/projects#851. The name is optional: without one the setup goes with nothing for
  // the organization, which stays as it is; the address follows the name until the person types one,
  // and a typed one goes with it.
  test("the organization's name is optional, and its address follows it until typed", async () => {
    renderAt("/setup?token=abc123");

    await act(async () => {
      googleOnCredential?.("google-credential");
    });
    expect(mockGoogleSignIn).toHaveBeenLastCalledWith(
      "google-credential",
      "abc123",
      {},
    );

    typeOrganization("Clínica Água Viva");
    const address = screen.getByRole("textbox", {
      name: /Address/,
    }) as HTMLInputElement;
    expect(address.value).toBe("clinica-agua-viva");
    fireEvent.change(address, { target: { value: "agua" } });
    typeOrganization("Clínica Água Viva Ltda");
    expect(address.value).toBe("agua");
    // NOTE: an address out of format holds the sign-in and says why.
    fireEvent.change(address, { target: { value: "-x" } });
    await act(async () => {
      googleOnCredential?.("google-credential");
    });
    expect(mockGoogleSignIn).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Fix the organization's address.")).toBeDefined();
    fireEvent.change(address, { target: { value: "agua" } });

    await act(async () => {
      googleOnCredential?.("google-credential");
    });
    expect(mockGoogleSignIn).toHaveBeenCalledWith(
      "google-credential",
      "abc123",
      { name: "Clínica Água Viva Ltda", slug: "agua" },
    );
  });

  test("an edited token is the one the Google button sends", async () => {
    renderAt("/setup");

    fireEvent.change(screen.getByLabelText("Setup token"), {
      target: { value: "typed-token" },
    });
    typeOrganization();
    await act(async () => {
      googleOnCredential?.("google-credential");
    });

    expect(mockGoogleSignIn).toHaveBeenCalledWith(
      "google-credential",
      "typed-token",
      { name: "Acme Ltda" },
    );
  });

  test("Enter in the token field posts nothing", async () => {
    const realFetch = globalThis.fetch;
    const fetchSpy = mock(async () => {
      throw new Error("network down");
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      renderAt("/setup?token=abc123");

      const token = screen.getByLabelText("Setup token") as HTMLInputElement;
      await act(async () => {
        pressEnter(token);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mockSetupPost).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

// NOTE: fazer-ai/projects#239. The first-run admin signs in through the same client the login page
// uses, and the code carries the setup token exactly like the credential does.
describe("SetupPage with the code client", () => {
  beforeEach(() => {
    authState = {
      user: null,
      providers: {
        google: { clientId: "client.apps.googleusercontent.com", flow: "code" },
      },
      setupTokenRequired: true,
      login: mockLogin,
      refresh: mockRefresh,
    };
    mockGoogleSignIn.mockClear();
    mockGoogleCodeSignIn.mockClear();
    googleOnCode = null;
  });

  afterEach(() => {
    cleanup();
  });

  test("the code goes to the code sign-in with the setup token from the boot log", async () => {
    renderAt("/setup?token=boot-token");

    expect(screen.getByTestId("google-code-button")).toBeDefined();
    expect(screen.queryByTestId("google-button")).toBeNull();
    typeOrganization();

    await act(async () => {
      googleOnCode?.("4/code");
    });

    expect(mockGoogleCodeSignIn).toHaveBeenCalledWith("4/code", "boot-token", {
      name: "Acme Ltda",
    });
    expect(mockGoogleSignIn).not.toHaveBeenCalled();
  });
});
