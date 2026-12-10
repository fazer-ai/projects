/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#739. The operator's new-version notice is the tab's copy of what the server
// told THAT person: signing out drops it, so the next one in the tab never sees the last operator's.
const me = {
  get: async () => ({
    data: { user: { id: "1", email: "op@example.com", role: "ADMIN" } },
    error: null,
  }),
};
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: { me, logout: { post: async () => ({ data: {} }) } },
      updates: {
        get: async () => ({
          data: {
            enabled: true,
            available: true,
            currentVersion: "1.2.0",
            latestVersion: "1.3.0",
            releaseUrl: null,
          },
        }),
      },
    },
  },
});

const { AuthProvider, useAuth } = await import("@/client/contexts/AuthContext");
const { ThemeProvider } = await import("@/client/contexts/ThemeContext");
const { resetUpdateStatus, useUpdateStatus } = await import(
  "@/client/lib/updateStatus"
);

function Probe() {
  const { user, logout } = useAuth();
  const update = useUpdateStatus(true);
  return (
    <>
      <p>{user ? `user ${user.id}` : "nobody"}</p>
      <p>{update ? `notice ${update.latestVersion}` : "no notice"}</p>
      <button type="button" onClick={() => void logout()}>
        out
      </button>
    </>
  );
}

afterEach(() => {
  cleanup();
  resetUpdateStatus();
  localStorage.clear();
});

test("signing out drops the operator's new-version notice", async () => {
  render(
    <ThemeProvider>
      <AuthProvider>
        <Probe />
      </AuthProvider>
    </ThemeProvider>,
  );
  expect(await screen.findByText("user 1")).toBeInTheDocument();
  expect(await screen.findByText("notice 1.3.0")).toBeInTheDocument();

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "out" }));
  });
  expect(await screen.findByText("nobody")).toBeInTheDocument();
  expect(screen.getByText("no notice")).toBeInTheDocument();
});
