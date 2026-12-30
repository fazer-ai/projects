/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

const order: string[] = [];
const mockRefresh = mock(async () => {
  order.push("refresh");
});
const mockLogout = mock(async () => {
  order.push("logout");
});
let authState: {
  passwordLoginEnabled?: boolean;
  passwordResetEnabled: boolean;
  refresh: typeof mockRefresh;
  user: { id: string } | null;
  logout: typeof mockLogout;
};

await stubModule("@/client/contexts/AuthContext", {
  // NOTE: fazer-ai/projects#1032. The two switches default to the template's on, as AuthContext's state
  // does; a test of the off state sets them in `authState`.
  useAuth: () => ({
    passwordLoginEnabled: true,
    accountVerification: "email" as const,
    ...authState,
  }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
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

type ApiError = { status: number; value?: { error?: string } };
type Result<T> = { data: T | null; error: ApiError | null };

const mockForgot = mock(
  async (_body: {
    email: string;
  }): Promise<Result<{ success: boolean; resendAfterSeconds: number }>> => ({
    data: { success: true, resendAfterSeconds: 60 },
    error: null,
  }),
);
const mockVerify = mock(
  async (_body: {
    email: string;
    code: string;
  }): Promise<Result<{ resetToken: string }>> => ({
    data: { resetToken: "reset-token" },
    error: null,
  }),
);
const mockReset = mock(
  async (_body: {
    token: string;
    password: string;
  }): Promise<Result<{ success: boolean }>> => ({
    data: { success: true },
    error: null,
  }),
);

// NOTE: carries login too: LoginPage.test.tsx mocks the same specifier, and
// mock.module is process-wide (docs/testing.md).
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        login: { post: mock(async () => ({ data: null, error: null })) },
        password: {
          forgot: { post: mockForgot },
          verify: { post: mockVerify },
          reset: { post: mockReset },
        },
      },
    },
  },
});

const { ForgotPasswordPage } = await import(
  "@/client/pages/ForgotPasswordPage"
);
const { ToastProvider } = await import("@/client/components");

function LoginProbe() {
  const location = useLocation();
  order.push("login");
  return <div>{`Login page ${JSON.stringify(location.state)}`}</div>;
}

function renderPage(state?: unknown, search = "") {
  return render(
    <ToastProvider>
      <MemoryRouter
        initialEntries={[{ pathname: "/forgot-password", search, state }]}
      >
        <Routes>
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/login" element={<LoginProbe />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
}

const boxes = () => screen.getAllByRole("textbox", { name: /^Digit/ });

async function settle(fn: () => void, pending?: unknown) {
  await act(async () => {
    fn();
    await pending;
    await Promise.resolve();
  });
}

async function goToCodeStep(email = "a@example.com") {
  fireEvent.change(screen.getByLabelText("Email"), {
    target: { value: email },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send code" }));
    await mockForgot.mock.results.at(-1)?.value;
  });
}

async function typeCode(code: string) {
  await act(async () => {
    fireEvent.paste(boxes()[0] as HTMLElement, {
      clipboardData: { getData: () => code },
    });
    await mockVerify.mock.results.at(-1)?.value;
    await Promise.resolve();
  });
}

beforeEach(() => {
  authState = {
    passwordResetEnabled: true,
    refresh: mockRefresh,
    user: null,
    logout: mockLogout,
  };
  order.length = 0;
  mockRefresh.mockClear();
  mockLogout.mockClear();
  mockForgot.mockClear();
  mockVerify.mockClear();
  mockReset.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("ForgotPasswordPage", () => {
  // NOTE: fazer-ai/projects#1032, as the template. With password sign-in off there is nothing to reset.
  test("with password sign-in off, goes to the login screen", () => {
    authState = { ...authState, passwordLoginEnabled: false };
    renderPage();
    expect(screen.queryByLabelText("Email")).toBeNull();
    expect(screen.getByText(/^Login page/)).toBeTruthy();
  });

  test("without a mail provider, says so and points to the administrator", () => {
    authState = { ...authState, passwordResetEnabled: false };
    renderPage();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Password reset unavailable");
    expect(alert.textContent).toContain("Ask the system administrator");
    expect(screen.queryByLabelText("Email")).toBeNull();
  });

  test("asks for the email, then shows six boxes and a 60 second countdown", async () => {
    renderPage();
    await goToCodeStep();
    expect(mockForgot).toHaveBeenCalledWith({ email: "a@example.com" }, {});
    expect(boxes()).toHaveLength(6);
    expect(screen.getByText("Send again in 1:00")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
  });

  test("offers to send again when the countdown ends, and restarts it", async () => {
    mockForgot.mockResolvedValueOnce({
      data: { success: true, resendAfterSeconds: 0 },
      error: null,
    });
    renderPage();
    await goToCodeStep();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send again" }));
      await mockForgot.mock.results.at(-1)?.value;
    });
    expect(mockForgot).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Send again in 1:00")).toBeTruthy();
    expect(screen.getByText("New code sent.")).toBeTruthy();
  });

  test("checks the code as soon as the sixth digit lands, then asks for the new password", async () => {
    renderPage();
    await goToCodeStep();
    await typeCode("123456");
    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(mockVerify).toHaveBeenCalledWith({
      email: "a@example.com",
      code: "123456",
    });
    expect(screen.getByLabelText("New password")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "newpassword1" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "newpassword1" },
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Save new password" }),
      );
      await mockReset.mock.results.at(-1)?.value;
    });
    expect(mockReset).toHaveBeenCalledWith({
      token: "reset-token",
      password: "newpassword1",
    });
    expect(screen.getByText(/Login page/).textContent).toBe(
      'Login page {"notice":"passwordReset","email":"a@example.com"}',
    );
    // NOTE: the reset revoked this browser's session too; the client state
    // has to learn that before the login page decides where to send it.
    expect(order[0]).toBe("refresh");
    expect(order).toContain("login");
  });

  test("passwords that do not match are announced on submit, not while typing, and send nothing", async () => {
    renderPage();
    await goToCodeStep();
    await typeCode("123456");
    const sent = mockReset.mock.calls.length;
    const type = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const announced = () =>
      screen
        .queryAllByRole("status")
        .filter((region) => region.textContent === "Passwords do not match");
    const save = () =>
      act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Save new password" }),
        );
      });

    type("New password", "newpassword1");
    type("Confirm Password", "newpassword2");
    expect(screen.getByText("Passwords do not match")).toBeTruthy();
    expect(announced()).toHaveLength(0);

    await save();
    expect(announced()).toHaveLength(1);
    type("Confirm Password", "newpassword");
    expect(announced()).toHaveLength(0);

    await save();
    expect(announced()).toHaveLength(1);
    type("New password", "newpassword");
    expect(announced()).toHaveLength(0);
    expect(mockReset.mock.calls.length).toBe(sent);
  });

  // NOTE: Codex r12 on #642. Someone signed in who resets their own password is signed out here,
  // offline copy included, rather than trusting a reread that can fail or answer from that copy.
  test("a reset done while signed in signs this device out before the login page", async () => {
    authState.user = { id: "1" };
    renderPage();
    await goToCodeStep();
    await typeCode("123456");
    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "newpassword1" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "newpassword1" },
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Save new password" }),
      );
      await mockReset.mock.results.at(-1)?.value;
    });
    expect(mockLogout).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe("logout");
    expect(screen.getByText(/Login page/).textContent).toBe(
      'Login page {"notice":"passwordReset","email":"a@example.com"}',
    );
  });

  test("starts with the email the login page had, and hands it back", async () => {
    renderPage({ email: "from-login@example.com" });
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe(
      "from-login@example.com",
    );
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: " edited@example.com " },
    });
    fireEvent.click(screen.getByRole("link", { name: "Back to login" }));
    expect(screen.getByText(/Login page/).textContent).toBe(
      'Login page {"email":"edited@example.com"}',
    );
  });

  // NOTE: Codex r2 on #642. Sent here from a login on the way somewhere (the MCP authorization
  // endpoint), the way back to login keeps it.
  test("the way back to login keeps where the visitor was going", () => {
    const happyDOM = (
      window as unknown as { happyDOM: { setURL: (url: string) => void } }
    ).happyDOM;
    happyDOM.setURL("http://localhost/forgot-password");
    try {
      renderPage(undefined, "?redirect=%2Ft%2F42");
      expect(
        screen
          .getByRole("link", { name: "Back to login" })
          .getAttribute("href"),
      ).toBe(`/login?redirect=${encodeURIComponent("/t/42")}`);
    } finally {
      happyDOM.setURL("about:blank");
    }
  });

  test("ignores router state that is not a usable email", () => {
    renderPage({ email: 42 });
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("");
  });

  test("a wrong code clears the boxes and says so, without leaving the step", async () => {
    mockVerify.mockResolvedValueOnce({
      data: null,
      error: { status: 400, value: { error: "Invalid or expired code." } },
    });
    renderPage();
    await goToCodeStep();
    await typeCode("000000");
    expect(screen.getByRole("alert").textContent).toBe(
      "Invalid or expired code.",
    );
    expect(boxes().map((b) => (b as HTMLInputElement).value)).toEqual([
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
    expect(boxes()[0]?.getAttribute("aria-invalid")).toBe("true");
    // NOTE: found in a real browser: the request leaves the boxes disabled,
    // so a focus asked for right after it was refused and the next paste
    // went nowhere. The first box has to hold the focus once they re-enable.
    // NOTE: compared by label. `toBe(boxes()[0])` passed here with focus on
    // the sixth box (measured, `===` was false; cause not found: fresh
    // elements in the same file fail it as expected). The label comparison
    // fails without the fix, which is what this needs.
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Digit 1 of 6",
    );
  });

  test("an expired reset session sends the user back to ask for a new code", async () => {
    mockReset.mockResolvedValueOnce({
      data: null,
      error: { status: 400, value: { error: "Ask for a new code." } },
    });
    renderPage();
    await goToCodeStep();
    await typeCode("123456");
    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "newpassword1" },
    });
    fireEvent.change(screen.getByLabelText("Confirm Password"), {
      target: { value: "newpassword1" },
    });
    await settle(
      () =>
        fireEvent.click(
          screen.getByRole("button", { name: "Save new password" }),
        ),
      mockReset.mock.results.at(-1)?.value,
    );
    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(screen.getByText("Ask for a new code.")).toBeTruthy();
  });

  test("a rate limit on the code step shows the server's message", async () => {
    mockVerify.mockResolvedValueOnce({
      data: null,
      error: { status: 429, value: { error: "Too many requests" } },
    });
    renderPage();
    await goToCodeStep();
    await typeCode("123456");
    expect(screen.getByText("Too many requests")).toBeTruthy();
    expect(boxes()).toHaveLength(6);
  });
});
