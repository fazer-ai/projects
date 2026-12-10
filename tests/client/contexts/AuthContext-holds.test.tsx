/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: who /auth/me says is signed in, and a sign out that the server accepts.
let signedIn: { id: string; email: string } | null = {
  id: "1",
  email: "gabriel@example.com",
};
const me = {
  get: async () => ({ data: { user: signedIn }, error: null }),
};
const logout = { post: async () => ({ data: { ok: true }, error: null }) };

await stubModule("@/client/lib/api", {
  api: { api: { auth: { me, logout } } },
});

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { holdNudge, useNudgeHeldUntil } = await import(
  "@/client/lib/nudgeHolds"
);
const { keepPosted, postedIn, postedSession } = await import(
  "@/client/lib/postedComments"
);

function Probe() {
  const { user, logout: signOut } = useAuth();
  const held = useNudgeHeldUntil("50");
  return (
    <>
      <p>{user ? `user ${user.id}` : "nobody"}</p>
      <p>{held ? "held" : "free"}</p>
      <button type="button" onClick={() => void signOut()}>
        out
      </button>
    </>
  );
}

// NOTE: `findByText` can see "user 1" before React ran the effects of that render, and one of them
// is the cleanup that clears what the tab held for nobody (the previous person). Left pending, it
// ran at the end of the `act` that held the nudge or kept the comment, and the test read "free"
// (CI on fazer-ai/projects#538). `settled` flushes them before the test writes anything.
const settled = () => act(async () => {});

// NOTE: Codex r10 on fazer-ai/projects#277. The "Cobrar" holds are what the tab knows of the person
// signed in: signing out drops them, so the next person on the device starts from the server.
describe("the nudge holds follow the person signed in", () => {
  afterEach(() => {
    cleanup();
    signedIn = { id: "1", email: "gabriel@example.com" };
  });

  test("signing out clears them", async () => {
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await settled();
    act(() => holdNudge("50", new Date(Date.now() + 3_600_000).toISOString()));
    expect(screen.getByText("held")).toBeInTheDocument();
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    expect(screen.getByText("free")).toBeInTheDocument();
  });
});

// NOTE: #400. The comments posted on this tab and not yet read back are the person's too.
describe("the comments posted here follow the person signed in", () => {
  afterEach(() => {
    cleanup();
    signedIn = { id: "1", email: "gabriel@example.com" };
  });

  test("signing out clears them", async () => {
    render(
      <ThemeProvider>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("user 1")).toBeInTheDocument();
    await settled();
    const comment = { id: "10", body: "meu" } as never;
    keepPosted("TASK:1", { comment, at: 1 }, postedSession());
    expect(postedIn("TASK:1")).toHaveLength(1);
    await act(async () => {
      screen.getByRole("button", { name: "out" }).click();
    });
    expect(await screen.findByText("nobody")).toBeInTheDocument();
    expect(postedIn("TASK:1")).toHaveLength(0);
  });
});
