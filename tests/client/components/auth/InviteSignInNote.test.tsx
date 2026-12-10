/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import en from "@/client/locales/en.json";
import { createTestI18n, i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#650. The sign-in on its way to an invite names the invite's address as its
// page shows it, masked, and nothing for an invite that admits nobody any more.

let preview: { data: unknown; error: unknown };
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        invites: (_: { token: string }) => ({ get: async () => preview }),
      },
    },
  },
});

const { InviteSignInNote } = await import(
  "@/client/components/auth/InviteSignInNote"
);

const renderNote = () =>
  render(<InviteSignInNote token={"T".repeat(43)} />, {
    wrapper: i18nWrapper(createTestI18n("en", { en: { translation: en } })),
  });

afterEach(() => {
  cleanup();
});

test("an open invite's address is named masked", async () => {
  preview = { data: { state: "open", email: "n***@example.com" }, error: null };
  renderNote();
  expect(
    await screen.findByText(
      "This invite is for n***@example.com. Sign in with that address.",
    ),
  ).toBeTruthy();
});

test("an invite that admits nobody, or no invite, names nothing", async () => {
  for (const answer of [
    { data: { state: "revoked", email: "n***@example.com" }, error: null },
    { data: null, error: { status: 404, value: {} } },
  ]) {
    preview = answer;
    const { container } = renderNote();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(container.textContent).toBe("");
    cleanup();
  }
});
