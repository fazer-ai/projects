/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#1585. The account's notice follows what happens elsewhere, on the signals the
// organization's shares (useRefreshInView.test.tsx has their timing).

let deletion: { id: string; dueAt: string } | null = null;
let reads = 0;
await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        me: {
          "account-deletion": {
            get: async () => {
              reads += 1;
              return { data: { deletion }, error: null };
            },
          },
        },
      },
    },
  },
});

const { ToastProvider } = await import("@/client/components/Toast");

const { AccountDeletionBanner } = await import(
  "@/client/components/AccountDeletionBanner"
);

afterEach(cleanup);

test("coming back to the tab shows a deletion scheduled elsewhere, with one read", async () => {
  render(
    <ToastProvider>
      <AccountDeletionBanner />
    </ToastProvider>,
  );
  await act(async () => {});
  expect(reads).toBe(1);
  deletion = { id: "7", dueAt: "2026-12-31T12:00:00.000Z" };
  await new Promise((resolve) => setTimeout(resolve, 1010));
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(reads).toBe(2);
});
