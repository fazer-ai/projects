/// <reference lib="dom" />

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

let status = {
  enabled: false,
  enabledAt: null as string | null,
  recoveryCodesRemaining: 0,
};
const mockStatus = mock(async () => ({ data: status, error: null }));
const mockEnroll = mock(async (_body: { password: string }) => ({
  data: {
    secret: "JBSWY3DPEHPK3PXP",
    otpauthUri: "otpauth://totp/app:a?secret=JBSWY3DPEHPK3PXP",
  },
  error: null as { status: number; value: unknown } | null,
}));
const mockConfirm = mock(async (_body: { code: string }) => ({
  data: null as { recoveryCodes: string[] } | null,
  error: null as { status: number; value: unknown } | null,
}));

// NOTE: carries the other auth routes the settings and login pages call:
// stubModule hands the real module back when the file ends (tests/utils/stub-module.ts).
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        me: { patch: mock(async () => ({ data: null, error: null })) },
        password: { post: mock(async () => ({ data: null, error: null })) },
        login: {
          post: mock(async () => ({ data: null, error: null })),
          "2fa": { post: mock(async () => ({ data: null, error: null })) },
        },
        "2fa": {
          get: mockStatus,
          enroll: Object.assign(
            { post: mockEnroll },
            { confirm: { post: mockConfirm } },
          ),
          disable: { post: mock(async () => ({ data: null, error: null })) },
          "recovery-codes": {
            post: mock(async () => ({ data: null, error: null })),
          },
        },
      },
    },
  },
});

const mockUpdateSignInMethods = mock((_fields: unknown) => {});
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({
    user: { id: "u1", email: "a@example.com" },
    providers: {},
    signInMethods: { password: true, google: false, twoFactor: false },
    updateSignInMethods: mockUpdateSignInMethods,
  }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

const { ToastProvider } = await import("@/client/components");
const { SecurityTwoFactorSection } = await import(
  "@/client/pages/settings/SecurityTwoFactorSection"
);

beforeEach(() => {
  status = { enabled: false, enabledAt: null, recoveryCodesRemaining: 0 };
  mockEnroll.mockClear();
  mockConfirm.mockClear();
  mockUpdateSignInMethods.mockClear();
});

afterEach(() => {
  cleanup();
});

async function typeCode(code: string) {
  const boxes = screen.getAllByRole("textbox");
  await act(async () => {
    fireEvent.paste(boxes[0] as HTMLElement, {
      clipboardData: { getData: () => code },
    });
  });
}

// NOTE: nothing is on until a code from the shown secret confirms it, and the
// recovery codes appear once, at that moment.
test("turning it on shows the QR and the key, refuses a wrong code and then shows the recovery codes", async () => {
  render(
    <ToastProvider>
      <SecurityTwoFactorSection />
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await waitFor(() => expect(screen.getByText("Off")).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(
    dialog.querySelector("input[type=password]") as HTMLInputElement,
    { target: { value: "password123" } },
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
  });
  expect(mockEnroll).toHaveBeenCalledWith({ password: "password123" });
  await waitFor(() =>
    expect(
      screen.getByRole("img", { name: "QR code for your authenticator app" }),
    ).toBeDefined(),
  );
  expect(screen.getByTestId("two-factor-secret").textContent).toBe(
    "JBSW Y3DP EHPK 3PXP",
  );

  mockConfirm.mockImplementationOnce(async () => ({
    data: null,
    error: { status: 400, value: { error: "That code did not work." } },
  }));
  await typeCode("000000");
  await waitFor(() =>
    expect(screen.getByText("That code did not work.")).toBeDefined(),
  );
  expect(mockUpdateSignInMethods).not.toHaveBeenCalledWith({
    twoFactor: true,
  });

  const codes = Array.from({ length: 10 }, (_, i) => `aaaa${i}-bbbbb`);
  mockConfirm.mockImplementationOnce(async () => ({
    data: { recoveryCodes: codes },
    error: null,
  }));
  status = {
    enabled: true,
    enabledAt: new Date().toISOString(),
    recoveryCodesRemaining: 10,
  };
  await typeCode("123456");
  await waitFor(() => expect(screen.getByText("aaaa0-bbbbb")).toBeDefined());
  expect(screen.getAllByRole("listitem")).toHaveLength(10);
  expect(mockUpdateSignInMethods).toHaveBeenCalledWith({ twoFactor: true });

  // NOTE: the codes are never shown again, so Esc must not throw them away;
  // only the acknowledgment closes the dialog.
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.getByText("aaaa0-bbbbb")).toBeDefined();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "I saved my codes" }));
  });
  await waitFor(() => expect(screen.queryByText("aaaa0-bbbbb")).toBeNull());
});

// NOTE: 2FA turned on elsewhere after this tab loaded its session: the
// session follows the status read, which is what the passkey form asks.
test("a status read that disagrees with the session updates the session", async () => {
  status = {
    enabled: true,
    enabledAt: new Date().toISOString(),
    recoveryCodesRemaining: 10,
  };
  render(
    <ToastProvider>
      <SecurityTwoFactorSection />
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await waitFor(() =>
    expect(mockUpdateSignInMethods).toHaveBeenCalledWith({
      twoFactor: true,
    }),
  );
});

// NOTE: Codex r4 on fazer-ai/projects#633. A status read still out when the screen goes away (a
// logout, then another account) must not land on the next account's sign-in methods.
test("a status read that lands after the screen went away changes nothing", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  status = {
    enabled: true,
    enabledAt: new Date().toISOString(),
    recoveryCodesRemaining: 10,
  };
  mockStatus.mockImplementationOnce(async () => {
    await gate;
    return { data: status, error: null };
  });
  const view = render(
    <ToastProvider>
      <SecurityTwoFactorSection />
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await waitFor(() => expect(mockStatus).toHaveBeenCalled());
  view.unmount();
  await act(async () => {
    release();
    await gate;
  });
  expect(mockUpdateSignInMethods).not.toHaveBeenCalled();
});
