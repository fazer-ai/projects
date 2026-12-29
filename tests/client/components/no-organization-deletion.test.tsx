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
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi, reply } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#1627. Whoever is in no organization schedules the deletion of their account
// from the screen that says so.

let organizations: { id: string; slug: string; name: string }[];
await stubModule("react-i18next", reactI18nextMock());
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({
    user: { id: "1", role: "USER" },
    organization: null,
    organizations,
    organizationsLoad: "loaded",
    organizationNotFound: true,
    providers: {},
  }),
});
await stubModule("@/client/contexts/ThemeContext", {
  useThemedAsset: (path: string) => ({ src: path }),
  useTheme: () => ({ theme: "dark", resolvedTheme: "dark" }),
});

const { LegacyRedirect, OrganizationGate } = await import(
  "@/client/components/OrganizationGate"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { NavGuardProvider } = await import("@/client/components/NavGuard");

let deletion: { id: string; dueAt: string } | null;
let answer: () => unknown;
let fake: ReturnType<typeof installFakeApi>;
beforeEach(() => {
  organizations = [];
  deletion = null;
  answer = () => {
    deletion = { id: "7", dueAt: "2027-01-04T12:00:00.000Z" };
    return reply(201, { deletion, goesWith: [], hiddenGoesWith: 0 });
  };
  fake = installFakeApi({
    "GET /api/auth/identity-proof": () => ({
      recentSignIn: true,
      password: true,
      twoFactor: false,
      google: false,
      passkey: false,
    }),
    "GET /api/v1/me/account-deletion": () => ({
      deletion,
      timezone: "UTC",
      handle: "ana",
    }),
    "POST /api/v1/me/account-deletion": () => answer(),
  });
});
afterEach(() => {
  cleanup();
  fake.restore();
});

const show = async (page: ReactNode) => {
  render(
    <MemoryRouter>
      <NavGuardProvider>
        <ToastProvider>{page}</ToastProvider>
      </NavGuardProvider>
    </MemoryRouter>,
  );
  await screen.findByRole("button", { name: "Logout" });
  await act(async () => {});
};
const button = () =>
  screen.queryByRole("button", { name: "Delete my account" });
const schedule = async () => {
  fireEvent.click(button() as HTMLElement);
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/from the notice on this screen/)).toBeTruthy();
  fireEvent.change(dialog.getByLabelText(/Type your username/), {
    target: { value: "ana" },
  });
  const send = dialog.getByRole("button", { name: "Schedule deletion" });
  await waitFor(() => expect(send).toBeEnabled());
  await act(async () => {
    fireEvent.click(send);
  });
  return dialog;
};

for (const [name, page] of [
  ["the address with no organization", <LegacyRedirect key="none" />],
  [
    "the address of an organization they are not in",
    <OrganizationGate key="gate">inside</OrganizationGate>,
  ],
] as const)
  test(`scheduling from ${name} brings the notice, and the button leaves until it is cancelled`, async () => {
    await show(page);
    await schedule();
    await screen.findByText(/will be deleted on Jan 4, 2027/);
    expect(fake.writes().map((c) => c.body)).toEqual([
      { confirm: "ana", goesWith: [] },
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(button()).toBeNull();
  });

test("a refusal stays in the dialog, and one scheduled elsewhere meanwhile shows in the notice", async () => {
  await show(<LegacyRedirect />);
  answer = () => {
    deletion = { id: "8", dueAt: "2027-01-04T12:00:00.000Z" };
    return reply(409, {
      code: "account_deletion_scheduled",
      error: "Already scheduled.",
    });
  };
  const dialog = await schedule();
  expect(dialog.getByText("Already scheduled.")).toBeTruthy();
  await screen.findByText(/will be deleted on Jan 4, 2027/);
});

test("someone with another organization is not offered it here", async () => {
  organizations = [{ id: "2", slug: "outra", name: "Outra" }];
  await show(<OrganizationGate>inside</OrganizationGate>);
  expect(screen.getByRole("link", { name: "Outra" })).toBeTruthy();
  expect(button()).toBeNull();
});
