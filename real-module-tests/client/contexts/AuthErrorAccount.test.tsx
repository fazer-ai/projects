/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

const rita = {
  id: "rita",
  email: "rita@example.com",
  name: "Rita",
  role: "USER",
  createdAt: null,
  hasPassword: true,
  googleLinked: false,
  twoFactorEnabled: false,
  avatarUrl: null,
};

const errorReporting = {
  dsn: "https://pubkey@errors.example/9",
  release: "app@1.2.3",
  environment: "production",
};
let signedIn: typeof rita | null = null;
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        me: {
          get: async () => ({
            data: { user: signedIn, errorReporting },
            error: null,
          }),
        },
        logout: { post: async () => ({ data: { ok: true }, error: null }) },
      },
    },
  },
});

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { startErrorReporting, stopErrorReporting } = await import(
  "@/client/lib/errorReporting"
);

const bodies: string[] = [];
const realFetch = globalThis.fetch;
const realConsoleError = console.error;

afterEach(async () => {
  signedIn = null;
  bodies.length = 0;
  cleanup();
  await stopErrorReporting();
  console.error = realConsoleError;
  globalThis.fetch = realFetch;
});

// NOTE: where React hands an error no boundary of the app caught.
const uncaught = (error: Error) =>
  window.dispatchEvent(
    new ErrorEvent("error", { error, message: error.message }),
  );

class Boundary extends Component<{ children: ReactNode }, { broke: boolean }> {
  override state = { broke: false };
  static getDerivedStateFromError() {
    return { broke: true };
  }
  override componentDidCatch(error: Error) {
    uncaught(error);
  }
  override render() {
    return this.state.broke ? "broken" : this.props.children;
  }
}

function FirstScreen() {
  const { user, login } = useAuth();
  if (user) throw new TypeError("first screen broke");
  return (
    <button type="button" onClick={() => login(rita)}>
      enter
    </button>
  );
}

function SignOut() {
  const { user, logout } = useAuth();
  return user ? (
    <button type="button" onClick={() => void logout()}>
      leave
    </button>
  ) : null;
}

// NOTE: a screen that breaks while it first renders never lets the effects of the provider above it run
// before its error is reported.
async function open(screenOf: ReactNode) {
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    return new Response("{}");
  }) as unknown as typeof fetch;
  console.error = () => {};
  await startErrorReporting(errorReporting);
  render(
    <ThemeProvider>
      <AuthProvider>{screenOf}</AuthProvider>
    </ThemeProvider>,
    { wrapper: i18nWrapper() },
  );
}
async function sent() {
  await stopErrorReporting();
  const events = bodies.map((body) => JSON.parse(body.split("\n")[2] ?? "{}"));
  return events.map((e) => [e.exception.values.at(-1).type, e.user]);
}

test("an error of the first screen after the sign-in, and the next of a cleared session, carry the right account", async () => {
  await open(
    <Boundary>
      <FirstScreen />
    </Boundary>,
  );
  const enter = await screen.findByText("enter");
  act(() => enter.click());
  expect(screen.getByText("broken")).toBeTruthy();
  act(() => {
    window.dispatchEvent(new Event("auth:unauthorized"));
  });
  uncaught(new RangeError("signed out broke"));
  expect(await sent()).toEqual([
    ["TypeError", { id: "rita", ip_address: null }],
    ["RangeError", { ip_address: null }],
  ]);
});

test("an error of the first screen of a session that was open carries its account, and none after the sign-out", async () => {
  signedIn = rita;
  await open(
    <>
      <Boundary>
        <FirstScreen />
      </Boundary>
      <SignOut />
    </>,
  );
  const leave = await screen.findByText("leave");
  expect(screen.getByText("broken")).toBeTruthy();
  await act(async () => leave.click());
  await waitFor(() => expect(screen.queryByText("leave")).toBeNull());
  uncaught(new RangeError("signed out broke"));
  expect(await sent()).toEqual([
    ["TypeError", { id: "rita", ip_address: null }],
    ["RangeError", { ip_address: null }],
  ]);
});
