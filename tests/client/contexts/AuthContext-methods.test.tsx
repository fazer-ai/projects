/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#632 (Codex r1 on #642). How the signed-in person gets in (Settings →
// Security) comes with /auth/me, which a sign-in does not answer: after `login`, the previous
// account's methods are gone at once and this one's arrive with the reread, unless another sign-in
// or a logout came first.
let meAnswer: {
  user: { id: string; email: string } | null;
  signInMethods: { password: boolean; google: boolean } | null;
  passwordSignupEnabled?: boolean;
} = { user: null, signInMethods: null };
let meGate: Promise<void> | null = null;
const me = {
  get: async () => {
    const answer = meAnswer;
    if (meGate) await meGate;
    return { data: answer, error: null };
  },
};

await stubModule("@/client/lib/api", {
  api: { api: { auth: { me, logout: { post: async () => ({ data: {} }) } } } },
});

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");

function Probe() {
  const { user, login, refresh, signInMethods, passwordSignupEnabled } =
    useAuth();
  return (
    <>
      <p>{user ? `user ${user.id}` : "nobody"}</p>
      <p>methods {JSON.stringify(signInMethods)}</p>
      <p>password signup {String(passwordSignupEnabled)}</p>
      <button
        type="button"
        onClick={() => login({ id: "2", email: "b@example.com" } as never)}
      >
        in
      </button>
      <button type="button" onClick={() => void refresh()}>
        reread
      </button>
    </>
  );
}

const show = () =>
  render(
    <ThemeProvider>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </ThemeProvider>,
  );

describe("the sign-in methods follow the person signed in", () => {
  afterEach(() => {
    cleanup();
    meGate = null;
    localStorage.clear();
  });

  test("a sign-in drops the last account's methods and applies this one's from the reread", async () => {
    meAnswer = {
      user: { id: "1", email: "a@example.com" },
      signInMethods: { password: false, google: true },
    };
    show();
    expect(
      await screen.findByText('methods {"password":false,"google":true}'),
    ).toBeInTheDocument();

    let release: () => void = () => {};
    meGate = new Promise((resolve) => {
      release = resolve;
    });
    meAnswer = {
      user: { id: "2", email: "b@example.com" },
      signInMethods: { password: true, google: false },
    };
    await act(async () => {
      screen.getByRole("button", { name: "in" }).click();
    });
    expect(screen.getByText("user 2")).toBeInTheDocument();
    expect(screen.getByText("methods null")).toBeInTheDocument();

    await act(async () => {
      release();
    });
    expect(
      await screen.findByText('methods {"password":true,"google":false}'),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r2 on #642. A read started for one sign-in and answering after a logout and another
  // sign-in is not applied over the newer one.
  test("a read that lands after another sign-in is dropped", async () => {
    meAnswer = { user: null, signInMethods: null };
    show();
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    let release: () => void = () => {};
    meGate = new Promise((resolve) => {
      release = resolve;
    });
    meAnswer = {
      user: { id: "2", email: "b@example.com" },
      signInMethods: { password: true, google: true },
    };
    await act(async () => {
      screen.getByRole("button", { name: "in" }).click();
    });
    meGate = null;
    meAnswer = {
      user: { id: "2", email: "b@example.com" },
      signInMethods: { password: false, google: false },
    };
    await act(async () => {
      screen.getByRole("button", { name: "in" }).click();
    });
    expect(
      await screen.findByText('methods {"password":false,"google":false}'),
    ).toBeInTheDocument();
    await act(async () => {
      release();
    });
    expect(
      screen.getByText('methods {"password":false,"google":false}'),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r9 on #642. A full read of the session started while nobody was signed in (the
  // framed sign-in polls one) and answering after a password sign-in does not sign the person out.
  test("a full session read that lands after a sign-in is dropped", async () => {
    meAnswer = { user: null, signInMethods: null };
    show();
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    let release: () => void = () => {};
    meGate = new Promise((resolve) => {
      release = resolve;
    });
    await act(async () => {
      screen.getByRole("button", { name: "reread" }).click();
    });
    meGate = null;
    meAnswer = {
      user: { id: "2", email: "b@example.com" },
      signInMethods: { password: true, google: false },
    };
    await act(async () => {
      screen.getByRole("button", { name: "in" }).click();
    });
    expect(screen.getByText("user 2")).toBeInTheDocument();
    await act(async () => {
      release();
    });
    expect(screen.getByText("user 2")).toBeInTheDocument();
  });

  // NOTE: Codex r14 on #642. The first sign-in ends setup, which opens the password signup; the
  // reread after the sign-in carries that, and the client applies it with the methods.
  test("the reread after a sign-in applies what the deploy now offers", async () => {
    meAnswer = {
      user: null,
      signInMethods: null,
      passwordSignupEnabled: false,
    };
    show();
    expect(
      await screen.findByText("password signup false"),
    ).toBeInTheDocument();
    meAnswer = {
      user: { id: "2", email: "b@example.com" },
      signInMethods: { password: false, google: true },
      passwordSignupEnabled: true,
    };
    await act(async () => {
      screen.getByRole("button", { name: "in" }).click();
    });
    expect(await screen.findByText("password signup true")).toBeInTheDocument();
  });
});
