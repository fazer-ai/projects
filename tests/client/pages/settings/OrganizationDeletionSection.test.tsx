/// <reference lib="dom" />

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import type { ConfirmPayload } from "@/client/components/ConfirmDialog";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#1585. The banner and the section over one read of the organization's deletion.

await stubModule("react-i18next", {
  useTranslation: () => ({
    t: (key: string, fallback?: string, values?: Record<string, string>) =>
      (fallback ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (_, name: string) => values?.[name] ?? "",
      ),
    i18n: { language: "en" },
  }),
});

const request = (id: string) => ({
  id,
  requestedAt: "2026-12-01T12:00:00.000Z",
  dueAt: "2026-12-31T12:00:00.000Z",
  via: "web",
  requestedBy: { id: "1", name: "Dona", handle: "dona" },
});
type Refusal = { status: number; value: unknown };
type Answer = { data: unknown; error: Refusal | null };

// NOTE: what the server holds. Each write is answered by the function the test sets.
let open: ReturnType<typeof request> | null;
let canManage: boolean;
let failReads: boolean;
let reads: number;
// NOTE: while set, a read has seen the server's state and its answer has not come back.
let held: Promise<void> | null;
let onSchedule: () => Answer;
let onCancel: () => Answer;

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ providers: {} }),
});
await stubModule("@/client/lib/api", {
  api: {
    api: {
      auth: {
        // NOTE: a sign-in of the last minutes, so the dialog asks for no proof
        // (IdentityProof.test.tsx).
        "identity-proof": {
          get: async () => ({
            data: {
              recentSignIn: true,
              password: true,
              twoFactor: false,
              google: false,
              passkey: false,
            },
            error: null,
          }),
        },
      },
      v1: {
        organization: {
          deletion: {
            get: async () => {
              reads += 1;
              const seen: Answer = failReads
                ? { data: null, error: { status: 503, value: null } }
                : {
                    data: {
                      available: true,
                      canManage,
                      communityGrant: false,
                      deletion: open,
                    },
                    error: null,
                  };
              await held;
              return seen;
            },
            post: async () => onSchedule(),
            delete: async () => onCancel(),
          },
        },
      },
    },
  },
});

const { ConfirmDialog } = await import("@/client/components/ConfirmDialog");
const { useModalController } = await import("@/client/components/Modal");
const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { ToastProvider } = await import("@/client/components/Toast");

const { OrganizationDeletionBanner } = await import(
  "@/client/components/OrganizationDeletionBanner"
);
const {
  announceOrganizationDeletionChanged,
  OrganizationDeletionProvider,
  useOrganizationDeletion,
} = await import("@/client/contexts/OrganizationDeletionContext");
const { OrganizationDeletionSection } = await import(
  "@/client/pages/settings/OrganizationDeletionSection"
);

function Page({ isOwner, onPage }: { isOwner: boolean; onPage: boolean }) {
  const [opened, setOpened] = useState(onPage);
  const confirm = useModalController<ConfirmPayload>();
  const { setCanManage } = useOrganizationDeletion();
  const { pathname, search } = useLocation();
  return (
    <>
      <output data-testid="address">{pathname + search}</output>
      <OrganizationDeletionBanner />
      <button type="button" onClick={() => setCanManage(false)}>
        step down
      </button>
      <button type="button" onClick={() => setOpened(true)}>
        go to settings
      </button>
      {opened && (
        <OrganizationDeletionSection
          slug="acme"
          confirm={confirm}
          isOwner={isOwner}
        />
      )}
      <ConfirmDialog modal={confirm} />
    </>
  );
}

const SETTINGS = "/settings/organization";
const show = async (isOwner = true, onPage = true, address = SETTINGS) => {
  render(
    <MemoryRouter initialEntries={[address]}>
      <NavGuardProvider>
        <ToastProvider>
          <OrganizationDeletionProvider>
            <Page isOwner={isOwner} onPage={onPage} />
          </OrganizationDeletionProvider>
        </ToastProvider>
      </NavGuardProvider>
    </MemoryRouter>,
  );
  await act(async () => {});
};
const readElsewhere = () =>
  act(async () => {
    announceOrganizationDeletionChanged();
  });
const comeBack = async () => {
  await new Promise((resolve) => setTimeout(resolve, 1010));
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
};
const press = (name: string) =>
  act(async () => {
    const buttons = screen.getAllByRole("button", { name });
    fireEvent.click(buttons[buttons.length - 1] as HTMLElement);
  });
const banner = () => screen.queryByText(/This organization will be deleted/);
const openAndType = async () => {
  await press("Delete organization");
  fireEvent.change(await screen.findByRole("textbox"), {
    target: { value: "acme" },
  });
};
const cancelOnScreen = async () => {
  await press("Cancel deletion");
  await screen.findByText("Cancel the deletion?");
  await press("Keep the organization");
};
const dialogGone = () =>
  waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

beforeEach(() => {
  open = null;
  canManage = true;
  failReads = false;
  reads = 0;
  held = null;
  onSchedule = () => {
    open = request("10");
    return { data: { deletion: open }, error: null };
  };
  onCancel = () => {
    open = null;
    return { data: null, error: null };
  };
});
afterEach(cleanup);

test("scheduling reads once and shows in the section and in the banner", async () => {
  await show();
  expect(reads).toBe(1);
  await openAndType();
  await press("Schedule deletion");
  expect(await screen.findByText("Deletion scheduled.")).toBeTruthy();
  expect(reads).toBe(2);
  expect(banner()).not.toBeNull();
  expect(screen.getByRole("button", { name: "Cancel deletion" })).toBeTruthy();
});

test("cancelling reads once and takes the banner away", async () => {
  open = request("10");
  await show();
  await cancelOnScreen();
  expect(await screen.findByText("Deletion cancelled.")).toBeTruthy();
  expect(reads).toBe(2);
  expect(banner()).toBeNull();
  await dialogGone();
});

test("coming back to the tab shows what changed elsewhere, with one read", async () => {
  await show();
  open = request("10");
  await comeBack();
  expect(reads).toBe(2);
  expect(banner()).not.toBeNull();
});

test("a failed read keeps the open dialog and what was typed in it", async () => {
  await show();
  await openAndType();
  failReads = true;
  await comeBack();
  expect(reads).toBe(2);
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("acme");
  expect(screen.queryByText("Retry")).toBeNull();
});

test("a failed first read offers to try again, to an owner only", async () => {
  failReads = true;
  await show();
  failReads = false;
  await press("Retry");
  expect(screen.getByText("Delete this organization")).toBeTruthy();
  cleanup();
  failReads = true;
  await show(false);
  expect(screen.queryByText("Retry")).toBeNull();
});

test("a failed read after a change that landed never shows the state from before it", async () => {
  await show();
  await openAndType();
  failReads = true;
  await press("Schedule deletion");
  expect(await screen.findByText("Retry")).toBeTruthy();
  expect(screen.queryByText("Delete this organization")).toBeNull();
  // NOTE: a second failure is still after the change.
  await comeBack();
  expect(screen.getByText("Retry")).toBeTruthy();
  failReads = false;
  await press("Retry");
  expect(screen.getByRole("button", { name: "Cancel deletion" })).toBeTruthy();
  // NOTE: read again since, so the next failure keeps what is shown.
  failReads = true;
  await comeBack();
  expect(screen.getByRole("button", { name: "Cancel deletion" })).toBeTruthy();
});

test("an answer that arrives after a later one is dropped", async () => {
  await show();
  let release = () => {};
  held = new Promise((resolve) => {
    release = resolve;
  });
  await readElsewhere();
  held = null;
  open = request("10");
  await readElsewhere();
  expect(banner()).not.toBeNull();
  await act(async () => release());
  expect(banner()).not.toBeNull();
});

test("opening the settings reads again what another page read before", async () => {
  await show(true, false);
  open = request("10");
  await press("go to settings");
  expect(reads).toBe(2);
  expect(screen.getByRole("button", { name: "Cancel deletion" })).toBeTruthy();
});

const NOT_SCHEDULED: Answer = {
  data: null,
  error: {
    status: 404,
    value: { code: "organization_deletion_not_scheduled" },
  },
};

test("a cancel of a request already settled closes the dialog and shows the present state", async () => {
  open = request("10");
  await show();
  onCancel = () => {
    open = null;
    return NOT_SCHEDULED;
  };
  await cancelOnScreen();
  expect(
    await screen.findByText("That deletion had already been cancelled."),
  ).toBeTruthy();
  await dialogGone();
  expect(banner()).toBeNull();
});

test("any other refusal of a cancel keeps the dialog", async () => {
  open = request("10");
  await show();
  onCancel = () => ({
    data: null,
    error: { status: 404, value: { code: "organization_not_found" } },
  });
  await cancelOnScreen();
  expect(
    await screen.findByText("Could not cancel the deletion."),
  ).toBeTruthy();
  expect(screen.getByText("Cancel the deletion?")).toBeTruthy();
  expect(reads).toBe(1);
});

test("a replayed schedule that was cancelled since says so", async () => {
  await show();
  await openAndType();
  onSchedule = () => ({ data: { deletion: request("10") }, error: null });
  await press("Schedule deletion");
  expect(
    await screen.findByText(
      "The deletion was scheduled, but it has been cancelled since.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText("Deletion scheduled.")).toBeNull();
});

test("a replayed cancel with a newer deletion open says so", async () => {
  open = request("10");
  await show();
  onCancel = () => {
    open = request("11");
    return { data: null, error: null };
  };
  await cancelOnScreen();
  expect(
    await screen.findByText(/another one has been scheduled/),
  ).toBeTruthy();
  expect(screen.queryByText("Deletion cancelled.")).toBeNull();
  expect(banner()).not.toBeNull();
});

// NOTE: fazer-ai/projects#1587. The message says only what the read after the change supports.
test("a replayed schedule with a newer deletion open says so", async () => {
  await show();
  await openAndType();
  onSchedule = () => {
    open = request("11");
    return { data: { deletion: request("10") }, error: null };
  };
  await press("Schedule deletion");
  expect(
    await screen.findByText(/another one has been scheduled/),
  ).toBeTruthy();
  expect(screen.queryByText(/The deletion was scheduled/)).toBeNull();
  expect(banner()).not.toBeNull();
});

test("a schedule and a refused cancel whose read fails claim nothing about now", async () => {
  await show();
  await openAndType();
  failReads = true;
  await press("Schedule deletion");
  expect(
    await screen.findByText(
      "The deletion was scheduled. Could not check whether it still is.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText("Deletion scheduled.")).toBeNull();
  failReads = false;
  await press("Retry");
  onCancel = () => {
    failReads = true;
    return NOT_SCHEDULED;
  };
  await cancelOnScreen();
  expect(
    await screen.findByText(
      "That deletion was no longer scheduled. Could not check whether there is another one.",
    ),
  ).toBeTruthy();
  expect(
    screen.queryByText("That deletion had already been cancelled."),
  ).toBeNull();
});

test("a later read that takes the place of the change's gives the message", async () => {
  await show();
  await openAndType();
  let release = () => {};
  onSchedule = () => {
    held = new Promise((resolve) => {
      release = resolve;
    });
    return { data: { deletion: request("10") }, error: null };
  };
  await press("Schedule deletion");
  open = request("11");
  held = null;
  await readElsewhere();
  await act(async () => release());
  expect(
    await screen.findByText(/another one has been scheduled/),
  ).toBeTruthy();
  expect(screen.queryByText(/The deletion was scheduled/)).toBeNull();
});

test("the banner is silent after a cancel whose read fails, until one works", async () => {
  open = request("10");
  await show();
  const answer = onCancel;
  onCancel = () => {
    failReads = true;
    return answer();
  };
  await cancelOnScreen();
  expect(await screen.findByText("Deletion cancelled.")).toBeTruthy();
  expect(screen.getByText("Retry")).toBeTruthy();
  expect(banner()).toBeNull();
  failReads = false;
  open = request("11");
  await press("Retry");
  expect(banner()).not.toBeNull();
  // NOTE: a failure that follows no change keeps what was shown.
  failReads = true;
  await comeBack();
  expect(banner()).not.toBeNull();
});

// NOTE: fazer-ai/projects#1597. The link of the e-mails about a scheduled deletion.
const CONFIRM = "Cancel the deletion?";
const address = () => screen.getByTestId("address").textContent;

test("the e-mail's link opens the confirmation once, and cancels only when confirmed", async () => {
  open = request("10");
  await show(true, true, `${SETTINGS}?cancel-deletion=10&x=1`);
  expect(await screen.findByText(CONFIRM)).toBeTruthy();
  expect(address()).toBe(`${SETTINGS}?x=1`);
  expect(open).not.toBeNull();
  await press("Go back");
  await dialogGone();
  await comeBack();
  expect(screen.queryByText(CONFIRM)).toBeNull();
  expect(open).not.toBeNull();
});

test("confirming from the e-mail's link cancels the request it names", async () => {
  open = request("10");
  await show(true, true, `${SETTINGS}?cancel-deletion=10`);
  await screen.findByText(CONFIRM);
  await press("Keep the organization");
  expect(await screen.findByText("Deletion cancelled.")).toBeTruthy();
  await dialogGone();
  expect(banner()).toBeNull();
});

test("the link of a request no longer scheduled opens nothing and says so", async () => {
  await show(true, true, `${SETTINGS}?cancel-deletion=10`);
  expect(
    await screen.findByText("That deletion had already been cancelled."),
  ).toBeTruthy();
  expect(screen.queryByText(CONFIRM)).toBeNull();
  expect(address()).toBe(SETTINGS);
  cleanup();
  open = request("11");
  await show(true, true, `${SETTINGS}?cancel-deletion=10`);
  expect(
    await screen.findByText(/another one has been scheduled/),
  ).toBeTruthy();
  expect(screen.queryByText(CONFIRM)).toBeNull();
});

test("the link opens and says nothing to whoever is not an owner", async () => {
  open = request("10");
  canManage = false;
  await show(false, true, `${SETTINGS}?cancel-deletion=10`);
  expect(address()).toBe(SETTINGS);
  expect(screen.queryByText(CONFIRM)).toBeNull();
  open = null;
  cleanup();
  await show(false, true, `${SETTINGS}?cancel-deletion=10`);
  expect(screen.queryByText(/already been cancelled/)).toBeNull();
});

test("the link waits for a read made since the page opened", async () => {
  open = request("10");
  await show(true, false, `${SETTINGS}?cancel-deletion=10`);
  // NOTE: cancelled elsewhere after the banner's read, and the page's own read fails first.
  open = null;
  failReads = true;
  await press("go to settings");
  expect(screen.queryByText(CONFIRM)).toBeNull();
  expect(address()).toContain("cancel-deletion=10");
  failReads = false;
  await comeBack();
  expect(
    await screen.findByText("That deletion had already been cancelled."),
  ).toBeTruthy();
  expect(screen.queryByText(CONFIRM)).toBeNull();
});

test("the schedule dialog offers the export, and following it closes the dialog", async () => {
  await show();
  await press("Delete organization");
  const link = await screen.findByRole("link", { name: "Export and import" });
  await act(async () => {
    fireEvent.click(link);
  });
  await dialogGone();
  expect(address()).toBe("/settings/export-import");
});

test("a member promoted meanwhile sees the section, and one who steps down does not", async () => {
  canManage = false;
  await show(false);
  expect(screen.queryByText("Delete this organization")).toBeNull();
  canManage = true;
  await readElsewhere();
  expect(screen.getByText("Delete this organization")).toBeTruthy();
  canManage = false;
  failReads = true;
  await press("step down");
  expect(screen.queryByText("Delete this organization")).toBeNull();
  expect(screen.queryByText("Retry")).toBeNull();
});
