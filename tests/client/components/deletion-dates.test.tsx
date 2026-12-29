/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import type { Notification } from "@/client/lib/notifications";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../utils/fakeApi";

// NOTE: fazer-ai/projects#1626. The e-mails write the dates of a scheduled deletion in the account's
// timezone, and so does every screen. In Kiritimati (UTC+14) each instant below is already the next day,
// which no other zone but its own offset agrees on.

await stubModule("react-i18next", reactI18nextMock());
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ providers: {} }),
});

const { MeContext } = await import("@/client/contexts/MeContext");
const { ToastProvider } = await import("@/client/components/Toast");
const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { AccountDeletionBanner } = await import(
  "@/client/components/AccountDeletionBanner"
);
const { OrganizationDeletionBanner } = await import(
  "@/client/components/OrganizationDeletionBanner"
);
const { OrganizationDeletionProvider } = await import(
  "@/client/contexts/OrganizationDeletionContext"
);
const { AccountDeletionSection } = await import(
  "@/client/pages/settings/AccountDeletionSection"
);
const { OrganizationDeletionSection } = await import(
  "@/client/pages/settings/OrganizationDeletionSection"
);
const { AdminDeletions } = await import(
  "@/client/components/admin/AdminDeletions"
);
const { NotificationItem } = await import(
  "@/client/components/notifications/NotificationItem"
);

const ZONE = "Pacific/Kiritimati";
const REQUESTED = "2026-12-05T11:00:00.000Z";
const DUE = "2027-01-04T11:00:00.000Z";
const deletion = {
  id: "7",
  requestedAt: REQUESTED,
  dueAt: DUE,
  via: "web",
  requestedBy: { id: "1", name: "Ana", handle: "ana" },
};

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const show = async (screenOf: ReactNode, inOrganization = true) => {
  const page = (
    <MemoryRouter>
      <NavGuardProvider>
        <ToastProvider>
          <TooltipPrimitive.Provider>{screenOf}</TooltipPrimitive.Provider>
        </ToastProvider>
      </NavGuardProvider>
    </MemoryRouter>
  );
  render(
    inOrganization ? (
      <MeContext.Provider
        value={{ me: undefined, timezone: ZONE, refresh: async () => {} }}
      >
        {page}
      </MeContext.Provider>
    ) : (
      page
    ),
  );
  await act(async () => {});
};
const fakes = (routes: Parameters<typeof installFakeApi>[0]) => {
  restore = installFakeApi(routes).restore;
};
const text = () => document.body.textContent ?? "";

test("the account's notice takes the timezone from its own read, which needs no organization", async () => {
  fakes({
    "GET /api/v1/me/account-deletion": () => ({ deletion, timezone: ZONE }),
  });
  await show(<AccountDeletionBanner />, false);
  expect(text()).toContain("will be deleted on Jan 5, 2027");
});

test("the account's notice follows a timezone just saved in the profile", async () => {
  fakes({
    "GET /api/v1/me/account-deletion": () => ({ deletion, timezone: "UTC" }),
  });
  await show(
    <MeContext.Provider
      value={{
        me: { user: { timezone: ZONE } } as never,
        timezone: ZONE,
        refresh: async () => {},
      }}
    >
      <AccountDeletionBanner />
    </MeContext.Provider>,
  );
  expect(text()).toContain("will be deleted on Jan 5, 2027");
});

test("the profile's section shows both dates in the account's timezone", async () => {
  fakes({
    "GET /api/v1/me/deletion": () => ({
      deletion,
      blockers: [],
      hiddenBlockers: 0,
      goesWith: [],
      hiddenGoesWith: 0,
    }),
  });
  await show(<AccountDeletionSection handle="ana" />);
  await screen.findByText(/Jan 5, 2027/);
  expect(text()).toContain("Dec 6, 2026");
  expect(text()).not.toMatch(/Jan 4|Dec 5/);
});

// NOTE: the section words who asked in three ways, each with the date.
test.each([
  ["a person", {}],
  ["the support team", { requestedBy: null, via: "operator" }],
  ["an owner who left", { requestedBy: null }],
])(
  "the organization's notice and section show the dates in the account's timezone, asked by %s",
  async (_, by) => {
    fakes({
      "GET /api/v1/organization/deletion": () => ({
        available: true,
        canManage: true,
        communityGrant: false,
        deletion: { ...deletion, ...by },
      }),
    });
    await show(
      <OrganizationDeletionProvider>
        <OrganizationDeletionBanner />
        <OrganizationDeletionSection
          slug="acme"
          isOwner
          confirm={
            {} as Parameters<typeof OrganizationDeletionSection>[0]["confirm"]
          }
        />
      </OrganizationDeletionProvider>,
    );
    expect(await screen.findAllByText(/Jan 5, 2027/)).toHaveLength(2);
    expect(text()).toContain("Dec 6, 2026");
    expect(text()).not.toMatch(/Jan 4|Dec 5/);
  },
);

test("the operator's list shows the dates in the timezone of whoever looks", async () => {
  const row = {
    subject: "account",
    orgId: null,
    account: { id: "42", handle: "ana", name: "Ana Souza" },
    name: null,
    slug: null,
    requestedAs: null,
    via: "operator",
    requestedBy: null,
    operator: { id: "1", handle: "op", name: "Operadora" },
    reason: "pedido por e-mail",
    requestedAt: REQUESTED,
    dueAt: DUE,
    canceledBy: null,
    canceledVia: null,
    executedAt: null,
    canceledAt: null,
    objectsPending: false,
    objectsBucketChanged: null,
  };
  fakes({
    "GET /api/admin/deletions": () => ({
      data: [
        { ...row, id: "5", status: "scheduled" },
        {
          ...row,
          id: "6",
          status: "canceled",
          canceledAt: "2026-12-10T11:00:00.000Z",
        },
        {
          ...row,
          id: "8",
          status: "executed",
          executedAt: "2026-12-12T11:00:00.000Z",
        },
      ],
      total: 3,
      page: 1,
      totalPages: 1,
      pageSize: 20,
      mailEnabled: true,
    }),
  });
  await show(<AdminDeletions />);
  await screen.findAllByText(/Jan 5, 2027/);
  for (const day of ["Dec 6, 2026", "Dec 11, 2026", "Dec 13, 2026"])
    expect(text()).toContain(day);
  expect(text()).not.toMatch(/Jan 4|Dec 5|Dec 10|Dec 12/);
});

test("the operator is told for which day an account is already scheduled, in their own timezone", async () => {
  fakes({
    "GET /api/admin/deletions": () => ({
      data: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      mailEnabled: true,
    }),
    "GET /api/admin/deletions/accounts": () => ({
      id: "42",
      handle: "ana",
      name: "Ana Souza",
      email: "ana@example.com",
      role: "USER",
      deletion,
      blockers: [],
      goesWith: [],
    }),
  });
  await show(<AdminDeletions />);
  fireEvent.click(await screen.findByRole("tab", { name: "Account" }));
  fireEvent.change(screen.getByLabelText(/Username or e-mail/), {
    target: { value: "@ana" },
  });
  fireEvent.change(screen.getByLabelText(/Reason/), {
    target: { value: "pedido por e-mail" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Schedule deletion" }));
  });
  expect(
    await screen.findByText(/already scheduled, for Jan 5, 2027/),
  ).toBeTruthy();
});

test("the notification to export one's Pessoal says by which day of the account's timezone", async () => {
  await show(
    <NotificationItem
      notification={
        {
          id: "1",
          kind: "personal_export_requested",
          actor: null,
          entityType: "ORGANIZATION",
          entityId: "1",
          task: null,
          project: null,
          excerpt: null,
          exportRequest: { reason: "deletion", deletionDueAt: DUE },
          readAt: null,
          archivedAt: null,
          createdAt: REQUESTED,
        } as unknown as Notification
      }
      onOpen={() => {}}
    />,
  );
  expect(text()).toContain("before deletion on Jan 5, 2027");
});
