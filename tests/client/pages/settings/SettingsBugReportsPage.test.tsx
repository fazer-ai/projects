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
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";
import { withUnreadableFiles } from "@/tests/utils/unreadable-files";

// NOTE: the reporter's list reloads when a report is sent from the panel. A first GET that answers
// after the reload must not overwrite the list the reload brought, or the report just sent vanishes.

type Answer =
  | { data: { reports: unknown[]; hasMore: boolean }; error: null }
  | { data: null; error: { status: number } };
const pending: ((answer: Answer) => void)[] = [];
// NOTE: the cursor each list read asked with, in order (null for the first page).
const listQueries: (string | null)[] = [];
let detailAnswer: (id: string) => Promise<unknown> = () =>
  new Promise(() => {});
const reads: string[] = [];
const readBodies: unknown[] = [];
let readAnswer: () => Promise<unknown> = async () => ({
  data: { read: true },
});
let replyAnswer: () => Promise<unknown> = async () => ({
  data: null,
  error: { status: 503 },
});
let sentCount = 0;
const replyBodies: unknown[] = [];
// NOTE: the signed-in person the page's session names (Codex r3 on #1015).
let authUserId = "1";

// NOTE: bun keeps a mocked module for the rest of the process, so the mocks wrap the real modules
// and answer for this file only while its test runs; other files see the real hooks.
let active = false;
const realAuth = await import("@/client/contexts/AuthContext");
const realBugReport = await import("@/client/contexts/BugReportContext");
// NOTE: `active` does not change while a component is mounted, so each component always calls the
// same hooks; the aliases only keep the lint from reading the switch as a conditional hook.
const realAuthHook = realAuth.useAuth;
const realBugReportHook = realBugReport.useOptionalBugReport;
await stubModule("@/client/contexts/AuthContext", {
  ...realAuth,
  useAuth: () =>
    active
      ? {
          bugReportsEnabled: true,
          user: { id: authUserId },
          organization: { id: "1", slug: "org" },
        }
      : realAuthHook(),
});
await stubModule("@/client/contexts/BugReportContext", {
  ...realBugReport,
  useOptionalBugReport: () =>
    active
      ? { enabled: true, sentCount, openReport: () => {} }
      : realBugReportHook(),
});
await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        "bug-reports": Object.assign(
          ({ id }: { id: string }) => ({
            delete: async () => ({}),
            // NOTE: the detail's own read stays pending unless a test answers it.
            get: () => detailAnswer(id),
            read: {
              post: async (body: unknown) => {
                reads.push(id);
                readBodies.push(body);
                return readAnswer();
              },
            },
            messages: {
              post: (body: unknown) => {
                replyBodies.push(body);
                return replyAnswer();
              },
            },
          }),
          {
            get: (options?: { query?: { before?: string } }) => {
              listQueries.push(options?.query?.before ?? null);
              return new Promise<Answer>((resolve) => {
                pending.push(resolve);
              });
            },
          },
        ),
      },
    },
  },
});

const { ToastProvider } = await import("@/client/components");
const { SettingsBugReportsPage } = await import(
  "@/client/pages/settings/SettingsBugReportsPage"
);

afterEach(() => {
  cleanup();
  active = false;
  pending.length = 0;
  listQueries.length = 0;
  sentCount = 0;
  authUserId = "1";
  detailAnswer = () => new Promise(() => {});
  reads.length = 0;
  readBodies.length = 0;
  replyBodies.length = 0;
  readAnswer = async () => ({ data: { read: true } });
  replyAnswer = async () => ({ data: null, error: { status: 503 } });
});

function report(id: string, description: string, newReply = false) {
  return {
    id,
    description,
    context: {},
    attachments: [],
    server: {
      reporter: { id: "1", email: "ana@example.com", name: null },
      source: "web",
      mcpClient: null,
      status: "new",
      createdAt: "2026-11-06T12:00:00.000Z",
    },
    activity: {
      messages: 0,
      lastActivityAt: "2026-11-06T12:00:00.000Z",
      newReply,
      resolvedVersion: null,
    },
  };
}

test("a first load that answers after the reload does not drop the report just sent", async () => {
  active = true;
  const tree = () => (
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>
  );
  const view = render(tree(), { wrapper: i18nWrapper() });
  expect(pending).toHaveLength(1);
  sentCount = 1;
  view.rerender(tree());
  expect(pending).toHaveLength(2);

  await act(async () => {
    pending[1]?.({
      data: {
        reports: [report("2", "Just sent"), report("1", "Older")],
        hasMore: false,
      },
      error: null,
    });
  });
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("1", "Older")], hasMore: false },
      error: null,
    });
  });
  expect(screen.getByText("Just sent")).toBeTruthy();
  expect(screen.getByText("Older")).toBeTruthy();
});

test("deleting the last loaded report while older ones exist loads the first page again", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("21", "Only one loaded")], hasMore: true },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Only one loaded"));
  fireEvent.click(await screen.findByText("Delete report"));
  await waitFor(() =>
    expect(screen.getAllByText("Delete report").length).toBeGreaterThan(1),
  );
  const dialog = screen.getAllByRole("dialog").at(-1) as HTMLElement;
  await act(async () => {
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (b) => b.textContent === "Delete report",
      ) as HTMLButtonElement,
    );
  });
  await waitFor(() => expect(pending).toHaveLength(2));
  await act(async () => {
    pending[1]?.({
      data: { reports: [report("20", "Older one")], hasMore: false },
      error: null,
    });
  });
  expect(screen.getByText("Older one")).toBeTruthy();
});

test("an older page that answers while a delete is being confirmed stays on the list", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("21", "Newest")], hasMore: true },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Show older reports"));
  expect(pending).toHaveLength(2);
  fireEvent.click(screen.getByText("Newest"));
  fireEvent.click(await screen.findByText("Delete report"));
  await waitFor(() =>
    expect(screen.getAllByText("Delete report").length).toBeGreaterThan(1),
  );
  const dialog = screen.getAllByRole("dialog").at(-1) as HTMLElement;
  await act(async () => {
    pending[1]?.({
      data: { reports: [report("20", "Older one")], hasMore: false },
      error: null,
    });
  });
  await act(async () => {
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (b) => b.textContent === "Delete report",
      ) as HTMLButtonElement,
    );
  });
  await waitFor(() => expect(screen.queryByText("Newest")).toBeNull());
  expect(screen.getByText("Older one")).toBeTruthy();
  expect(pending).toHaveLength(2);
});

test("a reload already on its way when a delete finishes does not bring the report back", async () => {
  active = true;
  const tree = () => (
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>
  );
  const view = render(tree(), { wrapper: i18nWrapper() });
  await act(async () => {
    pending[0]?.({
      data: {
        reports: [report("2", "Second"), report("1", "First")],
        hasMore: false,
      },
      error: null,
    });
  });
  sentCount = 1;
  view.rerender(tree());
  expect(pending).toHaveLength(2);
  fireEvent.click(screen.getByText("First"));
  fireEvent.click(await screen.findByText("Delete report"));
  await waitFor(() =>
    expect(screen.getAllByText("Delete report").length).toBeGreaterThan(1),
  );
  const dialog = screen.getAllByRole("dialog").at(-1) as HTMLElement;
  await act(async () => {
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (b) => b.textContent === "Delete report",
      ) as HTMLButtonElement,
    );
  });
  await waitFor(() => expect(screen.queryByText("First")).toBeNull());
  await act(async () => {
    pending[1]?.({
      data: {
        reports: [
          report("3", "Just sent"),
          report("2", "Second"),
          report("1", "First"),
        ],
        hasMore: false,
      },
      error: null,
    });
  });
  expect(screen.getByText("Just sent")).toBeTruthy();
  expect(screen.queryByText("First")).toBeNull();
});

// NOTE: #686. "Show older reports" reads only the
// page below the last report on screen and adds it at the end; the reread (a report sent from the
// panel) refreshes the first page without dropping the pages already opened, and neither one throws
// away or repeats what the other brought.
function renderList(entry = "/settings/bug-reports") {
  active = true;
  const tree = () => (
    <ToastProvider>
      <MemoryRouter initialEntries={[entry]}>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>
  );
  const view = render(tree(), { wrapper: i18nWrapper() });
  const reread = () => {
    sentCount += 1;
    view.rerender(tree());
  };
  const answer = (
    index: number,
    ids: string[],
    hasMore: boolean,
    reporterId = "1",
  ) =>
    act(async () => {
      pending[index]?.({
        data: {
          reports: ids.map((id) => {
            const row = report(id, `Report ${id}`);
            row.server.reporter.id = reporterId;
            return row;
          }),
          hasMore,
        },
        error: null,
      });
    });
  const shown = () =>
    screen
      .queryAllByText(/^Report \d+$/)
      .map((el) => el.textContent?.replace("Report ", ""));
  return { reread, answer, shown };
}

test("Show older asks below the last report on screen and adds its page at the end", async () => {
  const { answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  expect(listQueries).toEqual([null, "29"]);
  await answer(1, ["28", "27"], false);
  expect(shown()).toEqual(["30", "29", "28", "27"]);
  expect(screen.queryByText("Show older reports")).toBeNull();
});

test("a reread after Show older keeps the older pages below the new report", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  await answer(1, ["28", "27"], false);
  reread();
  expect(listQueries).toEqual([null, "29", null]);
  await answer(2, ["31", "30"], true);
  expect(shown()).toEqual(["31", "30", "29", "28", "27"]);
  // NOTE: the end of the list is still the one Show older reached.
  expect(screen.queryByText("Show older reports")).toBeNull();
});

test("a Show older still on its way when a reread starts lands at the end, once", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  reread();
  await answer(2, ["31", "30"], true);
  await answer(1, ["28", "27"], true);
  expect(shown()).toEqual(["31", "30", "29", "28", "27"]);
  fireEvent.click(screen.getByText("Show older reports"));
  expect(listQueries.at(-1)).toBe("27");
});

test("a reread that answers after a Show older landed keeps that page", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  reread();
  await answer(1, ["28", "27"], false);
  await answer(2, ["31", "30"], true);
  expect(shown()).toEqual(["31", "30", "29", "28", "27"]);
  expect(screen.queryByText("Show older reports")).toBeNull();
});

test("a reread whose first page does not reach the reports on screen starts over from it", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  await answer(1, ["28", "27"], true);
  reread();
  // NOTE: reports sent elsewhere filled a whole page above: keeping 30 to 27 under it would hide the
  // ones between.
  await answer(2, ["45", "44"], true);
  expect(shown()).toEqual(["45", "44"]);
  fireEvent.click(screen.getByText("Show older reports"));
  expect(listQueries.at(-1)).toBe("44");
});

test("a Show older still on its way when a reread replaced the list is left out", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  reread();
  await answer(2, ["45", "44"], true);
  // NOTE: the page below 29 continues nothing on screen now; under 44 it would hide 43 to 30.
  await answer(1, ["28", "27"], true);
  expect(shown()).toEqual(["45", "44"]);
});

test("a reread whose first page is the whole list drops the reports no longer in it", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  await answer(1, ["28"], false);
  reread();
  // NOTE: 28 was deleted elsewhere; a first page with nothing more below is the whole list.
  await answer(2, ["31", "30", "29"], false);
  expect(shown()).toEqual(["31", "30", "29"]);
});

test("a reread that fails leaves the list as it was and offers to read it again", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  await answer(1, ["28"], false);
  reread();
  await act(async () => {
    pending[2]?.({ data: null, error: { status: 503 } });
  });
  expect(shown()).toEqual(["30", "29", "28"]);
  // NOTE: the report just sent may be missing, and Show older only reads below.
  const alert = screen.getByRole("alert");
  fireEvent.click(within(alert).getByText("Retry"));
  expect(listQueries).toEqual([null, "29", null, null]);
  await answer(3, ["31", "30"], true);
  expect(shown()).toEqual(["31", "30", "29", "28"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a reread that fails with 429 says to wait, and its retry is busy while it runs", async () => {
  const { reread, answer } = renderList();
  await answer(0, ["30", "29"], true);
  reread();
  await act(async () => {
    pending[1]?.({ data: null, error: { status: 429 } });
  });
  const alert = screen.getByRole("alert");
  expect(within(alert).getByText(/Too many requests/)).toBeTruthy();
  const retry = within(alert).getByRole("button") as HTMLButtonElement;
  fireEvent.click(retry);
  expect(retry.disabled).toBe(true);
  fireEvent.click(retry);
  expect(listQueries).toEqual([null, null, null]);
});

test("a failed reread whose last report on screen is deleted shows the error, not an empty list", async () => {
  const { reread, answer } = renderList();
  await answer(0, ["30"], false);
  reread();
  await act(async () => {
    pending[1]?.({ data: null, error: { status: 503 } });
  });
  fireEvent.click(screen.getByText("Report 30"));
  fireEvent.click(await screen.findByText("Delete report"));
  await waitFor(() =>
    expect(screen.getAllByText("Delete report").length).toBeGreaterThan(1),
  );
  const dialog = screen.getAllByRole("dialog").at(-1) as HTMLElement;
  await act(async () => {
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (b) => b.textContent === "Delete report",
      ) as HTMLButtonElement,
    );
  });
  await waitFor(() => expect(screen.queryByText("Report 30")).toBeNull());
  // NOTE: the report sent by the failed reread exists; "nothing reported" would be false.
  expect(screen.queryByText("You have not reported anything")).toBeNull();
  expect(screen.getByRole("alert")).toBeTruthy();
});

test("an older page of another person is not added and the first page is read again", async () => {
  const { answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  await answer(1, ["28", "27"], true, "2");
  expect(shown()).toEqual(["30", "29"]);
  expect(listQueries).toEqual([null, "29", null]);
  await answer(2, ["31", "28"], true, "2");
  expect(shown()).toEqual(["31", "28"]);
});

test("a Show older left behind by a reread that already brought the new account keeps that list", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  reread();
  await answer(2, ["45", "44"], true, "2");
  await answer(1, ["28"], true, "2");
  expect(shown()).toEqual(["45", "44"]);
  expect(listQueries).toEqual([null, "29", null]);
});

test("a Show older that fails after a reread found the end reports nothing", async () => {
  const { reread, answer } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  reread();
  await answer(2, ["31", "30", "29"], false);
  await act(async () => {
    pending[1]?.({ data: null, error: { status: 503 } });
  });
  expect(screen.queryByText("Could not load older reports.")).toBeNull();
});

async function deleteFromList(text: string) {
  fireEvent.click(screen.getByText(text));
  fireEvent.click(await screen.findByText("Delete report"));
  await waitFor(() =>
    expect(screen.getAllByText("Delete report").length).toBeGreaterThan(1),
  );
  const dialog = screen.getAllByRole("dialog").at(-1) as HTMLElement;
  await act(async () => {
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (b) => b.textContent === "Delete report",
      ) as HTMLButtonElement,
    );
  });
  await waitFor(() => expect(screen.queryByText(text)).toBeNull());
}

test("a reread whose page ends on a report deleted here meanwhile still drops what it says is gone", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  await answer(1, ["28", "27"], true);
  reread();
  await deleteFromList("Report 28");
  // NOTE: 29 was deleted elsewhere; the page ends on 28, which the delete here took out.
  await answer(2, ["31", "30", "28"], true);
  expect(shown()).toEqual(["31", "30", "27"]);
});

test("a Show older left behind by a reread neither blocks the new cursor nor reports its failure", async () => {
  const { reread, answer } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  reread();
  await answer(2, ["45", "44"], true);
  const older = screen
    .getByText("Show older reports")
    .closest("button") as HTMLButtonElement;
  expect(older.disabled).toBe(false);
  fireEvent.click(older);
  expect(listQueries.at(-1)).toBe("44");
  await act(async () => {
    pending[1]?.({ data: null, error: { status: 503 } });
  });
  expect(screen.queryByText("Could not load older reports.")).toBeNull();
  expect(older.disabled).toBe(true);
});

test("a reread that brings another person's reports drops the ones on screen", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  await answer(1, ["28", "27"], true);
  reread();
  // NOTE: signed in as someone else in another tab; ids are global, so 31 and 30 overlap the range.
  await answer(2, ["31", "30"], true, "2");
  expect(shown()).toEqual(["31", "30"]);
});

test("a Show older still on its way when a reread found nothing below is left out", async () => {
  const { reread, answer, shown } = renderList();
  await answer(0, ["30", "29"], true);
  fireEvent.click(screen.getByText("Show older reports"));
  reread();
  // NOTE: everything below 29 was deleted elsewhere; the reread is the whole list.
  await answer(2, ["31", "30", "29"], false);
  await answer(1, ["28"], false);
  expect(shown()).toEqual(["31", "30", "29"]);
});

function Where() {
  return <p data-testid="where">{useLocation().search}</p>;
}

// NOTE: #524. The email link (?report=<id>) survives a failure that may pass, and the late answer of a
// link never replaces a report the person opened from the list meanwhile.
test("a linked report that fails for a passing reason keeps the link, offers a retry, and opens on it", async () => {
  active = true;
  let answers = 0;
  detailAnswer = async (id) => {
    answers += 1;
    if (answers === 1) return { data: null, error: { status: 503, value: {} } };
    return { data: { report: report(id, "From the email"), messages: [] } };
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/bug-reports?report=9"]}>
        <SettingsBugReportsPage />
        <Where />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("Could not open report #9.")).toBeTruthy();
  expect(screen.getByTestId("where").textContent).toBe("?report=9");
  fireEvent.click(screen.getByText("Retry"));
  expect(await screen.findByText("Report #9")).toBeTruthy();
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(""));
});

test("a linked report that answers after another was opened from the list does not replace it", async () => {
  active = true;
  let answerLink: (value: unknown) => void = () => {};
  detailAnswer = (id) =>
    id === "9"
      ? new Promise((resolve) => {
          answerLink = resolve;
        })
      : new Promise(() => {});
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/bug-reports?report=9"]}>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("4", "Picked by hand")], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Picked by hand"));
  expect(await screen.findByText("Report #4")).toBeTruthy();
  await act(async () => {
    answerLink({ data: { report: report("9", "Linked"), messages: [] } });
  });
  expect(screen.getByText("Report #4")).toBeTruthy();
  expect(screen.queryByText("Report #9")).toBeNull();
});

// NOTE: #1374. A notice clicked while a report is open leads to the same page, whose modal is open.
test("a notice clicked over an open report brings what it announced, and another report's starts over", async () => {
  active = true;
  const said = (id: string, body: string) => ({
    id,
    role: "admin",
    author: { id: "2", email: "op@example.com", name: "Op" },
    body,
    attachments: [],
    createdAt: `2026-11-06T13:0${id.at(-1)}:00.000Z`,
  });
  const threads: Record<string, unknown[]> = {
    "31": [said("101", "First answer")],
    "32": [said("202", "About the other one")],
  };
  detailAnswer = async (id) => ({
    data: { report: report(id, `Text ${id}`), messages: threads[id] },
  });
  let go: (to: string) => void = () => {};
  function Notice() {
    const navigate = useNavigate();
    go = (id) => navigate(`/settings/bug-reports?report=${id}`);
    return null;
  }
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/bug-reports?report=31"]}>
        <SettingsBugReportsPage />
        <Notice />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("First answer")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Answer the team"), {
    target: { value: "half written" },
  });

  threads["31"] = [said("101", "First answer"), said("103", "News")];
  await act(async () => go("31"));
  expect(await screen.findByText("News")).toBeTruthy();
  expect(
    (screen.getByLabelText("Answer the team") as HTMLTextAreaElement).value,
  ).toBe("half written");

  // NOTE: #1378. With a reply unsent, another report's notice leaves this one, and the reply, in place.
  await act(async () => go("32"));
  await act(async () => {});
  expect(screen.getByText("Report #31")).toBeTruthy();
  expect(screen.queryByText("About the other one")).toBeNull();
  const box = screen.getByLabelText("Answer the team") as HTMLTextAreaElement;
  expect(box.value).toBe("half written");

  fireEvent.change(box, { target: { value: "" } });
  await act(async () => go("32"));
  expect(await screen.findByText("About the other one")).toBeTruthy();
  expect(screen.queryByText("First answer")).toBeNull();
});

const teamSaid = (id: string, body: string) => ({
  id,
  role: "admin",
  author: { id: "2", email: "op@example.com", name: "Op" },
  body,
  attachments: [],
  createdAt: `2026-11-06T13:0${id.at(-1)}:00.000Z`,
});

function openWithNotices(first: string) {
  active = true;
  let go: (id: string) => void = () => {};
  function Notice() {
    const navigate = useNavigate();
    go = (id) => navigate(`/settings/bug-reports?report=${id}`);
    return null;
  }
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={[`/settings/bug-reports?report=${first}`]}>
        <SettingsBugReportsPage />
        <Notice />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  return (id: string) => go(id);
}

// NOTE: #1378. What a notice's link read is shown at once, so a reread that fails hides nothing, and a
// link that fails says so over the open report.
test("a notice about the open report shows its news even when the reread fails, and a failed link is said over it", async () => {
  const thread = [teamSaid("101", "First answer")];
  const fine = async (id: string) => ({
    data: { report: report(id, `Text ${id}`), messages: [...thread] },
  });
  detailAnswer = fine;
  const go = openWithNotices("31");
  expect(await screen.findByText("First answer")).toBeTruthy();

  detailAnswer = async () => ({ data: null, error: { status: 503 } });
  await act(async () => go("31"));
  expect(await screen.findByText("Could not open report #31.")).toBeTruthy();
  expect(screen.queryByText("Retry")).toBeNull();
  expect(screen.getByText("First answer")).toBeTruthy();

  thread.push(teamSaid("103", "News"));
  let answered = 0;
  detailAnswer = async (id) =>
    ++answered > 1 ? { data: null, error: { status: 503 } } : fine(id);
  await act(async () => go("31"));
  expect(await screen.findByText("News")).toBeTruthy();
  expect(answered).toBe(2);
});

// NOTE: #1378. A failed link stays in the address, and the notice that follows leads to that same one.
test("a notice for the report whose link had failed is read again", async () => {
  detailAnswer = async () => ({ data: null, error: { status: 503 } });
  const go = openWithNotices("31");
  expect(await screen.findByText("Could not open report #31.")).toBeTruthy();
  detailAnswer = async (id) => ({
    data: { report: report(id, "Text"), messages: [teamSaid("101", "News")] },
  });
  await act(async () => go("31"));
  expect(await screen.findByText("News")).toBeTruthy();
});

// NOTE: #1378. The title follows the modal's payload at once, so the body has to change in the same
// paint. The observer reads the page after each commit, which `act` would hide.
test("the report a notice opens never shows its title over the previous conversation", async () => {
  detailAnswer = async (id) => ({
    data: {
      report: report(id, `Text ${id}`),
      messages: [teamSaid("101", `Answer ${id}`)],
    },
  });
  const go = openWithNotices("31");
  expect(await screen.findByText("Answer 31")).toBeTruthy();
  const seen: string[] = [];
  const observer = new MutationObserver(() => {
    const text = document.body.textContent ?? "";
    if (!text.includes("Report #32")) return;
    seen.push(/Text 31|Answer 31/.test(text) ? "mixed" : "whole");
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
  });
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const before = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    go("32");
    const deadline = Date.now() + 3000;
    while (!screen.queryByText("Answer 32") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = before;
    observer.disconnect();
  }
  expect(screen.getByText("Answer 32")).toBeTruthy();
  expect(seen).toContain("whole");
  expect(seen).not.toContain("mixed");
});

test("opening a report acknowledges the reply the detail loaded, even when the row did not show it yet", async () => {
  active = true;
  detailAnswer = async (id) => ({
    data: { report: report(id, "Old row", true), messages: [] },
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("5", "Old row")], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Old row"));
  await waitFor(() => expect(reads).toEqual(["5"]));
});

test("a slow read that answers after a reply keeps the reply's count on the row", async () => {
  active = true;
  let answerRead: (value: unknown) => void = () => {};
  readAnswer = () =>
    new Promise((resolve) => {
      answerRead = resolve;
    });
  replyAnswer = async () => ({
    data: {
      message: {
        id: "m9",
        role: "reporter",
        author: { name: "Ana" },
        body: "More detail",
        createdAt: "2026-11-06T14:00:00.000Z",
      },
    },
    error: null,
  });
  detailAnswer = async (id) => ({
    data: { report: report(id, "Slow ack", true), messages: [] },
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("6", "Slow ack", true)], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Slow ack"));
  await waitFor(() => expect(reads).toEqual(["6"]));
  fireEvent.change(await screen.findByLabelText("Answer the team"), {
    target: { value: "More detail" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Send reply"));
  });
  await act(async () => {
    answerRead({ data: { read: true } });
  });
  // NOTE: the row behind the modal counts the reply (one message) and no longer says "New reply".
  const row = screen
    .getAllByText("Slow ack")
    .map((el) => el.closest("li button"))
    .find(Boolean) as HTMLElement;
  expect(row.textContent).toContain("Replies:1");
  expect(row.textContent).not.toContain("New reply");
});

test("a reply that answers after the read keeps the row read", async () => {
  active = true;
  let answerReply: (value: unknown) => void = () => {};
  replyAnswer = () =>
    new Promise((resolve) => {
      answerReply = resolve;
    });
  detailAnswer = async (id) => ({
    data: { report: report(id, "Read first", true), messages: [] },
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("8", "Read first", true)], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Read first"));
  await waitFor(() => expect(reads).toEqual(["8"]));
  fireEvent.change(await screen.findByLabelText("Answer the team"), {
    target: { value: "Still broken" },
  });
  fireEvent.click(screen.getByText("Send reply"));
  await act(async () => {
    answerReply({
      data: {
        message: {
          id: "m8",
          role: "reporter",
          author: { name: "Ana" },
          body: "Still broken",
          createdAt: "2026-11-06T15:00:00.000Z",
        },
      },
      error: null,
    });
  });
  const row = screen
    .getAllByText("Read first")
    .map((el) => el.closest("li button"))
    .find(Boolean) as HTMLElement;
  expect(row.textContent).toContain("Replies:1");
  expect(row.textContent).not.toContain("New reply");
});

test("a conversation still loading is not announced as empty, and an empty one is once it arrives", async () => {
  active = true;
  let answerDetail: (value: unknown) => void = () => {};
  detailAnswer = () =>
    new Promise((resolve) => {
      answerDetail = resolve;
    });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("6", "Slow thread")], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Slow thread"));
  expect(await screen.findByText("Loading the conversation...")).toBeTruthy();
  expect(screen.queryByText(/No replies yet/)).toBeNull();
  await act(async () => {
    answerDetail({
      data: { report: report("6", "Slow thread"), messages: [] },
    });
  });
  // NOTE: fazer-ai/projects#1343. An empty state, saying where the team's answer will show up.
  const state = expectEmptyState(await screen.findByText("No replies yet"));
  expect(state.textContent).toContain(
    "When the team answers, it shows up here and you are told.",
  );
  expect(screen.queryByText("Loading the conversation...")).toBeNull();
});

test("a conversation that answers after the report was closed acknowledges nothing", async () => {
  // NOTE: an exit animation keeps the closed dialog mounted, as in a browser; without one Radix
  // unmounts it at once and the late answer has nowhere to land.
  const exit = document.createElement("style");
  exit.textContent =
    '[role="dialog"][data-state="closed"] { animation-name: exit; animation-duration: 1s; }';
  document.head.appendChild(exit);
  active = true;
  let answerDetail: (value: unknown) => void = () => {};
  detailAnswer = () =>
    new Promise((resolve) => {
      answerDetail = resolve;
    });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("8", "Closed early", true)], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Closed early"));
  expect(await screen.findByText("Loading the conversation...")).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await act(async () => {
    answerDetail({
      data: { report: report("8", "Closed early", true), messages: [] },
    });
  });
  // NOTE: the answer, its render and the effect that would acknowledge it all settle in these turns.
  for (let turn = 0; turn < 5; turn += 1) await act(async () => {});
  exit.remove();
  expect(reads).toEqual([]);
});

test("a retried read that started before a reply was stored keeps the reply on screen", async () => {
  active = true;
  const first = {
    id: "m1",
    role: "admin",
    author: null,
    body: "Can you try again?",
    createdAt: "2026-11-06T13:00:00.000Z",
  };
  readAnswer = async () => ({ data: null, error: { status: 503 } });
  let detailCalls = 0;
  let answerRetry: (value: unknown) => void = () => {};
  detailAnswer = (id) => {
    detailCalls += 1;
    const answer = {
      data: { report: report(id, "Retried", true), messages: [first] },
    };
    if (detailCalls === 1) return Promise.resolve(answer);
    return new Promise((resolve) => {
      answerRetry = () => resolve(answer);
    });
  };
  replyAnswer = async () => ({
    data: {
      message: {
        id: "m2",
        role: "reporter",
        author: null,
        body: "Tried, still broken",
        createdAt: "2026-11-06T15:00:00.000Z",
      },
    },
    error: null,
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("9", "Retried", true)], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Retried"));
  expect(await screen.findByText("Can you try again?")).toBeTruthy();
  // NOTE: the failed acknowledgement reads the report again a few seconds later; that read is held.
  await waitFor(() => expect(detailCalls).toBe(2), { timeout: 6000 });
  fireEvent.change(screen.getByLabelText("Answer the team"), {
    target: { value: "Tried, still broken" },
  });
  fireEvent.click(screen.getByText("Send reply"));
  expect(await screen.findByText("Tried, still broken")).toBeTruthy();
  await act(async () => {
    answerRetry(null);
  });
  expect(screen.getByText("Tried, still broken")).toBeTruthy();
  expect(screen.getByText("Can you try again?")).toBeTruthy();
}, 10000);

test("a reply whose answer lands after a read that already brought it shows once", async () => {
  active = true;
  const first = {
    id: "m1",
    role: "admin",
    author: null,
    body: "Can you try again?",
    createdAt: "2026-11-06T13:00:00.000Z",
  };
  const mine = {
    id: "m2",
    role: "reporter",
    author: null,
    body: "Tried once more",
    createdAt: "2026-11-06T15:00:00.000Z",
  };
  readAnswer = async () => ({ data: null, error: { status: 503 } });
  let detailCalls = 0;
  let answerRetry: () => void = () => {};
  detailAnswer = (id) => {
    detailCalls += 1;
    if (detailCalls === 1) {
      return Promise.resolve({
        data: { report: report(id, "Twice", true), messages: [first] },
      });
    }
    return new Promise((resolve) => {
      answerRetry = () =>
        resolve({
          data: {
            report: {
              ...report(id, "Twice", true),
              activity: {
                messages: 2,
                lastActivityAt: mine.createdAt,
                newReply: true,
                resolvedVersion: null,
              },
            },
            messages: [first, mine],
          },
        });
    });
  };
  let answerReply: () => void = () => {};
  replyAnswer = () =>
    new Promise((resolve) => {
      answerReply = () => resolve({ data: { message: mine }, error: null });
    });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("10", "Twice", true)], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Twice"));
  expect(await screen.findByText("Can you try again?")).toBeTruthy();
  await waitFor(() => expect(detailCalls).toBe(2), { timeout: 6000 });
  // NOTE: the box holds other text, so only the conversation can match the reply's body.
  fireEvent.change(screen.getByLabelText("Answer the team"), {
    target: { value: "Typed in the box" },
  });
  fireEvent.click(screen.getByText("Send reply"));
  await act(async () => {
    answerRetry();
  });
  expect(await screen.findByText("Tried once more")).toBeTruthy();
  await act(async () => {
    answerReply();
  });
  expect(screen.getAllByText("Tried once more")).toHaveLength(1);
  // NOTE: and the row counts it once: the read already did.
  const row = screen
    .getAllByText("Twice")
    .map((el) => el.closest("li button"))
    .find(Boolean) as HTMLElement;
  expect(row.textContent).toContain("Replies:2");
}, 10000);

test("a report from an instance still on the previous version, without activity, shows instead of crashing", async () => {
  active = true;
  const { activity: _dropped, ...old } = report("12", "From the old version");
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [old], hasMore: false },
      error: null,
    } as never);
  });
  expect(screen.getByText("From the old version")).toBeTruthy();
});

test("a report already read in another tab drops the row's marker when opened here", async () => {
  active = true;
  detailAnswer = async (id) => ({
    data: { report: report(id, "Read in another tab"), messages: [] },
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: {
        reports: [report("14", "Read in another tab", true)],
        hasMore: false,
      },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Read in another tab"));
  const row = () =>
    screen
      .getAllByText("Read in another tab")
      .map((el) => el.closest("li button"))
      .find(Boolean) as HTMLElement;
  await waitFor(() => expect(row().textContent).not.toContain("New reply"));
  expect(reads).toEqual([]);
});

test("an image pasted into the reply box goes with the reply, and the thread shows the images it holds", async () => {
  active = true;
  detailAnswer = async (id) => ({
    data: {
      report: report(id, "With images"),
      messages: [
        {
          id: "m1",
          role: "admin",
          author: null,
          body: "",
          attachments: [
            {
              id: "77",
              filename: "from-team.png",
              contentType: "image/png",
              size: 70,
              sha256: "x",
            },
          ],
          createdAt: "2026-11-06T13:00:00.000Z",
        },
      ],
    },
  });
  replyAnswer = async () => ({
    data: {
      message: {
        id: "m2",
        role: "reporter",
        author: null,
        body: "",
        attachments: [],
        createdAt: "2026-11-06T15:00:00.000Z",
      },
    },
    error: null,
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("15", "With images")], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("With images"));
  // NOTE: the team's image opens from the thread, through the report's own image route.
  const shown = (await screen.findByAltText("from-team.png")).closest("a");
  expect(shown?.getAttribute("href")).toBe(
    "/api/v1/bug-reports/15/attachments/77",
  );
  const box = screen.getByLabelText("Answer the team");
  const file = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
    type: "image/png",
  });
  fireEvent.paste(box, { clipboardData: { files: [file], types: ["Files"] } });
  expect(await screen.findByAltText("shot.png")).toBeTruthy();
  // NOTE: an image alone is a reply.
  const send = screen.getByText("Send reply").closest("button") as HTMLElement;
  await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
  await act(async () => {
    fireEvent.click(send);
  });
  await waitFor(() => expect(replyBodies).toHaveLength(1));
  expect(replyBodies[0]).toEqual({
    body: "",
    attachments: [
      {
        filename: "shot.png",
        contentType: "image/png",
        data: expect.stringContaining("base64,"),
      },
    ],
  });
  // NOTE: and the box lets it go once it was stored.
  await waitFor(() => expect(screen.queryByAltText("shot.png")).toBeNull());
});

test("a file that is not an image is refused in the reply box, with the reason", async () => {
  active = true;
  detailAnswer = async (id) => ({
    data: { report: report(id, "Wrong file"), messages: [] },
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("16", "Wrong file")], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Wrong file"));
  const input = (await screen.findByLabelText(
    "Attach image",
  )) as HTMLInputElement;
  fireEvent.change(input, {
    target: { files: [new File(["x"], "notes.txt", { type: "text/plain" })] },
  });
  expect(
    await screen.findByText("notes.txt is not a PNG, JPEG, WebP or GIF image."),
  ).toBeTruthy();
});

test("the reply box names every image the browser could not read, and keeps the one it could (#1048)", async () => {
  active = true;
  detailAnswer = async (id) => ({
    data: { report: report(id, "Lost images"), messages: [] },
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("17", "Lost images")], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Lost images"));
  const input = (await screen.findByLabelText(
    "Attach image",
  )) as HTMLInputElement;
  const attach = (...names: string[]) =>
    fireEvent.change(input, {
      target: {
        files: names.map(
          (name) => new File(["x"], name, { type: "image/png" }),
        ),
      },
    });
  await withUnreadableFiles(["gone.png", "moved.png"], async () => {
    attach("gone.png", "kept.png", "moved.png");
    expect(await screen.findByAltText("kept.png")).toBeTruthy();
    expect(
      await screen.findByText(
        "Could not read gone.png, moved.png. Try attaching again.",
      ),
    ).toBeTruthy();
  });
  // NOTE: attached again, now readable: the error goes with the new selection.
  attach("gone.png");
  expect(await screen.findByAltText("gone.png")).toBeTruthy();
  expect(screen.queryByText(/Could not read/)).toBeNull();
});

test("a conversation read that never completes (offline) offers a retry instead of loading for good", async () => {
  active = true;
  let calls = 0;
  detailAnswer = async (id) => {
    calls += 1;
    if (calls === 1) throw new TypeError("Failed to fetch");
    return { data: { report: report(id, "Offline"), messages: [] } };
  };
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("17", "Offline")], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Offline"));
  expect(
    await screen.findByText("Could not load the conversation."),
  ).toBeTruthy();
  fireEvent.click(screen.getAllByText("Retry")[0] as HTMLElement);
  expect(await screen.findByText(/No replies yet/)).toBeTruthy();
});

// NOTE: #534. The row behind the modal follows the report the detail loaded: a status that moved
// since the list was read shows in the row too, not only in the modal.
test("a report whose status moved since the list was read updates its row once opened", async () => {
  active = true;
  const moved = report("15", "Moved meanwhile");
  detailAnswer = async () => ({
    data: {
      report: {
        ...moved,
        server: { ...moved.server, status: "accepted" },
        activity: {
          ...moved.activity,
          lastActivityAt: "2026-11-06T13:00:00.000Z",
        },
      },
      messages: [],
    },
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [moved], hasMore: false },
      error: null,
    });
  });
  const row = () =>
    screen
      .getAllByText("Moved meanwhile")
      .map((el) => el.closest("li button"))
      .find(Boolean) as HTMLElement;
  expect(row().textContent).toContain("status.new");
  fireEvent.click(row());
  await waitFor(() => expect(row().textContent).toContain("status.accepted"));
});

// NOTE: #534. A detail read older than what the screen already shows (a reply this tab sent) does not
// move the row back, and a report read somewhere else drops the row's marker even then.
test("the row keeps a newer activity than the detail read, and drops its marker when the read says seen", async () => {
  active = true;
  replyAnswer = async () => ({
    data: {
      message: {
        id: "m9",
        role: "reporter",
        author: { name: "Ana" },
        body: "Still broken",
        createdAt: "2026-11-06T15:00:00.000Z",
      },
    },
    error: null,
  });
  let detailCalls = 0;
  detailAnswer = async (id) => {
    detailCalls += 1;
    return { data: { report: report(id, "Kept newer"), messages: [] } };
  };
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  const marked = report("10", "Marked elsewhere", true);
  marked.activity.lastActivityAt = "2026-11-06T14:00:00.000Z";
  Object.assign(marked.activity, { lastUpdateAt: "2026-11-06T14:00:00.000Z" });
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("9", "Kept newer"), marked], hasMore: false },
      error: null,
    });
  });
  const row = (text: string) =>
    screen
      .getAllByText(text)
      .map((el) => el.closest("li button"))
      .find(Boolean) as HTMLElement;
  fireEvent.click(row("Kept newer"));
  fireEvent.change(await screen.findByLabelText("Answer the team"), {
    target: { value: "Still broken" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Send reply"));
  });
  await waitFor(() =>
    expect(row("Kept newer").textContent).toContain("Replies:1"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  // NOTE: reopened, the read answers with the report as it was before the reply.
  await act(async () => {
    fireEvent.click(row("Kept newer"));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(detailCalls).toBe(2);
  expect(row("Kept newer").textContent).toContain("Replies:1");
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  // NOTE: read on another device; the answer is older than the row's activity, and still read.
  detailAnswer = async (id) => ({
    data: {
      report: {
        ...report(id, "Marked elsewhere"),
        activity: {
          ...report(id, "Marked elsewhere").activity,
          lastUpdateAt: "2026-11-06T14:00:00.000Z",
        },
      },
      messages: [],
    },
  });
  expect(row("Marked elsewhere").textContent).toContain("New reply");
  await act(async () => {
    fireEvent.click(row("Marked elsewhere"));
  });
  await waitFor(() =>
    expect(row("Marked elsewhere").textContent).not.toContain("New reply"),
  );
});

// NOTE: #534. Opened from the email link, the first list read and the modal's detail read overlap; a
// list row newer than the detail's answer stays as the list read it.
test("a detail answer older than the list row the list read meanwhile leaves the row alone", async () => {
  active = true;
  const old = report("16", "Overlapping reads");
  const moved = {
    ...old,
    server: { ...old.server, status: "accepted" },
    activity: { ...old.activity, lastActivityAt: "2026-11-06T13:00:00.000Z" },
  };
  let calls = 0;
  let answerModal: (value: unknown) => void = () => {};
  detailAnswer = () => {
    calls += 1;
    if (calls === 1)
      return Promise.resolve({ data: { report: old, messages: [] } });
    return new Promise((resolve) => {
      answerModal = resolve;
    });
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/bug-reports?report=16"]}>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("Report #16")).toBeTruthy();
  await waitFor(() => expect(calls).toBe(2));
  await act(async () => {
    pending[0]?.({ data: { reports: [moved], hasMore: false }, error: null });
  });
  await act(async () => {
    answerModal({ data: { report: old, messages: [] } });
  });
  const row = screen
    .getAllByText("Overlapping reads")
    .map((el) => el.closest("li button"))
    .find(Boolean) as HTMLElement;
  expect(row.textContent).toContain("status.accepted");
});

// NOTE: #534. The list may read a later reply of the reporter's own while the modal acknowledges an
// admin update both copies carry; the row keeps the list's data and still drops its marker.
for (const [later, ackFails] of [
  [false, false],
  [true, false],
  [false, true],
] as const) {
  test(`an acknowledgement ${later ? "leaves the marker of a later update on a newer row" : ackFails ? "that fails leaves the newer row's marker" : "covering the row's update clears its marker even when the row is newer"}`, async () => {
    active = true;
    if (ackFails)
      readAnswer = async () => ({ data: null, error: { status: 503 } });
    const base = report("17", "Acked under a newer row", true);
    const unread = {
      ...base,
      activity: {
        ...base.activity,
        updated: true,
        lastUpdateAt: "2026-11-06T12:30:00.000Z",
        lastActivityAt: "2026-11-06T12:30:00.000Z",
      },
    };
    const listed = {
      ...unread,
      activity: {
        ...unread.activity,
        messages: 1,
        lastActivityAt: "2026-11-06T13:00:00.000Z",
        lastUpdateAt: later
          ? "2026-11-06T13:00:00.000Z"
          : unread.activity.lastUpdateAt,
      },
    };
    let calls = 0;
    let answerModal: (value: unknown) => void = () => {};
    detailAnswer = () => {
      calls += 1;
      if (calls === 1)
        return Promise.resolve({ data: { report: unread, messages: [] } });
      return new Promise((resolve) => {
        answerModal = resolve;
      });
    };
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/settings/bug-reports?report=17"]}>
          <SettingsBugReportsPage />
        </MemoryRouter>
      </ToastProvider>,
      { wrapper: i18nWrapper() },
    );
    expect(await screen.findByText("Report #17")).toBeTruthy();
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => {
      pending[0]?.({
        data: { reports: [listed], hasMore: false },
        error: null,
      });
    });
    await act(async () => {
      answerModal({ data: { report: unread, messages: [] } });
    });
    await waitFor(() => expect(reads).toEqual(["17"]));
    const row = () =>
      screen
        .getAllByText("Acked under a newer row")
        .map((el) => el.closest("li button"))
        .find(Boolean) as HTMLElement;
    if (later || ackFails) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(row().textContent).toMatch(/Updated|New reply/);
    } else {
      await waitFor(() => expect(row().textContent).not.toContain("Updated"));
      expect(row().textContent).not.toContain("New reply");
    }
    expect(row().textContent).toContain("Replies:1");
  });
}

// NOTE: #534. With the application's clock ahead, the creation time makes every revision's last
// activity the same; the update time still tells the list's newer row from an older detail answer.
for (const by of ["update", "reply"] as const) {
  test(`a detail answer older than the row by its ${by} leaves the row alone when last activities tie`, async () => {
    active = true;
    const future = "2099-01-01T00:00:00.000Z";
    const base = report("18", "Tied activity");
    const old = {
      ...base,
      activity: {
        ...base.activity,
        lastActivityAt: future,
        lastUpdateAt: "2026-11-06T12:30:00.000Z",
      },
    };
    const moved =
      by === "update"
        ? {
            ...old,
            server: { ...old.server, status: "accepted" },
            activity: {
              ...old.activity,
              updated: true,
              lastUpdateAt: "2026-11-06T13:00:00.000Z",
            },
          }
        : { ...old, activity: { ...old.activity, messages: 1 } };
    let calls = 0;
    let answerModal: (value: unknown) => void = () => {};
    detailAnswer = () => {
      calls += 1;
      if (calls === 1)
        return Promise.resolve({ data: { report: old, messages: [] } });
      return new Promise((resolve) => {
        answerModal = resolve;
      });
    };
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/settings/bug-reports?report=18"]}>
          <SettingsBugReportsPage />
        </MemoryRouter>
      </ToastProvider>,
      { wrapper: i18nWrapper() },
    );
    expect(await screen.findByText("Report #18")).toBeTruthy();
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => {
      pending[0]?.({ data: { reports: [moved], hasMore: false }, error: null });
    });
    await act(async () => {
      answerModal({ data: { report: old, messages: [] } });
    });
    const row = screen
      .getAllByText("Tied activity")
      .map((el) => el.closest("li button"))
      .find(Boolean) as HTMLElement;
    if (by === "update") {
      expect(row.textContent).toContain("status.accepted");
      expect(row.textContent).toContain("Updated");
    } else {
      expect(row.textContent).toContain("Replies:1");
    }
  });
}

// NOTE: #534. Reopened from a row newer than the detail's answer, the row keeps its own status: the
// answer is compared with the row, never merged with the activity the modal already showed.
test("a detail answer older than the row it was opened from leaves the row's status alone", async () => {
  active = true;
  const base = report("19", "Reopened accepted");
  const accepted = {
    ...base,
    server: { ...base.server, status: "accepted" },
    activity: {
      ...base.activity,
      lastActivityAt: "2026-11-06T13:00:00.000Z",
      lastUpdateAt: "2026-11-06T13:00:00.000Z",
    },
  };
  const older = {
    ...base,
    activity: {
      ...base.activity,
      lastActivityAt: "2026-11-06T12:30:00.000Z",
      lastUpdateAt: "2026-11-06T12:30:00.000Z",
    },
  };
  detailAnswer = async () => ({ data: { report: older, messages: [] } });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [accepted], hasMore: false },
      error: null,
    });
  });
  const row = () =>
    screen
      .getAllByText("Reopened accepted")
      .map((el) => el.closest("li button"))
      .find(Boolean) as HTMLElement;
  await act(async () => {
    fireEvent.click(row());
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(row().textContent).toContain("status.accepted");
});

// NOTE: #534. A read mark only moves forward: the list read the same revision after another tab
// acknowledged it, and the detail's older unread copy does not bring the marker back.
test("an unread detail answer of the same revision does not bring back a marker the row lost", async () => {
  active = true;
  readAnswer = async () => ({ data: null, error: { status: 503 } });
  const base = report("20", "Read in another tab", true);
  const unread = {
    ...base,
    activity: {
      ...base.activity,
      updated: true,
      lastUpdateAt: "2026-11-06T12:30:00.000Z",
      lastActivityAt: "2026-11-06T12:30:00.000Z",
    },
  };
  const read = {
    ...unread,
    activity: { ...unread.activity, updated: false, newReply: false },
  };
  let calls = 0;
  let answerModal: (value: unknown) => void = () => {};
  detailAnswer = () => {
    calls += 1;
    if (calls === 1)
      return Promise.resolve({ data: { report: unread, messages: [] } });
    return new Promise((resolve) => {
      answerModal = resolve;
    });
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/bug-reports?report=20"]}>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("Report #20")).toBeTruthy();
  await waitFor(() => expect(calls).toBe(2));
  await act(async () => {
    pending[0]?.({ data: { reports: [read], hasMore: false }, error: null });
  });
  await act(async () => {
    answerModal({ data: { report: unread, messages: [] } });
  });
  await waitFor(() => expect(reads).toEqual(["20"]));
  const row = screen
    .getAllByText("Read in another tab")
    .map((el) => el.closest("li button"))
    .find(Boolean) as HTMLElement;
  expect(row.textContent).not.toContain("New reply");
  expect(row.textContent).not.toContain("Updated");
});

// NOTE: #534. A newer revision brings its own marker even onto a row that was read.
test("a newer unread detail answer marks a read row as updated", async () => {
  active = true;
  readAnswer = async () => ({ data: null, error: { status: 503 } });
  const seen = report("21", "Moved after reading");
  const moved = {
    ...seen,
    server: { ...seen.server, status: "accepted" },
    activity: {
      ...seen.activity,
      updated: true,
      lastActivityAt: "2026-11-06T13:00:00.000Z",
      lastUpdateAt: "2026-11-06T13:00:00.000Z",
    },
  };
  detailAnswer = async () => ({ data: { report: moved, messages: [] } });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({ data: { reports: [seen], hasMore: false }, error: null });
  });
  const row = () =>
    screen
      .getAllByText("Moved after reading")
      .map((el) => el.closest("li button"))
      .find(Boolean) as HTMLElement;
  await act(async () => {
    fireEvent.click(row());
  });
  await waitFor(() => expect(row().textContent).toContain("status.accepted"));
  expect(row().textContent).toContain("Updated");
});

// NOTE: #534. A row with no update time (an instance still on the previous version) cannot show that
// a read covered its reply, so a newer row keeps its marker.
test("a newer row with no update time keeps its marker when an older read answer arrives", async () => {
  active = true;
  const old = report("22", "Legacy row");
  const newer = report("22", "Legacy row", true);
  newer.activity.messages = 1;
  newer.activity.lastActivityAt = "2026-11-06T13:00:00.000Z";
  let calls = 0;
  let answerModal: (value: unknown) => void = () => {};
  detailAnswer = () => {
    calls += 1;
    if (calls === 1)
      return Promise.resolve({ data: { report: old, messages: [] } });
    return new Promise((resolve) => {
      answerModal = resolve;
    });
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/bug-reports?report=22"]}>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("Report #22")).toBeTruthy();
  await waitFor(() => expect(calls).toBe(2));
  await act(async () => {
    pending[0]?.({ data: { reports: [newer], hasMore: false }, error: null });
  });
  await act(async () => {
    answerModal({ data: { report: old, messages: [] } });
  });
  const row = screen
    .getAllByText("Legacy row")
    .map((el) => el.closest("li button"))
    .find(Boolean) as HTMLElement;
  expect(row.textContent).toContain("New reply");
});

// NOTE: Codex r3 on #1015. Another tab signed in as someone else and the session's reread landed on the
// mounted page: the first person's history leaves the screen at once and the new one's first page is
// read.
test("another person signing in under the mounted page drops the first one's reports and reads a fresh first page", async () => {
  active = true;
  const tree = () => (
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>
  );
  const view = render(tree(), { wrapper: i18nWrapper() });
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () => {
    pending[0]?.({
      data: { reports: [report("1", "Ana's private report")], hasMore: false },
      error: null,
    });
  });
  expect(await screen.findByText(/Ana's private report/)).toBeTruthy();
  authUserId = "2";
  view.rerender(tree());
  expect(screen.queryByText(/Ana's private report/)).toBeNull();
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(listQueries).toEqual([null, null]);
});

// NOTE: fazer-ai/projects#1408. A report already seen can have a notice the reporter marked unread again.
test("opening a report already seen still reads its notices, up to what was loaded, and says nothing when that fails", async () => {
  active = true;
  readAnswer = async () => ({ data: null, error: { status: 503 } });
  const seen = report("7", "Already seen");
  const updated = "2026-11-07T12:00:00.000Z";
  detailAnswer = async () => ({
    data: {
      report: {
        ...seen,
        activity: { ...seen.activity, lastUpdateAt: updated },
      },
      messages: [],
    },
  });
  render(
    <ToastProvider>
      <MemoryRouter>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await act(async () => {
    pending[0]?.({
      data: { reports: [seen], hasMore: false },
      error: null,
    });
  });
  fireEvent.click(screen.getByText("Already seen"));
  await waitFor(() => expect(reads).toEqual(["7"]));
  expect(readBodies).toEqual([{ upTo: updated }]);
  expect(screen.queryByRole("alert")).toBeNull();
});

// NOTE: #1103, a duplicate names the report it follows and where that one stands, nothing more.
test("a duplicate shows the number of the report it follows and that report's status", async () => {
  active = true;
  detailAnswer = async (id) => {
    const own = report(id, "My mic vanished");
    return {
      data: {
        report: {
          ...own,
          server: { ...own.server, status: "duplicate" },
          activity: {
            ...own.activity,
            duplicateOf: { id: "12", status: "awaiting_release" },
          },
        },
        messages: [],
      },
    };
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/settings/bug-reports?report=9"]}>
        <SettingsBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  const follows = await screen.findByText(/Follows report #12/);
  expect(follows.closest("[data-follows]")?.textContent).toContain(
    "bugReports.status.awaiting_release",
  );
});
