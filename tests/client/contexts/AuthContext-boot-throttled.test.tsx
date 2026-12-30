/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

const PERSON = { id: "7", email: "ana@example.com", name: "Ana", role: "USER" };

const signedOut = () => ({ data: { user: null }, error: null });
const signedIn = () => ({ data: { user: PERSON }, error: null });
const page = () => ({ data: "<!doctype html><p>proxy</p>", error: null });
const refused = (retryAfter?: string) => () => ({
  data: null,
  error: { status: 429, value: "Too many requests" },
  response: {
    headers: new Headers(retryAfter ? { "Retry-After": retryAfter } : {}),
  },
});

let answer: () => unknown = signedOut;
let reads = 0;
let signIn = () => {};
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        me: {
          get: async () => {
            reads += 1;
            return answer();
          },
        },
      },
    },
  },
});

const realBootRetry = await import("@/client/lib/bootRetry");
const realResolve = realBootRetry.resolveWithRetries;
await stubModule("@/client/lib/bootRetry", {
  resolveWithRetries: (args: Parameters<typeof realResolve>[0]) =>
    realResolve({ ...args, backoffMs: [], sleep: async () => {} }),
});

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");

function Who() {
  const { user, login, organizationsLoad } = useAuth();
  signIn = () => login(PERSON as Parameters<typeof login>[0]);
  return (
    <>
      <p>{user ? `IN ${user.name}` : "LOGIN"}</p>
      <p>{`ORGS ${organizationsLoad}`}</p>
    </>
  );
}

async function boot() {
  render(
    <ThemeProvider>
      <AuthProvider>
        <Who />
      </AuthProvider>
    </ThemeProvider>,
  );
  await passes(0);
}

async function passes(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
}

const retryButton = () => screen.queryByRole("button", { name: "Try again" });

// NOTE: fazer-ai/projects#1635. A 429 on the first read of the session used to count as "nobody is signed in",
// and sent a person with an open session to the login.
describe("AuthProvider when the first session read is refused or is not the app's", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    reads = 0;
  });
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
    answer = signedOut;
  });

  test("a 429 waits on the connection screen and opens signed in once the wait is over", async () => {
    answer = refused("25");
    await boot();
    expect(retryButton()).toBeInTheDocument();
    expect(screen.queryByText("LOGIN")).toBeNull();
    answer = signedIn;
    await passes(24_000);
    expect(reads).toBe(1);
    await passes(1_500);
    expect(reads).toBe(2);
    expect(screen.getByText("IN Ana")).toBeInTheDocument();
  });

  test("coming back to the tab or online does not ask before the wait is over", async () => {
    answer = refused("25");
    await boot();
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await passes(0);
    expect(reads).toBe(1);
  });

  test("the button asks at once, and a new refusal starts a new wait", async () => {
    answer = refused("25");
    await boot();
    await passes(20_000);
    await act(async () => retryButton()?.click());
    await passes(0);
    expect(reads).toBe(2);
    expect(retryButton()).toBeInTheDocument();
    await passes(20_000);
    expect(reads).toBe(2);
    answer = signedIn;
    await passes(6_000);
    expect(screen.getByText("IN Ana")).toBeInTheDocument();
  });

  test("a 429 that names no wait is asked again on the usual timer, refusal after refusal", async () => {
    answer = refused();
    await boot();
    await passes(10_000);
    expect(reads).toBe(2);
    await passes(10_000);
    expect(reads).toBe(3);
    answer = signedOut;
    await passes(10_000);
    expect(screen.getByText("LOGIN")).toBeInTheDocument();
  });

  test("a page a proxy answered is not read as signed out", async () => {
    answer = page;
    await boot();
    expect(retryButton()).toBeInTheDocument();
    expect(screen.queryByText("LOGIN")).toBeNull();
    answer = signedIn;
    await passes(10_000);
    expect(screen.getByText("IN Ana")).toBeInTheDocument();
  });

  test("a read that never answers does not stop the ones after it", async () => {
    answer = page;
    await boot();
    answer = () => new Promise(() => {});
    await passes(10_000);
    expect(reads).toBe(2);
    answer = signedIn;
    await passes(10_000);
    expect(reads).toBe(3);
    expect(screen.getByText("IN Ana")).toBeInTheDocument();
  });

  test("a page a proxy answers right after a sign-in is not read as no organizations", async () => {
    await boot();
    answer = page;
    await act(async () => signIn());
    await passes(0);
    expect(screen.getByText("IN Ana")).toBeInTheDocument();
    expect(screen.getByText("ORGS failed")).toBeInTheDocument();
  });
});
