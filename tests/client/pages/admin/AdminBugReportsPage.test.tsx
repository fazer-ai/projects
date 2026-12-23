/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";

// NOTE: the inbox side of destinations (#508): the link a notification carries opens its report,
// an issue is created only after the tracker said whether the repository is public, and creating it
// keeps the triage edits the admin had not saved yet.

let active = false;
const realAuth = await import("@/client/contexts/AuthContext");
const realAuthHook = realAuth.useAuth;
await stubModule("@/client/contexts/AuthContext", {
  ...realAuth,
  useAuth: () => (active ? { bugReportsEnabled: true } : realAuthHook()),
});

const REPORT = {
  id: "42",
  description: "Export hangs",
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
    newReply: false,
    resolvedVersion: null,
  },
  admin: {
    internalNote: null,
    issueUrl: null,
    resolvedVersion: null,
    resolvedAt: null,
    notifiedAt: null,
    markedVersion: null,
    releaseNote: null,
    issueAttemptAt: null as string | null,
    updatedAt: "2026-11-06T12:00:00.000Z",
  },
};
let visibility: (answer: unknown) => void = () => {};
const issuePosts: unknown[] = [];
let reportReads = 0;
const readPosts: string[] = [];
let readAnswer: () => Promise<unknown> = async () => ({
  data: { read: true },
});
let replyAnswer: () => Promise<unknown> = async () => ({
  data: null,
  error: { status: 503 },
});
const patches: unknown[] = [];
let patchAnswer: (body: unknown) => unknown = () => ({
  data: null,
  error: { status: 503, value: {} },
});
let issueFails = false;
let issueConflict = false;
// NOTE: when set, each issue post waits here until the test answers it.
let issueHeld: ((url: string) => void)[] | null = null;
let trackerReads = 0;
let destinationFailures = 0;
let secondTracker = false;
// NOTE: answers for the next reads of one report, in order; empty means the report itself.
const reportAnswers: (() => Promise<unknown>)[] = [];
let listed: unknown[] = [];
// NOTE: when set, the counts the list answers instead of all zeros.
let listedCounts: Record<string, number> | null = null;
// NOTE: Codex r1 on #1015. The instance's new replies (the summary) and the list's, per organization.
let summaryNewReplies = 0;
let listNewReplies: (organizationId: string | undefined) => number = () => 0;
let listFailsFor: string | null = null;
// NOTE: a fixed answer for every read of one report id, ahead of reportAnswers.
const answersById = new Map<string, () => Promise<unknown>>();

// NOTE: the template's operator routes were under /api/v1/admin, these are under /api/admin
// (fazer-ai/projects#654): the same stub answers both.
const apiStub = {
  api: {
    api: {
      v1: {
        admin: {
          "bug-reports": Object.assign(
            ({ id }: { id: string }) => ({
              get: async () => {
                reportReads += 1;
                const own = answersById.get(id);
                if (own) return own();
                const next = reportAnswers.shift();
                if (next) return next();
                return {
                  data: { report: REPORT, deliveries: [], messages: [] },
                  error: null,
                };
              },
              read: {
                post: async () => {
                  readPosts.push(id);
                  return readAnswer();
                },
              },
              patch: async (body: unknown) => {
                patches.push(body);
                return patchAnswer(body);
              },
              messages: {
                post: () => replyAnswer(),
              },
              deliveries: {
                get: async () => ({ data: { deliveries: [], messages: [] } }),
              },
              issue: {
                post: async (body: unknown) => {
                  issuePosts.push(body);
                  if (issueHeld) {
                    const held = issueHeld;
                    return new Promise((resolve) => {
                      held.push((issueUrl) =>
                        resolve({ data: { issueUrl }, error: null }),
                      );
                    });
                  }
                  if (issueConflict) {
                    issueConflict = false;
                    return {
                      data: null,
                      error: { status: 409, value: { error: "Changed" } },
                    };
                  }
                  if (issueFails) {
                    return {
                      data: null,
                      error: { value: { error: "Tracker refused" } },
                    };
                  }
                  return {
                    data: {
                      issueUrl: "https://git.example.com/acme/app/issues/1",
                    },
                    error: null,
                  };
                },
              },
            }),
            {
              summary: {
                get: async () => ({
                  data: { new: 0, newReplies: summaryNewReplies },
                  error: null,
                }),
              },
              get: async (options?: { query?: { organizationId?: string } }) =>
                listFailsFor !== null &&
                options?.query?.organizationId === listFailsFor
                  ? { data: null, error: { status: 503, value: {} } }
                  : {
                      data: {
                        newReplies: listNewReplies(
                          options?.query?.organizationId,
                        ),
                        reports: listed,
                        total: listed.length,
                        page: 1,
                        totalPages: 0,
                        counts: listedCounts ?? {
                          new: 0,
                          triaged: 0,
                          accepted: 0,
                          duplicate: 0,
                          not_a_bug: 0,
                          awaiting_release: 0,
                          resolved: 0,
                        },
                      },
                      error: null,
                    },
            },
          ),
          "bug-report-destinations": Object.assign(
            () => ({
              tracker: {
                get: () =>
                  new Promise((resolve) => {
                    trackerReads += 1;
                    visibility = resolve;
                  }),
              },
            }),
            {
              get: async () => {
                if (destinationFailures > 0) {
                  destinationFailures -= 1;
                  return { data: null, error: { status: 503, value: {} } };
                }
                return {
                  data: {
                    destinations: [
                      {
                        id: "3",
                        kind: "tracker",
                        name: "Forgejo",
                        enabled: true,
                      },
                      ...(secondTracker
                        ? [
                            {
                              id: "4",
                              kind: "tracker",
                              name: "GitHub",
                              enabled: true,
                            },
                          ]
                        : []),
                    ],
                  },
                  error: null,
                };
              },
            },
          ),
        },
      },
    },
  },
};
const apiRoot = apiStub.api.api as Record<string, unknown>;
apiRoot.admin = apiStub.api.api.v1.admin;
await stubModule("@/client/lib/api", apiStub);

const { ToastProvider } = await import("@/client/components");
const { AdminBugReportsPage } = await import(
  "@/client/pages/admin/AdminBugReportsPage"
);
const { resetAdminBugReportSummary } = await import(
  "@/client/lib/adminBugReportSummary"
);

afterEach(() => {
  cleanup();
  active = false;
  issuePosts.length = 0;
  reportReads = 0;
  readPosts.length = 0;
  replyAnswer = async () => ({ data: null, error: { status: 503 } });
  readAnswer = async () => ({ data: { read: true } });
  patches.length = 0;
  patchAnswer = () => ({ data: null, error: { status: 503, value: {} } });
  issueFails = false;
  issueConflict = false;
  issueHeld = null;
  trackerReads = 0;
  destinationFailures = 0;
  secondTracker = false;
  reportAnswers.length = 0;
  answersById.clear();
  listed = [];
  listedCounts = null;
  summaryNewReplies = 0;
  listNewReplies = () => 0;
  listFailsFor = null;
});

function Where() {
  return <p data-testid="where">{useLocation().search}</p>;
}

test("the notification link opens its report, and an issue waits for the repository's visibility and keeps unsaved triage", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
        <Where />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("Report #42")).toBeTruthy();
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(""));

  const note = screen.getByLabelText(/^Internal note/) as HTMLTextAreaElement;
  fireEvent.change(note, { target: { value: "Not saved yet" } });

  fireEvent.click(await screen.findByText("Write the issue"));
  fireEvent.click(
    screen.getByLabelText(
      "I reviewed this text and it carries no personal data of the reporter.",
    ),
  );
  const create = screen.getByText("Create issue").closest("button");
  expect(create?.disabled).toBe(true);
  await act(async () => {
    visibility({
      data: {
        destinationId: "3",
        provider: "forgejo",
        repo: "acme/app",
        public: true,
      },
      error: null,
    });
  });
  expect(
    screen.getByText("This repository is public: anyone can read the issue."),
  ).toBeTruthy();
  // NOTE: the repository the tracker answered for, so the admin sees where the issue goes.
  expect(screen.getByText("Repository: acme/app")).toBeTruthy();
  await waitFor(() => expect(create?.disabled).toBe(false));
  // NOTE: Codex r1 on #1015. The confirmation is about the text as it stands: an edit of the title
  // or the body clears it, and Create waits until the new text is reviewed.
  const confirmBox = screen.getByLabelText(
    "I reviewed this text and it carries no personal data of the reporter.",
  ) as HTMLInputElement;
  fireEvent.change(screen.getByLabelText(/^Title/), {
    target: { value: "A new title" },
  });
  expect(confirmBox.checked).toBe(false);
  expect(create?.disabled).toBe(true);
  fireEvent.click(confirmBox);
  fireEvent.change(screen.getByLabelText(/^Body/), {
    target: { value: "Pasted text from somewhere else" },
  });
  expect(confirmBox.checked).toBe(false);
  expect(create?.disabled).toBe(true);
  fireEvent.click(confirmBox);
  await waitFor(() => expect(create?.disabled).toBe(false));
  await act(async () => {
    fireEvent.click(create as HTMLButtonElement);
  });
  expect(issuePosts).toHaveLength(1);
  expect((screen.getByLabelText("Issue link") as HTMLInputElement).value).toBe(
    "https://git.example.com/acme/app/issues/1",
  );
  expect(
    (screen.getByLabelText(/^Internal note/) as HTMLTextAreaElement).value,
  ).toBe("Not saved yet");
});

test("issue text hidden by Cancel is still unsaved, so closing the report asks first", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
  fireEvent.change(screen.getByLabelText(/^Title/), {
    target: { value: "Rewritten for the repo" },
  });
  fireEvent.click(screen.getByText("Cancel"));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(await screen.findByText("Discard changes?")).toBeTruthy();
});

test("a failed issue attempt reads the delivery history again", async () => {
  active = true;
  issueFails = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
  fireEvent.click(
    screen.getByLabelText(
      "I reviewed this text and it carries no personal data of the reporter.",
    ),
  );
  await act(async () => {
    visibility({
      data: {
        destinationId: "3",
        provider: "forgejo",
        repo: "acme/app",
        public: false,
        revision: "r1",
      },
      error: null,
    });
  });
  const create = screen.getByText("Create issue").closest("button");
  await waitFor(() => expect(create?.disabled).toBe(false));
  await waitFor(() => expect(reportReads).toBeGreaterThan(0));
  const before = reportReads;
  await act(async () => {
    fireEvent.click(create as HTMLButtonElement);
  });
  expect(await screen.findByText("Tracker refused")).toBeTruthy();
  await waitFor(() => expect(reportReads).toBeGreaterThan(before));
});

test("an attempt that ends unknown shows the notice from the report read again, and a refusal clears it", async () => {
  active = true;
  issueFails = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
  fireEvent.click(
    screen.getByLabelText(
      "I reviewed this text and it carries no personal data of the reporter.",
    ),
  );
  await act(async () => {
    visibility({
      data: {
        destinationId: "3",
        provider: "forgejo",
        repo: "acme/app",
        public: false,
        revision: "r1",
      },
      error: null,
    });
  });
  const create = screen.getByText("Create issue").closest("button");
  await waitFor(() => expect(create?.disabled).toBe(false));
  await waitFor(() => expect(reportReads).toBeGreaterThan(0));
  expect(
    screen.queryByText(/An earlier issue creation got no answer/),
  ).toBeNull();
  const pending = {
    ...REPORT,
    admin: { ...REPORT.admin, issueAttemptAt: "2026-11-06T12:01:00.000Z" },
  };
  answersById.set("42", async () => ({
    data: { report: pending, deliveries: [], messages: [] },
    error: null,
  }));
  await act(async () => {
    fireEvent.click(create as HTMLButtonElement);
  });
  expect(
    await screen.findByText(/An earlier issue creation got no answer/),
  ).toBeTruthy();
  answersById.set("42", async () => ({
    data: { report: REPORT, deliveries: [], messages: [] },
    error: null,
  }));
  await act(async () => {
    fireEvent.click(create as HTMLButtonElement);
  });
  await waitFor(() =>
    expect(
      screen.queryByText(/An earlier issue creation got no answer/),
    ).toBeNull(),
  );
});

test("a creation whose outcome is unknown is said on the report, unlike a refusal", async () => {
  active = true;
  answersById.set("42", async () => ({
    data: {
      report: {
        ...REPORT,
        admin: { ...REPORT.admin, issueAttemptAt: "2026-11-06T12:01:00.000Z" },
      },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  expect(
    await screen.findByText(/An earlier issue creation got no answer/),
  ).toBeTruthy();
});

test("a report without a pending attempt shows no such notice", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  await screen.findByText("Write the issue");
  expect(
    screen.queryByText(/An earlier issue creation got no answer/),
  ).toBeNull();
});

test("trackers that fail to load show a retry instead of hiding issue creation", async () => {
  active = true;
  destinationFailures = 1;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  expect(await screen.findByText("Could not load the trackers.")).toBeTruthy();
  expect(screen.queryByText("Write the issue")).toBeNull();
  fireEvent.click(screen.getByText("Retry"));
  expect(await screen.findByText("Write the issue")).toBeTruthy();
});

test("a linked report that answers after another was opened from the list does not replace it", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Another report" }];
  let answerLinked: (value: unknown) => void = () => {};
  reportAnswers.push(
    () =>
      new Promise((resolve) => {
        answerLinked = resolve;
      }),
  );
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
        <Where />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Another report$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  await act(async () => {
    answerLinked({
      data: { report: REPORT, deliveries: [], messages: [] },
      error: null,
    });
  });
  expect(screen.getByText("Report #7")).toBeTruthy();
  expect(screen.queryByText("Report #42")).toBeNull();
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(""));
});

test("a linked report that fails for a passing reason keeps the link and offers a retry", async () => {
  active = true;
  reportAnswers.push(async () => ({
    data: null,
    error: { status: 503, value: {} },
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
        <Where />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("Could not open report #42.")).toBeTruthy();
  expect(screen.getByTestId("where").textContent).toBe("?report=42");
  fireEvent.click(screen.getByText("Retry"));
  expect(await screen.findByText("Report #42")).toBeTruthy();
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(""));
});

test("a delivery history that fails to load says so and reads again on Retry", async () => {
  active = true;
  reportAnswers.push(
    async () => ({
      data: { report: REPORT, deliveries: [], messages: [] },
      error: null,
    }),
    async () => ({ data: null, error: { status: 503, value: {} } }),
  );
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  expect(
    await screen.findByText("Could not load where this report was sent."),
  ).toBeTruthy();
  // NOTE: the deliveries and the conversation come in one read, so either Retry reads both again.
  const before = reportReads;
  fireEvent.click(screen.getAllByText("Retry")[0] as HTMLElement);
  await waitFor(() => expect(reportReads).toBeGreaterThan(before));
  await waitFor(() =>
    expect(
      screen.queryByText("Could not load where this report was sent."),
    ).toBeNull(),
  );
});

test("a tracker check that fails before reaching the API says so and offers a retry", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
  await act(async () => {
    visibility({
      data: null,
      error: { status: 0, value: new TypeError("Failed to fetch") },
    });
  });
  expect(
    screen.getByText("Could not check the tracker repository."),
  ).toBeTruthy();
  fireEvent.click(screen.getByText("Retry"));
  await act(async () => {
    visibility({
      data: {
        destinationId: "3",
        provider: "forgejo",
        repo: "acme/app",
        public: false,
        revision: "r1",
      },
      error: null,
    });
  });
  expect(screen.getByText("This repository is private.")).toBeTruthy();
  expect(
    screen.queryByText("Could not check the tracker repository."),
  ).toBeNull();
});

test("switching trackers asks for the review confirmation again", async () => {
  active = true;
  secondTracker = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
  const answer = (repo: string) =>
    act(async () => {
      visibility({
        data: {
          destinationId: "3",
          provider: "forgejo",
          repo,
          public: false,
          revision: "r1",
        },
        error: null,
      });
    });
  await answer("acme/private");
  const reviewed = () =>
    screen.getByLabelText(
      "I reviewed this text and it carries no personal data of the reporter.",
    ) as HTMLInputElement;
  fireEvent.click(reviewed());
  expect(reviewed().checked).toBe(true);
  fireEvent.change(screen.getByLabelText("Tracker"), {
    target: { value: "4" },
  });
  await answer("acme/public");
  expect(reviewed().checked).toBe(false);
  expect(screen.getByText("Create issue").closest("button")?.disabled).toBe(
    true,
  );
});

// NOTE: the reuse the key prevents happens only while the modal plays its exit animation, which
// happy-dom never runs (Radix unmounts at once), so this pins the visible outcome of the path: closing
// a report and opening another whose history is still loading shows none of the first one's.
test("opening another report while its history loads never shows the previous report's history", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Another report" }];
  answersById.set("42", async () => ({
    data: {
      report: REPORT,
      messages: [],
      deliveries: [
        {
          id: "d1",
          ok: true,
          detail: "sent to 2",
          createdAt: "2026-11-06T12:00:00.000Z",
          destination: { id: "9", name: "Support team", kind: "email" },
        },
      ],
    },
    error: null,
  }));
  answersById.set("7", () => new Promise(() => {}));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("Support team")).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(screen.queryByText("Report #42")).toBeNull());
  fireEvent.click(await screen.findByText(/Another report$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  expect(screen.queryByText("Support team")).toBeNull();
});

test("a tracker changed since its check reads the repository again and keeps the text written", async () => {
  active = true;
  issueConflict = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
  const answer = () =>
    act(async () => {
      visibility({
        data: {
          destinationId: "3",
          provider: "forgejo",
          repo: "acme/private",
          public: false,
          revision: "r1",
        },
        error: null,
      });
    });
  await answer();
  const titleField = screen.getAllByDisplayValue(
    "Export hangs",
  )[0] as HTMLInputElement;
  fireEvent.change(titleField, { target: { value: "Export stalls at 90%" } });
  const reviewed = () =>
    screen.getByLabelText(
      "I reviewed this text and it carries no personal data of the reporter.",
    ) as HTMLInputElement;
  fireEvent.click(reviewed());
  const reads = trackerReads;
  await act(async () => {
    fireEvent.click(screen.getByText("Create issue"));
  });
  await waitFor(() => expect(trackerReads).toBe(reads + 1));
  expect(
    screen.getByText(
      "This tracker changed since its repository was checked. Check where the issue goes and confirm again.",
    ),
  ).toBeTruthy();
  await answer();
  expect(reviewed().checked).toBe(false);
  expect(screen.getByDisplayValue("Export stalls at 90%")).toBeTruthy();
});

test("an issue another admin created first shows its link instead of asking again", async () => {
  active = true;
  issueConflict = true;
  let created = false;
  answersById.set("42", async () => ({
    data: {
      report: created
        ? {
            ...REPORT,
            admin: {
              ...REPORT.admin,
              issueUrl: "https://git.example.com/acme/app/issues/9",
            },
          }
        : REPORT,
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
  await act(async () => {
    visibility({
      data: {
        destinationId: "3",
        provider: "forgejo",
        repo: "acme/private",
        public: false,
        revision: "r1",
      },
      error: null,
    });
  });
  fireEvent.click(
    screen.getByLabelText(
      "I reviewed this text and it carries no personal data of the reporter.",
    ),
  );
  created = true;
  const reads = trackerReads;
  await act(async () => {
    fireEvent.click(screen.getByText("Create issue"));
  });
  await waitFor(() =>
    expect(
      (screen.getByLabelText("Issue link") as HTMLInputElement).value,
    ).toBe("https://git.example.com/acme/app/issues/9"),
  );
  expect(trackerReads).toBe(reads);
  expect(screen.queryByText("Create issue")).toBeNull();
});

test("an issue that answers after its report was closed and another one started an issue stays with its own report", async () => {
  active = true;
  issueHeld = [];
  listed = [{ ...REPORT, id: "7", description: "Another report" }];
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  const startIssue = async () => {
    fireEvent.click(await screen.findByText("Write the issue"));
    await act(async () => {
      visibility({
        data: {
          destinationId: "3",
          provider: "forgejo",
          repo: "acme/private",
          public: false,
          revision: "r1",
        },
        error: null,
      });
    });
    fireEvent.click(
      screen.getByLabelText(
        "I reviewed this text and it carries no personal data of the reporter.",
      ),
    );
    await act(async () => {
      fireEvent.click(screen.getByText("Create issue"));
    });
  };
  await screen.findByText("Report #42");
  await startIssue();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(screen.queryByText("Report #42")).toBeNull());
  fireEvent.click(await screen.findByText(/Another report$/));
  await screen.findByText("Report #7");
  await startIssue();
  const [answerFirst] = issueHeld;
  await act(async () => {
    answerFirst?.("https://git.example.com/acme/app/issues/42");
  });
  expect(screen.getByText("Report #7")).toBeTruthy();
  expect((screen.getByLabelText("Issue link") as HTMLInputElement).value).toBe(
    "",
  );
});

// NOTE: #524. The inbox acknowledges the reply the detail loaded, not the row it opened from.
test("opening a report acknowledges the reporter's reply the detail loaded, even when the row did not show it", async () => {
  active = true;
  reportAnswers.push(async () => ({
    data: { report: REPORT, deliveries: [], messages: [] },
    error: null,
  }));
  answersById.set("42", async () => ({
    data: {
      report: { ...REPORT, activity: { ...REPORT.activity, newReply: true } },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  await waitFor(() => expect(readPosts).toEqual(["42"]));
});

// NOTE: a note save answers with what another admin changed meanwhile; the status nobody touched here
// follows it, so the next triage Save does not put the old one back.
test("saving the note moves an untouched status to the one the server answered, and keeps an edited link", async () => {
  active = true;
  patchAnswer = () => ({
    data: {
      report: {
        ...REPORT,
        server: { ...REPORT.server, status: "resolved" },
        admin: {
          ...REPORT.admin,
          internalNote: "Seen",
          resolvedVersion: "2.0.0",
          issueUrl: "https://elsewhere.example/1",
        },
      },
      notice: null,
    },
    error: null,
  });
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.change(screen.getByLabelText("Issue link"), {
    target: { value: "https://mine.example/7" },
  });
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "Seen" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Save note"));
  });
  expect(patches).toEqual([{ internalNote: "Seen" }]);
  await waitFor(() =>
    expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe(
      "resolved",
    ),
  );
  expect((screen.getByLabelText("Issue link") as HTMLInputElement).value).toBe(
    "https://mine.example/7",
  );
});

test("a release note hidden by Cancel is still unsaved, so closing the report asks first", async () => {
  active = true;
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(screen.getByText("Fixed in the next version"));
  fireEvent.change(
    screen.getByLabelText(/^Reply to the reporter \(optional\)/),
    {
      target: { value: "Shipping soon" },
    },
  );
  fireEvent.click(screen.getAllByText("Cancel").at(-1) as HTMLElement);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(await screen.findByText("Discard changes?")).toBeTruthy();
});

// NOTE: a reply that answers after a note save lands on top of the saved report, so the note does not
// come back as unsaved and the next save sends nothing stale.
test("a reply that answers after a note save keeps the saved note as the baseline", async () => {
  active = true;
  let answerReply: (value: unknown) => void = () => {};
  replyAnswer = () =>
    new Promise((resolve) => {
      answerReply = resolve;
    });
  patchAnswer = () => ({
    data: {
      report: { ...REPORT, admin: { ...REPORT.admin, internalNote: "Kept" } },
      notice: null,
    },
    error: null,
  });
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.change(await screen.findByLabelText("Reply to the reporter"), {
    target: { value: "On it" },
  });
  fireEvent.click(screen.getByText("Send to the reporter"));
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "Kept" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Save note"));
  });
  await act(async () => {
    answerReply({
      data: {
        message: {
          id: "m1",
          role: "admin",
          author: { name: "Ana" },
          body: "On it",
          createdAt: "2026-11-06T13:00:00.000Z",
        },
        notice: "sent",
      },
      error: null,
    });
  });
  await waitFor(() =>
    expect(
      (screen.getByText("Save note").closest("button") as HTMLButtonElement)
        .disabled,
    ).toBe(true),
  );
  expect(
    (screen.getByLabelText(/^Internal note/) as HTMLTextAreaElement).value,
  ).toBe("Kept");
});

test("a reply the server stored shows even when the refresh after it fails, with a retry", async () => {
  active = true;
  let readsOf42 = 0;
  answersById.set("42", async () => {
    readsOf42 += 1;
    return readsOf42 <= 2
      ? { data: { report: REPORT, deliveries: [], messages: [] }, error: null }
      : { data: null, error: { status: 503, value: {} } };
  });
  replyAnswer = async () => ({
    data: {
      message: {
        id: "m2",
        role: "admin",
        author: { name: "Ana" },
        body: "Fixed on staging",
        createdAt: "2026-11-06T13:30:00.000Z",
      },
      notice: "sent",
    },
    error: null,
  });
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.change(await screen.findByLabelText("Reply to the reporter"), {
    target: { value: "Fixed on staging" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Send to the reporter"));
  });
  expect(await screen.findByText("Fixed on staging")).toBeTruthy();
  expect(
    await screen.findByText("Could not load the conversation."),
  ).toBeTruthy();
});

test("a read acknowledgement that fails is tried again", async () => {
  active = true;
  let calls = 0;
  readAnswer = async () => {
    calls += 1;
    return calls === 1
      ? { data: null, error: { status: 503, value: {} } }
      : { data: { read: true } };
  };
  answersById.set("42", async () => ({
    data: {
      report: { ...REPORT, activity: { ...REPORT.activity, newReply: true } },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  await waitFor(() => expect(readPosts).toEqual(["42", "42"]), {
    timeout: 6000,
  });
}, 10000);

test("a conversation still loading is not announced as empty", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Slow thread" }];
  answersById.set("7", () => new Promise(() => {}));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Slow thread$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  expect(screen.getByText("Loading the conversation...")).toBeTruthy();
  expect(screen.queryByText(/No replies yet/)).toBeNull();
});

test("choosing Resolved pre-fills the version the server runs, which an empty field would record", async () => {
  active = true;
  answersById.set("42", async () => ({
    data: {
      report: REPORT,
      deliveries: [],
      messages: [],
      runningVersion: "2.5.0",
    },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  // NOTE: fazer-ai/projects#1343. An empty state, saying who the operator's reply reaches.
  const state = expectEmptyState(await screen.findByText("No replies yet"));
  expect(state.textContent).toContain(
    "What you write below reaches the reporter.",
  );
  fireEvent.change(screen.getByLabelText("Status"), {
    target: { value: "resolved" },
  });
  const field = (await screen.findByLabelText(
    "Fixed in version",
  )) as HTMLInputElement;
  expect(field.value).toBe("2.5.0");
});

test("a detail that answers after the report was closed acknowledges nothing", async () => {
  // NOTE: an exit animation keeps the closed dialog mounted, as in a browser; without one Radix
  // unmounts it at once and the late answer has nowhere to land.
  const exit = document.createElement("style");
  exit.textContent =
    '[role="dialog"][data-state="closed"] { animation-name: exit; animation-duration: 1s; }';
  document.head.appendChild(exit);
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Closed early" }];
  let answer: (value: unknown) => void = () => {};
  answersById.set(
    "7",
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Closed early$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await act(async () => {
    answer({
      data: {
        report: {
          ...REPORT,
          id: "7",
          activity: { ...REPORT.activity, newReply: true },
        },
        deliveries: [],
        messages: [],
      },
      error: null,
    });
  });
  // NOTE: the answer, its render and the effect that would acknowledge it all settle in these turns.
  for (let turn = 0; turn < 5; turn += 1) await act(async () => {});
  exit.remove();
  expect(readPosts).toEqual([]);
});

test("a detail that answers after its report was closed is not acknowledged when another report opens during the exit", async () => {
  const exit = document.createElement("style");
  exit.textContent =
    '[role="dialog"][data-state="closed"] { animation-name: exit; animation-duration: 1s; }';
  document.head.appendChild(exit);
  active = true;
  listed = [
    { ...REPORT, id: "7", description: "Closed early" },
    { ...REPORT, id: "8", description: "Opened next" },
  ];
  let answer: (value: unknown) => void = () => {};
  answersById.set(
    "7",
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  answersById.set("8", () => new Promise(() => {}));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Closed early$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await act(async () => {
    answer({
      data: {
        report: {
          ...REPORT,
          id: "7",
          activity: { ...REPORT.activity, newReply: true },
        },
        deliveries: [],
        messages: [],
      },
      error: null,
    });
  });
  for (let turn = 0; turn < 5; turn += 1) await act(async () => {});
  fireEvent.click(screen.getByText(/Opened next$/));
  for (let turn = 0; turn < 5; turn += 1) await act(async () => {});
  exit.remove();
  expect(readPosts).not.toContain("7");
});

test("choosing Resolved before the detail answers leaves the version empty, which records the running one", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Resolve early" }];
  answersById.set("7", () => new Promise(() => {}));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Resolve early$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Status"), {
    target: { value: "resolved" },
  });
  const field = (await screen.findByLabelText(
    "Fixed in version",
  )) as HTMLInputElement;
  expect(field.value).toBe("");
});

test("a report from an instance still on the previous version, without activity, shows instead of crashing", async () => {
  active = true;
  const { activity: _dropped, ...old } = {
    ...REPORT,
    id: "13",
    description: "From the old version",
  };
  listed = [old];
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText(/From the old version$/)).toBeTruthy();
});

test("a report another admin already read drops the row's marker when opened here", async () => {
  active = true;
  listed = [
    {
      ...REPORT,
      id: "7",
      description: "Read elsewhere",
      activity: { ...REPORT.activity, newReply: true },
    },
  ];
  answersById.set("7", async () => ({
    data: {
      report: { ...REPORT, id: "7", description: "Read elsewhere" },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("New reply from the reporter.")).toBeTruthy();
  // NOTE: what the server says from now on; only a reload of the list would show it.
  listed = [{ ...REPORT, id: "7", description: "Read elsewhere" }];
  fireEvent.click(await screen.findByText(/Read elsewhere$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  await waitFor(() =>
    expect(screen.queryByText("New reply from the reporter.")).toBeNull(),
  );
  expect(readPosts).toEqual([]);
});

test("an inbox answered by the previous version (no awaiting_release count, deliveries without counts) shows its numbers and errors", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Old answer" }];
  listedCounts = {
    new: 1,
    triaged: 2,
    accepted: 0,
    duplicate: 0,
    not_a_bug: 0,
    resolved: 0,
  };
  answersById.set("7", async () => ({
    data: {
      report: { ...REPORT, id: "7", description: "Old answer" },
      messages: [],
      deliveries: [
        {
          id: "d9",
          ok: false,
          detail: "HTTP 500 from the webhook",
          createdAt: "2026-11-06T12:00:00.000Z",
          destination: { id: "9", name: "Ops hook", kind: "webhook" },
        },
      ],
    },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  const all = (await screen.findByText("All")).closest("button") as HTMLElement;
  await waitFor(() => expect(all.textContent).toContain("3"));
  expect(all.textContent).not.toContain("NaN");
  fireEvent.click(await screen.findByText(/Old answer$/));
  expect(await screen.findByText(/HTTP 500 from the webhook/)).toBeTruthy();
});

test("a detail read that never completes (offline) says so with a retry instead of loading for good", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Offline admin" }];
  answersById.set("7", async () => {
    throw new TypeError("Failed to fetch");
  });
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Offline admin$/));
  expect(
    await screen.findByText("Could not load the conversation."),
  ).toBeTruthy();
});

test("marking fixed when the request never completes (offline) says it could not save", async () => {
  active = true;
  patchAnswer = () => {
    throw new TypeError("Failed to fetch");
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  fireEvent.click(screen.getByText("Fixed in the next version"));
  await act(async () => {
    fireEvent.click(screen.getByText("Mark fixed"));
  });
  expect(await screen.findByText("Could not save.")).toBeTruthy();
});

// NOTE: #532. The detail read is the report as it is now; it rebases the form once, as a save does.
test("the detail read rebases what the admin left untouched, and keeps what they edited", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Moved elsewhere" }];
  let answer: (value: unknown) => void = () => {};
  answersById.set(
    "7",
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Moved elsewhere$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "my own note" },
  });
  // NOTE: another admin resolved it and linked an issue after the list was read.
  await act(async () => {
    answer({
      data: {
        report: {
          ...REPORT,
          id: "7",
          server: { ...REPORT.server, status: "resolved" },
          admin: {
            ...REPORT.admin,
            issueUrl: "https://git.example/x/y/issues/9",
            internalNote: "their note",
          },
        },
        deliveries: [],
        messages: [],
      },
      error: null,
    });
  });
  await waitFor(() =>
    expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe(
      "resolved",
    ),
  );
  expect(
    (screen.getByLabelText(/^Internal note/) as HTMLTextAreaElement).value,
  ).toBe("my own note");
});

// NOTE: #532. A detail read older than a save does not put the pre-save values back.
test("a detail read that left before a save does not put the saved status back", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Saved meanwhile" }];
  let answer: (value: unknown) => void = () => {};
  answersById.set(
    "7",
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  patchAnswer = () => ({
    data: {
      report: {
        ...REPORT,
        id: "7",
        server: { ...REPORT.server, status: "resolved" },
        admin: {
          ...REPORT.admin,
          internalNote: "Seen",
          updatedAt: "2026-11-06T12:05:00.000Z",
        },
      },
      notice: null,
    },
    error: null,
  });
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Saved meanwhile$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "Seen" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Save note"));
  });
  await waitFor(() =>
    expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe(
      "resolved",
    ),
  );
  // NOTE: the read left before the save and answers with the row as it was then.
  await act(async () => {
    answer({
      data: { report: { ...REPORT, id: "7" }, deliveries: [], messages: [] },
      error: null,
    });
  });
  await new Promise((r) => setTimeout(r, 20));
  expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe(
    "resolved",
  );
});

// NOTE: #532. A save that answers after a detail read rebased the form compares with the form's
// baseline as it is now: the status the read brought is not taken for an edit of the admin's.
test("a note save that answers after the detail read rebased the form follows the saved status", async () => {
  active = true;
  listed = [{ ...REPORT, id: "7", description: "Saved across a read" }];
  let answerDetail: (value: unknown) => void = () => {};
  answersById.set(
    "7",
    () =>
      new Promise((resolve) => {
        answerDetail = resolve;
      }),
  );
  let answerPatch: (value: unknown) => void = () => {};
  patchAnswer = () =>
    new Promise((resolve) => {
      answerPatch = resolve;
    });
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.click(await screen.findByText(/Saved across a read$/));
  expect(await screen.findByText("Report #7")).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "Seen" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Save note"));
  });
  await act(async () => {
    answerDetail({
      data: {
        report: {
          ...REPORT,
          id: "7",
          server: { ...REPORT.server, status: "triaged" },
          admin: { ...REPORT.admin, updatedAt: "2026-11-06T12:01:00.000Z" },
        },
        deliveries: [],
        messages: [],
      },
      error: null,
    });
  });
  await act(async () => {
    answerPatch({
      data: {
        report: {
          ...REPORT,
          id: "7",
          server: { ...REPORT.server, status: "resolved" },
          admin: {
            ...REPORT.admin,
            internalNote: "Seen",
            updatedAt: "2026-11-06T12:05:00.000Z",
          },
        },
        notice: null,
      },
      error: null,
    });
  });
  await waitFor(() =>
    expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe(
      "resolved",
    ),
  );
});
// NOTE: #537. A report created on a node whose clock ran ahead of the database keeps that future time as
// its last activity; a reply loaded later carries the database's time and is still acknowledged.
test("a reporter reply loaded later in the same opening is acknowledged though the last activity did not move", async () => {
  active = true;
  const future = "2099-01-01T00:00:00.000Z";
  const reply = (id: string, createdAt: string) => ({
    id,
    role: "reporter",
    author: { name: "Rita" },
    body: `reply ${id}`,
    createdAt,
  });
  let replied = false;
  answersById.set("42", async () => {
    return {
      data: {
        report: {
          ...REPORT,
          activity: {
            ...REPORT.activity,
            newReply: true,
            lastActivityAt: future,
          },
        },
        deliveries: [],
        messages: !replied
          ? [reply("m1", "2026-11-06T13:00:00.000Z")]
          : [
              reply("m1", "2026-11-06T13:00:00.000Z"),
              reply("m3", "2026-11-06T13:40:00.000Z"),
            ],
      },
      error: null,
    };
  });
  replyAnswer = async () => {
    replied = true;
    return {
      data: {
        message: {
          id: "m2",
          role: "admin",
          author: { name: "Ana" },
          body: "Looking into it",
          createdAt: "2026-11-06T13:30:00.000Z",
        },
        notice: "sent",
      },
      error: null,
    };
  };
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  await screen.findByText("Report #42");
  await waitFor(() => expect(readPosts).toEqual(["42"]));
  fireEvent.change(await screen.findByLabelText("Reply to the reporter"), {
    target: { value: "Looking into it" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Send to the reporter"));
  });
  expect(await screen.findByText("reply m3")).toBeTruthy();
  await waitFor(() => expect(readPosts).toEqual(["42", "42"]));
});

// NOTE: Codex r1 on #1015. With one organization picked, "New replies" counts that organization's
// reports, the list's own count, not the instance's: organization B's unread reply does not show a
// count on organization A's list.
test("the New replies chip counts within the organization filter", async () => {
  active = true;
  resetAdminBugReportSummary();
  summaryNewReplies = 2;
  listNewReplies = (organizationId) => (organizationId === "7" ? 0 : 2);
  const inA = {
    ...REPORT,
    server: {
      ...REPORT.server,
      organization: { id: "7", slug: "acme", name: "Acme" },
    },
  };
  listed = [inA];
  answersById.set("42", async () => ({
    data: { report: inA, messages: [], deliveries: [] },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  const chip = await screen.findByText("New replies");
  await waitFor(() =>
    expect(chip.closest("button")?.textContent).toContain("2"),
  );
  fireEvent.click(await screen.findByText(/Export hangs$/));
  fireEvent.click(await screen.findByText("Show only its reports"));
  await waitFor(() => expect(screen.queryByText("New replies")).toBeNull());
});

// NOTE: Codex r2 on #1015. While the organization's page has not answered (or failed), the chip
// never shows the count of every organization kept from before.
test("the New replies chip shows no count of another filter while the organization's page fails", async () => {
  active = true;
  resetAdminBugReportSummary();
  summaryNewReplies = 2;
  listNewReplies = () => 2;
  listFailsFor = "7";
  const inA = {
    ...REPORT,
    server: {
      ...REPORT.server,
      organization: { id: "7", slug: "acme", name: "Acme" },
    },
  };
  listed = [inA];
  answersById.set("42", async () => ({
    data: { report: inA, messages: [], deliveries: [] },
    error: null,
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  const chip = await screen.findByText("New replies");
  await waitFor(() =>
    expect(chip.closest("button")?.textContent).toContain("2"),
  );
  fireEvent.click(await screen.findByText(/Export hangs$/));
  fireEvent.click(await screen.findByText("Show only its reports"));
  await waitFor(() => expect(screen.queryByText("New replies")).toBeNull());
  // NOTE: Codex r3 on #1015. Nor the counts per status of every organization.
  const all = (await screen.findByText("All")).closest("button") as HTMLElement;
  expect(all.textContent).not.toMatch(/\d/);
});

// NOTE: fazer-ai/projects#1374. Whoever answers learns that the reporter turned the emails off, so they
// do not take silence for an email read.
test("the operator is told when the reporter turned off the emails about their reports", async () => {
  active = true;
  answersById.set("42", async () => ({
    data: { report: REPORT, deliveries: [], messages: [] },
    error: null,
  }));
  replyAnswer = async () => ({
    data: {
      message: {
        id: "m3",
        role: "admin",
        author: { name: "Ana" },
        body: "Which browser?",
        createdAt: "2026-11-06T13:30:00.000Z",
      },
      notice: "opted_out",
    },
    error: null,
  });
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  fireEvent.change(await screen.findByLabelText("Reply to the reporter"), {
    target: { value: "Which browser?" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Send to the reporter"));
  });
  expect(
    await screen.findByText(/^Sent\. The reporter turned off the emails/),
  ).toBeInTheDocument();
});
