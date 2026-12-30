/// <reference lib="dom" />

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import en from "@/client/locales/en.json";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { createTestI18n, i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: fazer-ai/projects#976. Settings → Export and import, the export: one section, one button and one
// history with each item's scope. An owner or admin chooses the organization or their own Pessoal, and
// the organization's choice says the Pessoal of each person stays out; a member has no choice.

let role = "owner";
const item = (over: Record<string, unknown>) => ({
  id: "1",
  scope: "organization",
  status: "READY",
  includeAttachments: true,
  size: 2048,
  error: null,
  createdAt: "2026-11-25T10:00:00.000Z",
  expiresAt: "2099-12-01T10:00:00.000Z",
  downloadUrl: "/api/v1/exports/1/download",
  requestedBy: { id: "1", handle: "dona", name: "Dona", kind: "HUMAN" },
  ...over,
});
let listed: Array<Record<string, unknown>> = [];
// NOTE: the history read waits on this, so a test can see the page before its first answer.
let hold: Promise<void> = Promise.resolve();
// NOTE: how many pages the history answers with, and the page each read asked for.
let pages = 1;
let asked: number[] = [];
// NOTE: fazer-ai/projects#979. What `GET /exports/personal-requests` answers an owner or admin.
let requestState: Record<string, unknown> = {
  canRequest: true,
  nextRequestAt: null,
  recipients: 4,
  last: null,
};
let requestFails = false;
let requestForbidden = false;
const forbidden = {
  data: null,
  error: { status: 403, value: { error: "not admin", code: "not_admin" } },
};
// NOTE: a read held until the test lets it go.
let requestGate: Promise<void> | null = null;
const mockRequestGet = mock(async () => {
  if (requestGate) await requestGate;
  return requestForbidden
    ? forbidden
    : requestFails
      ? { data: null, error: { status: 503, value: { error: "down" } } }
      : { data: requestState, error: null };
});
// NOTE: a send held until the test lets it go.
let sendGate: Promise<void> | null = null;
let sendForbidden = false;
// NOTE: a send that fails for a reason other than the role, so the block reads its status again.
let sendFails = false;
const mockRequestPost = mock(async () => {
  if (sendGate) await sendGate;
  if (sendFails)
    return { data: null, error: { status: 503, value: { error: "down" } } };
  return sendForbidden
    ? forbidden
    : {
        data: {
          ...requestState,
          canRequest: false,
          nextRequestAt: "2026-11-26T10:00:00.000Z",
          last: {
            id: "1",
            createdAt: "2026-11-25T10:00:00.000Z",
            reason: "manual",
            deletionDueAt: null,
            requestedBy: { id: "1", handle: "dona", name: "Dona" },
            asked: 4,
            exported: 0,
          },
        },
        error: null,
      };
});
const mockPost = mock(async (_body: { scope: string }) => ({
  data: { id: "9" },
  error: null,
}));

const mockRefresh = mock(async () => {});

await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        exports: Object.assign(
          () => ({ delete: async () => ({ data: {}, error: null }) }),
          {
            get: async (args?: { query?: { page?: number } }) => {
              asked.push(args?.query?.page ?? 1);
              await hold;
              return {
                data: {
                  data: listed,
                  storage: "bucket",
                  mail: true,
                  ...(pages > 1
                    ? {
                        total: pages * 100,
                        page: args?.query?.page ?? 1,
                        totalPages: pages,
                      }
                    : {}),
                },
                error: null,
              };
            },
            post: mockPost,
            "personal-requests": {
              get: mockRequestGet,
              post: mockRequestPost,
            },
          },
        ),
      },
    },
  },
});
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({
    organizationRole: role,
    user: { id: "1" },
    refresh: mockRefresh,
  }),
});
await stubModule("@/client/contexts/TasksLiveContext", {
  useLiveHold: () => () => 0,
  useLiveSignal: () => {},
  useTasksLive: () => ({ invalidate: async () => {} }),
});
await stubModule("@/client/pages/settings/ImportSection", {
  ImportSection: () => null,
});

const { ToastProvider } = await import("@/client/components/Toast");

const { SettingsExportPage } = await import(
  "@/client/pages/settings/SettingsExportPage"
);

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="search">{location.search}</output>;
}

function renderPage(at = "/settings/export-import") {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <TooltipProvider>
        <ToastProvider>
          <SettingsExportPage />
          <LocationProbe />
        </ToastProvider>
      </TooltipProvider>
    </MemoryRouter>,
    {
      wrapper: i18nWrapper(createTestI18n("en", { en: { translation: en } })),
    },
  );
}

// NOTE: the title is on screen before the history has answered.
async function opened() {
  expect(await screen.findByText("Export")).toBeTruthy();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  role = "owner";
  listed = [];
  hold = Promise.resolve();
  pages = 1;
  asked = [];
  mockPost.mockClear();
  mockRequestGet.mockClear();
  mockRequestPost.mockClear();
  requestFails = false;
  requestForbidden = false;
  requestGate = null;
  sendGate = null;
  sendForbidden = false;
  sendFails = false;
  mockRefresh.mockClear();
  requestState = {
    canRequest: true,
    nextRequestAt: null,
    recipients: 4,
    last: null,
  };
});

afterEach(() => cleanup());

test("an owner has one export section with the choice, the organization's warning, and one history with each scope", async () => {
  listed = [
    item({ id: "1", scope: "organization" }),
    item({ id: "2", scope: "personal" }),
  ];
  renderPage();
  await opened();
  expect(screen.getAllByRole("button", { name: "Request export" }).length).toBe(
    1,
  );
  expect(screen.getByRole("radiogroup")).toBeTruthy();
  const warning =
    "The organization zip leaves out everyone’s Pessoal. Each person can only export their own Pessoal.";
  expect(screen.getByText(warning)).toBeTruthy();
  expect(screen.getAllByText("Organization").length).toBeGreaterThan(1);
  expect(screen.getAllByText("Pessoal").length).toBe(1);
  expect(screen.getAllByRole("button", { name: "Download zip" }).length).toBe(
    2,
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Request export" }));
  });
  expect(mockPost.mock.calls[0]?.[0].scope).toBe("organization");
  await act(async () => {
    fireEvent.click(screen.getByRole("radio", { name: "My Pessoal" }));
  });
  expect(screen.queryByText(warning)).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Request export" }));
  });
  expect(mockPost.mock.calls[1]?.[0].scope).toBe("personal");
});

// NOTE: fazer-ai/projects#1343. No request yet is an empty state, which says what a request does.
test("an owner who never asked the members for their Pessoal sees it as an empty state", async () => {
  renderPage();
  const state = expectEmptyState(
    await screen.findByText("No request sent yet"),
  );
  expect(
    within(state).getByText(
      "When you send one, each recipient gets an in-app notification and an email asking them to export their own Pessoal.",
    ),
  ).toBeTruthy();
  // NOTE: the button is the state's own action, not a loose one under it, with an icon as every
  // action has (fazer-ai/projects#1354).
  expect(
    within(state)
      .getByRole("button", { name: "Ask members to export their Pessoal" })
      .querySelector("svg[aria-hidden=true]"),
  ).toBeTruthy();
});

test("a member sees no choice and exports their own Pessoal", async () => {
  role = "member";
  // NOTE: an organization's export still in the list (read while they were an admin) is not shown.
  listed = [
    item({ id: "1", scope: "organization" }),
    item({ id: "2", scope: "personal" }),
  ];
  renderPage();
  await opened();
  expect(screen.queryByRole("radiogroup")).toBeNull();
  expect(screen.queryByText("Organization")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Download zip" }).length).toBe(
    1,
  );
  expect(screen.queryByText(/leaves out everyone’s Pessoal/)).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Request export" }));
  });
  expect(mockPost.mock.calls[0]?.[0].scope).toBe("personal");
});

// NOTE: fazer-ai/projects#979. The link of a request to export one's Pessoal opens the page with
// "Meu Pessoal" chosen: a bug that drops the parameter leaves the organization chosen, and the click
// that follows asks for the organization's zip.
test("the link of a request opens the export with My Pessoal chosen, one click from asking", async () => {
  renderPage("/settings/export-import?scope=personal");
  await opened();
  const personal = screen.getByRole("radio", { name: "My Pessoal" });
  expect((personal as HTMLInputElement).checked).toBe(true);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Request export" }));
  });
  expect(mockPost.mock.calls[0]?.[0].scope).toBe("personal");
});

test("under the organization's choice, an owner asks the members, sees the count and waits for the next request", async () => {
  requestState = {
    canRequest: false,
    nextRequestAt: "2026-11-26T10:00:00.000Z",
    recipients: 30,
    last: {
      id: "1",
      createdAt: "2026-11-25T10:00:00.000Z",
      reason: "manual",
      deletionDueAt: null,
      requestedBy: { id: "1", handle: "dona", name: "Dona" },
      asked: 30,
      exported: 12,
    },
  };
  renderPage();
  expect(
    await screen.findByText("12 of 30 have already exported"),
  ).toBeTruthy();
  const button = screen.getByRole("button", {
    name: "Ask members to export their Pessoal",
  });
  expect(button.hasAttribute("disabled")).toBe(true);
  expect(
    screen.getByText(/You can send another request starting/),
  ).toBeTruthy();
  // NOTE: on My Pessoal the block goes away: it is about everyone else's.
  await act(async () => {
    fireEvent.click(screen.getByRole("radio", { name: "My Pessoal" }));
  });
  expect(screen.queryByText("12 of 30 have already exported")).toBeNull();
});

test("the owner's request goes out after the confirmation and the block shows it at once", async () => {
  renderPage();
  const button = await screen.findByRole("button", {
    name: "Ask members to export their Pessoal",
  });
  await act(async () => {
    fireEvent.click(button);
  });
  await act(async () => {
    fireEvent.click(
      await screen.findByRole("button", { name: "Send request" }),
    );
  });
  expect(mockRequestPost).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("0 of 4 have already exported")).toBeTruthy();
});

test("a member never reads the request's state nor sees its button", async () => {
  role = "member";
  renderPage();
  await opened();
  expect(
    screen.queryByRole("button", {
      name: "Ask members to export their Pessoal",
    }),
  ).toBeNull();
  expect(mockRequestGet).not.toHaveBeenCalled();
});

// NOTE: Codex r1 on #982. Choosing by hand drops the link's parameter: with it left in the address, the
// link opened again from the bell changes nothing, and the next click asks for the organization's zip.
test("choosing Organization after following the link drops the link's parameter", async () => {
  renderPage("/settings/export-import?scope=personal");
  await opened();
  expect(screen.getByTestId("search").textContent).toBe("?scope=personal");
  await act(async () => {
    fireEvent.click(screen.getByRole("radio", { name: "Organization" }));
  });
  expect(screen.getByTestId("search").textContent).toBe("");
});

// NOTE: Codex r1 on #982. A failed read says so and offers a retry, instead of hiding the block.
test("a request state that fails to load says so, and the retry brings the block", async () => {
  requestFails = true;
  renderPage();
  expect(
    await screen.findByText("The request status could not be loaded."),
  ).toBeTruthy();
  requestFails = false;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  });
  expect(
    await screen.findByRole("button", {
      name: "Ask members to export their Pessoal",
    }),
  ).toBeTruthy();
  expect(
    screen.queryByText("The request status could not be loaded."),
  ).toBeNull();
});

// NOTE: Codex r21 on #982. An admin demoted while the page is open: the next read is a 403, which is no
// failure to retry. The counts leave the screen and the role is read again.
test("a request state answered 403 after a demotion clears the counts and reads the role again, with no retry", async () => {
  requestState = {
    canRequest: true,
    nextRequestAt: null,
    recipients: 30,
    last: {
      id: "1",
      createdAt: "2026-11-24T10:00:00.000Z",
      reason: "manual",
      deletionDueAt: null,
      requestedBy: { id: "1", handle: "dona", name: "Dona" },
      asked: 30,
      exported: 12,
    },
  };
  renderPage();
  expect(
    await screen.findByText("12 of 30 have already exported"),
  ).toBeTruthy();
  // NOTE: the history's first answer reads the status again; the refusal starts after it, or that read
  // would be the 403 and hide the block before the send (seen on CI under load).
  expectEmptyState(await screen.findByText("No exports to show"));
  // NOTE: the send fails for another reason and the status read that follows is the 403 (Codex r27).
  requestForbidden = true;
  sendFails = true;
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", {
        name: "Ask members to export their Pessoal",
      }),
    );
  });
  await act(async () => {
    fireEvent.click(
      await screen.findByRole("button", { name: "Send request" }),
    );
  });
  await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
  expect(screen.queryByText("12 of 30 have already exported")).toBeNull();
  // NOTE: the confirmation of the send, with its count and its button, goes with the block (Codex r22).
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Send request" })).toBeNull(),
  );
  expect(
    screen.queryByText("The request status could not be loaded."),
  ).toBeNull();
});

// NOTE: Codex r23 on #982. The role read again by `/auth/me` (no status read in flight) unmounts the
// block, and the send confirmation it opened goes with it.
test("the role turned member while the send confirmation is open closes it, with no request read", async () => {
  const view = renderPage();
  const ask = await screen.findByRole("button", {
    name: "Ask members to export their Pessoal",
  });
  // NOTE: the history's first answer reads the status again; the reads counted start after it.
  await screen.findByText(
    listed.length > 0 ? "Cancel export" : "No exports to show",
  );
  await act(async () => {
    fireEvent.click(ask);
  });
  expect(
    await screen.findByRole("button", { name: "Send request" }),
  ).toBeTruthy();
  const reads = mockRequestGet.mock.calls.length;
  role = "member";
  await act(async () => {
    view.rerender(
      <MemoryRouter initialEntries={["/settings/export-import"]}>
        <TooltipProvider>
          <ToastProvider>
            <SettingsExportPage />
            <LocationProbe />
          </ToastProvider>
        </TooltipProvider>
      </MemoryRouter>,
    );
  });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Send request" })).toBeNull(),
  );
  expect(mockRequestGet.mock.calls.length).toBe(reads);
  expect(mockRequestPost).not.toHaveBeenCalled();
});

// NOTE: Codex r24 on #982. A status read still in flight when the block leaves lands on nothing: its 403
// must not close the confirmation the page opened since, here the cancel of a running export.
test("a status read answered 403 after the block left leaves a newer confirmation open", async () => {
  listed = [
    item({
      id: "2",
      scope: "personal",
      status: "RUNNING",
      downloadUrl: null,
      expiresAt: null,
    }),
  ];
  const view = renderPage();
  const ask = await screen.findByRole("button", {
    name: "Ask members to export their Pessoal",
  });
  // NOTE: the history's first answer reads the status again; the reads counted start after it.
  await screen.findByText(
    listed.length > 0 ? "Cancel export" : "No exports to show",
  );
  let letGo: () => void = () => {};
  requestGate = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  // NOTE: the send fails for another reason, so the block starts a status read, held here, whose answer
  // is the 403 (Codex r27 on #982).
  requestForbidden = true;
  sendFails = true;
  const reads = mockRequestGet.mock.calls.length;
  await act(async () => {
    fireEvent.click(ask);
  });
  const sendButton = await screen.findByRole("button", {
    name: "Send request",
  });
  await act(async () => {
    fireEvent.click(sendButton);
  });
  await waitFor(() => expect(mockRequestGet.mock.calls.length).toBe(reads + 1));
  role = "member";
  await act(async () => {
    view.rerender(
      <MemoryRouter initialEntries={["/settings/export-import"]}>
        <TooltipProvider>
          <ToastProvider>
            <SettingsExportPage />
            <LocationProbe />
          </ToastProvider>
        </TooltipProvider>
      </MemoryRouter>,
    );
  });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Send request" })).toBeNull(),
  );
  const cancelExport = screen.getByRole("button", { name: "Cancel export" });
  await act(async () => {
    fireEvent.click(cancelExport);
  });
  expect(await screen.findByText("Cancel the export?")).toBeTruthy();
  // NOTE: the held read settles, and its continuation runs, before the check.
  const settled = mockRequestGet.mock.results.at(-1)?.value;
  await act(async () => {
    letGo();
    await settled;
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  });
  expect(screen.queryByText("Cancel the export?")).toBeTruthy();
});

// NOTE: Codex r25 on #982. A send still pending when the block leaves must not start a status read when
// its 403 comes back: that read's 403 would close the confirmation the page opened since.
test("a send answered 403 after the block left starts no read and leaves a newer confirmation open", async () => {
  listed = [
    item({
      id: "2",
      scope: "personal",
      status: "RUNNING",
      downloadUrl: null,
      expiresAt: null,
    }),
  ];
  const view = renderPage();
  const ask = await screen.findByRole("button", {
    name: "Ask members to export their Pessoal",
  });
  // NOTE: the history's first answer reads the status again; the reads counted start after it.
  await screen.findByText(
    listed.length > 0 ? "Cancel export" : "No exports to show",
  );
  let letGo: () => void = () => {};
  sendGate = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  sendForbidden = true;
  await act(async () => {
    fireEvent.click(ask);
  });
  const sendButton = await screen.findByRole("button", {
    name: "Send request",
  });
  await act(async () => {
    fireEvent.click(sendButton);
  });
  await waitFor(() => expect(mockRequestPost).toHaveBeenCalledTimes(1));
  const reads = mockRequestGet.mock.calls.length;
  role = "member";
  await act(async () => {
    view.rerender(
      <MemoryRouter initialEntries={["/settings/export-import"]}>
        <TooltipProvider>
          <ToastProvider>
            <SettingsExportPage />
            <LocationProbe />
          </ToastProvider>
        </TooltipProvider>
      </MemoryRouter>,
    );
  });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Send request" })).toBeNull(),
  );
  const cancelExport = screen.getByRole("button", { name: "Cancel export" });
  await act(async () => {
    fireEvent.click(cancelExport);
  });
  expect(await screen.findByText("Cancel the export?")).toBeTruthy();
  const sent = mockRequestPost.mock.results.at(-1)?.value;
  await act(async () => {
    letGo();
    await sent;
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  });
  expect(mockRequestGet.mock.calls.length).toBe(reads);
  expect(screen.queryByText("Cancel the export?")).toBeTruthy();
});

// NOTE: Codex r26 on #982. The send's own 403 is the role lost: the counts and the confirmation go and
// the role is read again, with no status read that could fail and leave them on screen.
test("a send answered 403 clears the counts and its confirmation by itself, even with the status read down", async () => {
  requestState = {
    canRequest: true,
    nextRequestAt: null,
    recipients: 30,
    last: {
      id: "1",
      createdAt: "2026-11-24T10:00:00.000Z",
      reason: "manual",
      deletionDueAt: null,
      requestedBy: { id: "1", handle: "dona", name: "Dona" },
      asked: 30,
      exported: 12,
    },
  };
  renderPage();
  expect(
    await screen.findByText("12 of 30 have already exported"),
  ).toBeTruthy();
  // NOTE: the history's first answer reads the status again; the count of reads starts after it.
  expect(await screen.findByText("No exports to show")).toBeTruthy();
  const ask = screen.getByRole("button", {
    name: "Ask members to export their Pessoal",
  });
  sendForbidden = true;
  requestFails = true;
  const reads = mockRequestGet.mock.calls.length;
  await act(async () => {
    fireEvent.click(ask);
  });
  const sendButton = await screen.findByRole("button", {
    name: "Send request",
  });
  await act(async () => {
    fireEvent.click(sendButton);
  });
  await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
  expect(mockRequestGet.mock.calls.length).toBe(reads);
  expect(screen.queryByText("12 of 30 have already exported")).toBeNull();
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Send request" })).toBeNull(),
  );
});

// NOTE: Codex r28 on #971. Until the history was read once, a running export of this person is unknown:
// asking then would answer that one as if a new export had started. And an empty history still says
// how long a zip lasts, so someone following the e-mail of an expired export learns why it is gone.
test("the request waits for the first read of the history, and an empty one still says how long a zip lasts", async () => {
  let release = () => {};
  hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  renderPage();
  const request = await screen.findByRole("button", { name: "Request export" });
  expect(request).toBeDisabled();
  await act(async () => {
    release();
  });
  expect(await screen.findByText("No exports to show")).toBeTruthy();
  expect(request).not.toBeDisabled();
  expect(
    screen.getByText(
      "A zip can be downloaded for 7 days. After that, the export leaves this list.",
    ),
  ).toBeTruthy();
});

// NOTE: Codex r29 on #971. The new export is the newest, at the top of the first page: asking for one
// while on another page opens the first, so its status and its Cancel are on screen.
test("a request made on a later page opens the first page", async () => {
  pages = 3;
  listed = [item({ id: "1", scope: "personal" })];
  renderPage();
  await screen.findByRole("button", { name: "Page 2" });
  // NOTE: option C on #971: the bar opens with the count of the history, in the list's own noun.
  expect(screen.getByRole("navigation").firstElementChild?.textContent).toBe(
    "300 exports",
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
  });
  expect(asked.at(-1)).toBe(2);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Request export" }));
  });
  expect(mockPost).toHaveBeenCalledTimes(1);
  expect(asked.at(-1)).toBe(1);
});

// NOTE: Codex r31 on #982. A slow first read of the request's state shows the block loading, in its own
// room, and the block replaces it when the answer lands.
test("the request block shows it is loading until its first read lands", async () => {
  let letGo: () => void = () => {};
  requestGate = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  renderPage();
  expect(await screen.findByTestId("members-request-loading")).toBeTruthy();
  expect(
    screen.queryByRole("button", {
      name: "Ask members to export their Pessoal",
    }),
  ).toBeNull();
  await act(async () => {
    letGo();
  });
  expect(
    await screen.findByRole("button", {
      name: "Ask members to export their Pessoal",
    }),
  ).toBeTruthy();
  expect(screen.queryByTestId("members-request-loading")).toBeNull();
});

// NOTE: the count of a request includes whoever sends it (team-lead's criterion on #982), so "nobody to
// ask" is no wait and still no request, never a count of zero.
test("with nobody but the viewer to ask, the block says so and the button stays off", async () => {
  requestState = {
    canRequest: false,
    nextRequestAt: null,
    recipients: 1,
    last: null,
  };
  renderPage();
  expect(
    await screen.findByText(
      "There’s no one else in the organization to receive the request.",
    ),
  ).toBeTruthy();
  expect(
    screen
      .getByRole("button", { name: "Ask members to export their Pessoal" })
      .hasAttribute("disabled"),
  ).toBe(true);
});
