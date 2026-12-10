/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: what /auth/me answers next: a network failure (the fetch rejects) or a signed-out 200.
let reachable = false;
const me = {
  get: async () => {
    if (!reachable) throw new TypeError("Load failed");
    return { data: { user: null }, error: null };
  },
};

await stubModule("@/client/lib/api", { api: { api: { auth: { me } } } });

// NOTE: the real retry loop with no backoff, so a boot that never reaches the server ends at once
// instead of after the ~4.5s of the real schedule.
const realBootRetry = await import("@/client/lib/bootRetry");
const realResolve = realBootRetry.resolveWithRetries;
await stubModule("@/client/lib/bootRetry", {
  resolveWithRetries: (args: Parameters<typeof realResolve>[0]) =>
    realResolve({ ...args, backoffMs: [], sleep: async () => {} }),
});

const { AuthProvider } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");

function renderApp() {
  return render(
    <ThemeProvider>
      <AuthProvider>
        <p>APP_ROUTES</p>
      </AuthProvider>
    </ThemeProvider>,
  );
}

// NOTE: fazer-ai/projects#202. A boot that never reaches the server used to fall through to the
// routes as "signed out", and ProtectedRoute sent the user to /login.
describe("AuthProvider when the boot cannot reach the server", () => {
  afterEach(() => {
    cleanup();
    reachable = false;
  });

  test("shows the connection screen instead of the routes", async () => {
    renderApp();
    expect(
      await screen.findByRole("button", { name: "Try again" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("APP_ROUTES")).toBeNull();
  });

  test("renders the routes once a retry gets an answer", async () => {
    renderApp();
    const retry = await screen.findByRole("button", { name: "Try again" });
    reachable = true;
    await act(async () => {
      retry.click();
    });
    expect(await screen.findByText("APP_ROUTES")).toBeInTheDocument();
  });
});
