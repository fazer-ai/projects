/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi, reply } from "../../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ providers: {} }),
});

const { AccountDeletionSection } = await import(
  "@/client/pages/settings/AccountDeletionSection"
);
const { announceAccountDeletionChanged } = await import(
  "@/client/components/AccountDeletionBanner"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { NavGuardProvider } = await import("@/client/components/NavGuard");

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const org = (id: string, name: string) => ({
  id,
  slug: name.toLowerCase(),
  name,
  suspended: false,
});

// NOTE: fazer-ai/projects#1603. The other person of Dupla leaves with the dialog open.
test("the dialog sends the organizations it shows, and shows one that joined them before asking again", async () => {
  let goesWith: ReturnType<typeof org>[] = [];
  const fake = installFakeApi({
    // NOTE: a sign-in of the last minutes, so the dialog asks for no proof (IdentityProof.test.tsx).
    "GET /api/auth/identity-proof": () => ({
      recentSignIn: true,
      password: true,
      twoFactor: false,
      google: false,
      passkey: false,
    }),
    "GET /api/v1/me/deletion": () => ({
      deletion: null,
      blockers: [],
      hiddenBlockers: 0,
      goesWith,
      hiddenGoesWith: 0,
    }),
    "POST /api/v1/me/deletion": (call: { body: unknown }) => {
      const sent = (call.body as { goesWith: string[] }).goesWith;
      return goesWith.every((o) => sent.includes(o.id))
        ? reply(201, { deletion: null, goesWith, hiddenGoesWith: 0 })
        : reply(409, {
            error: "The list changed",
            code: "account_deletion_goes_with_changed",
            organizations: goesWith,
            hiddenOrganizations: 0,
          });
    },
  });
  restore = fake.restore;
  render(
    <ToastProvider>
      <MemoryRouter>
        <NavGuardProvider>
          <AccountDeletionSection handle="ana" />
        </NavGuardProvider>
      </MemoryRouter>
    </ToastProvider>,
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Delete my account" }),
  );
  const dialog = await screen.findByRole("dialog");
  const typed = () => within(dialog).getByRole("textbox");
  const press = async () => {
    fireEvent.change(typed(), { target: { value: "ana" } });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Schedule deletion" }),
      );
    });
  };

  // NOTE: the section behind the dialog reads the new list; the open confirmation does not take it.
  goesWith = [org("10", "Dupla")];
  await act(async () => announceAccountDeletionChanged());
  await screen.findByText("Dupla");
  expect(dialog.textContent).not.toContain("with everything in them");

  await press();
  await within(dialog).findByText("The list changed");
  expect(dialog.textContent).toContain("with everything in them: Dupla.");
  expect(typed()).toHaveValue("");

  goesWith = [org("10", "Dupla"), org("11", "Trio")];
  await act(async () => announceAccountDeletionChanged());
  await screen.findByText("Trio");
  expect(dialog.textContent).toContain("with everything in them: Dupla.");
  await press();
  expect(dialog.textContent).toContain("in them: Dupla, Trio.");

  await press();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const writes = fake.writes();
  expect(writes.map((c) => c.body)).toEqual([
    { confirm: "ana", goesWith: [] },
    { confirm: "ana", goesWith: ["10"] },
    { confirm: "ana", goesWith: ["10", "11"] },
  ]);
});
