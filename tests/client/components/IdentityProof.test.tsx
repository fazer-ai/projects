/// <reference lib="dom" />

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi, reply } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#1216. What the dialog that schedules an account's deletion asks for, which is
// the same part the organization's dialog renders.

await stubModule("react-i18next", reactI18nextMock());
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ providers: { google: { clientId: "client" } } }),
});
await stubModule("@/client/components/GoogleSignInButton", {
  GoogleSignInButton: ({
    onCredential,
    onError,
    disabled,
  }: {
    onCredential: (credential: string) => void;
    onError: () => void;
    disabled: boolean;
  }) => {
    // NOTE: a blocked script fails each time the real button is drawn, and it is drawn again when it is
    // enabled again.
    // biome-ignore lint/correctness/useExhaustiveDependencies: only when it is drawn.
    useEffect(() => {
      if (googleBlocked && !disabled) onError();
    }, [disabled]);
    return (
      <button type="button" onClick={() => onCredential("from-google")}>
        Google
      </button>
    );
  },
});
let passkeyAnswer: () => Promise<unknown>;
let supported: boolean;
let googleBlocked = false;
const { PasskeyCancelled } = await import("@/client/lib/passkey");
await stubModule("@/client/lib/passkey", {
  passkeysSupported: () => supported,
  passkeyProof: () => passkeyAnswer(),
});

const { AccountDeletionSection } = await import(
  "@/client/pages/settings/AccountDeletionSection"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { NavGuardProvider } = await import("@/client/components/NavGuard");

const NONE = {
  recentSignIn: false,
  password: false,
  twoFactor: false,
  google: false,
  passkey: false,
};
let options: typeof NONE | null;
let answer: () => unknown;
let fake: ReturnType<typeof installFakeApi>;

beforeEach(() => {
  supported = true;
  googleBlocked = false;
  passkeyAnswer = async () => ({ challengeId: "c", response: { id: "k" } });
  answer = () =>
    reply(201, { deletion: null, goesWith: [], hiddenGoesWith: 0 });
  fake = installFakeApi({
    "GET /api/auth/identity-proof": () =>
      options ?? reply(503, { error: "down" }),
    "GET /api/v1/me/deletion": () => ({
      deletion: null,
      blockers: [],
      hiddenBlockers: 0,
      goesWith: [],
      hiddenGoesWith: 0,
    }),
    "POST /api/v1/me/deletion": () => answer(),
  });
});
afterEach(() => {
  cleanup();
  fake.restore();
});

// NOTE: the button that shows the password names it too.
const INPUT = { selector: "input" };

const refuse = (status: number, code: string, error: string) => () =>
  reply(status, { code, error });

async function openWith(has: Partial<typeof NONE> | null) {
  options = has && { ...NONE, ...has };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/profile"]}>
        <NavGuardProvider>
          <AccountDeletionSection handle="ana" />
        </NavGuardProvider>
      </MemoryRouter>
    </ToastProvider>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Delete my account" }),
  );
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByLabelText(/Type your username/), {
    target: { value: "ana" },
  });
  await waitFor(() => expect(dialog.queryByRole("status")).toBeNull());
  return dialog;
}
type Dialog = Awaited<ReturnType<typeof openWith>>;

const scheduleOf = (dialog: Dialog) =>
  dialog.getByRole("button", { name: "Schedule deletion" });
const press = (button: HTMLElement) =>
  act(async () => {
    fireEvent.click(button);
  });
const type = (dialog: Dialog, label: RegExp, value: string) =>
  fireEvent.change(dialog.getByLabelText(label, INPUT), {
    target: { value },
  });
const sent = () =>
  fake.writes().map((c) => (c.body as { proof?: unknown }).proof);

test("a recent sign-in asks for nothing, until the server says it is no longer recent", async () => {
  const dialog = await openWith({ recentSignIn: true, password: true });
  expect(dialog.queryByLabelText(/Current password/, INPUT)).toBeNull();
  options = { ...NONE, password: true };
  answer = refuse(403, "identity_required", "Confirm it is you to continue.");
  await press(scheduleOf(dialog));
  expect(await dialog.findByLabelText(/Current password/, INPUT)).toBeTruthy();
  expect(dialog.getByRole("alert").textContent).toBe(
    "Confirm it is you to continue.",
  );
  expect(dialog.getByLabelText(/Type your username/)).toHaveValue("ana");
  expect(scheduleOf(dialog)).toBeDisabled();
  expect(sent()).toEqual([undefined]);
});

test("the password goes with the code when the account has one, and a wrong one is said in its field", async () => {
  const dialog = await openWith({ password: true, twoFactor: true });
  expect(dialog.queryByRole("button", { name: "Google" })).toBeNull();
  expect(dialog.queryByRole("button", { name: /passkey/ })).toBeNull();
  type(dialog, /Current password/, "secret");
  expect(scheduleOf(dialog)).toBeDisabled();
  type(dialog, /Code from/, " 123456 ");
  for (const [code, label] of [
    ["identity_wrong_password", /Current password/],
    ["identity_wrong_code", /Code from/],
  ] as const) {
    answer = refuse(400, code, `refused: ${code}`);
    await press(scheduleOf(dialog));
    expect(dialog.getAllByText(/^refused:/)).toHaveLength(1);
    expect(dialog.getByLabelText(label, INPUT)).toHaveAccessibleDescription(
      new RegExp(`refused: ${code}`),
    );
  }
  expect(dialog.getByLabelText(/Current password/, INPUT)).toHaveValue(
    "secret",
  );
  expect(sent()[0]).toEqual({ password: "secret", code: "123456" });
});

test("Google and a passkey confirm first, and a refused one is asked again", async () => {
  const dialog = await openWith({
    password: true,
    google: true,
    passkey: true,
  });
  answer = refuse(400, "identity_wrong_google", "Not this Google account.");
  await press(dialog.getByRole("button", { name: "Google" }));
  expect(dialog.getByRole("status").textContent).toContain("Almost there");
  expect(dialog.queryByLabelText(/Current password/, INPUT)).toBeNull();
  await press(scheduleOf(dialog));
  expect(dialog.getByRole("alert").textContent).toBe(
    "Not this Google account.",
  );
  expect(scheduleOf(dialog)).toBeDisabled();

  passkeyAnswer = async () => {
    throw new PasskeyCancelled();
  };
  const passkey = () =>
    dialog.getByRole("button", { name: "Confirm with a passkey" });
  await press(passkey());
  expect(dialog.queryByRole("alert")).toBeNull();
  expect(scheduleOf(dialog)).toBeDisabled();

  passkeyAnswer = async () => ({ challengeId: "c", response: { id: "k" } });
  await press(passkey());
  answer = () =>
    reply(201, { deletion: null, goesWith: [], hiddenGoesWith: 0 });
  await press(scheduleOf(dialog));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(sent()).toEqual([
    { googleCredential: "from-google" },
    { passkey: { challengeId: "c", response: { id: "k" } } },
  ]);
});

// NOTE: fazer-ai/projects#1624. The refused proof draws the Google button again, and a blocked script
// fails again there.
test("a blocked Google script does not take the place of what the server refused", async () => {
  googleBlocked = true;
  const dialog = await openWith({
    password: true,
    google: true,
    passkey: true,
  });
  const alert = () => dialog.getByRole("alert").textContent;
  expect(alert()).toBe("Google sign-in failed");
  await press(dialog.getByRole("button", { name: "Confirm with a passkey" }));
  expect(dialog.queryByRole("alert")).toBeNull();
  answer = refuse(400, "identity_passkey_expired", "Confirm again.");
  await press(scheduleOf(dialog));
  expect(alert()).toBe("Confirm again.");
});

test("an account with no way to confirm here is told to sign in again", async () => {
  supported = false;
  const dialog = await openWith({ passkey: true });
  expect(dialog.getByText(/sign out, sign in again/)).toBeTruthy();
  expect(scheduleOf(dialog)).toBeDisabled();
});

// NOTE: the collab shows the app in a frame, where neither the passkey nor Google's popup works.
test("inside a frame Google and the passkey give way to the same page in a new tab", async () => {
  const top = Object.getOwnPropertyDescriptor(window, "top");
  Object.defineProperty(window, "top", { configurable: true, value: {} });
  try {
    const both = await openWith({ password: true, google: true });
    expect(both.queryByRole("button", { name: "Google" })).toBeNull();
    const link = both.getByRole("link", { name: "Confirm in a new tab" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("href")).toEndWith("/settings/profile");
    type(both, /Current password/, "secret");
    expect(scheduleOf(both)).toBeEnabled();
    cleanup();
    const passkey = await openWith({ passkey: true });
    expect(passkey.queryByRole("button", { name: /passkey/ })).toBeNull();
    expect(passkey.getByRole("link", { name: /new tab/ })).toBeInTheDocument();
    expect(passkey.queryByText(/sign out, sign in again/)).toBeNull();
    cleanup();
    const only = await openWith({ password: true });
    expect(only.queryByRole("link", { name: /new tab/ })).toBeNull();
    cleanup();
    const none = await openWith({});
    expect(none.getByText(/sign out, sign in again/)).toBeInTheDocument();
  } finally {
    if (top) Object.defineProperty(window, "top", top);
    else Reflect.deleteProperty(window, "top");
  }
});

test("a second factor turned on meanwhile brings its field", async () => {
  const dialog = await openWith({ password: true });
  type(dialog, /Current password/, "secret");
  options = { ...NONE, password: true, twoFactor: true };
  answer = refuse(422, "identity_wrong_code", "That code did not work");
  await press(scheduleOf(dialog));
  expect(
    await dialog.findByLabelText(/Code from your authenticator/, INPUT),
  ).toBeInTheDocument();
});

test("a failed read of the ways offers to try again", async () => {
  const dialog = await openWith(null);
  options = { ...NONE, password: true };
  await press(await dialog.findByRole("button", { name: "Retry" }));
  expect(await dialog.findByLabelText(/Current password/, INPUT)).toBeTruthy();
});
