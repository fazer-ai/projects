/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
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
    duplicateOf: null,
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
    duplicateOf: null,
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
// NOTE: `<report id>: <text>`, in the order they were sent.
const replyPosts: string[] = [];
let listRequests: {
  page?: number;
  pageSize?: number;
  status?: string;
  open?: string;
  q?: string;
  candidatesFor?: string;
}[] = [];
let listed: Array<Record<string, unknown> & { server?: { status?: string } }> =
  [];
// NOTE: when set, the counts the list answers instead of all zeros.
let listedCounts: Record<string, number> | null = null;
// NOTE: the reports with a new reply the summary answers.
let summaryNewReplies = 0;
// NOTE: a fixed answer for every read of one report id, ahead of reportAnswers.
const answersById = new Map<string, () => Promise<unknown>>();

let listNewReplies: (organizationId: string | undefined) => number = () => 0;
let listFailsFor: string | null = null;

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
              // NOTE: #1103, the outcome bar's own route answers like the PATCH, recorded with it.
              outcome: {
                post: async (body: unknown) => {
                  patches.push(body);
                  return patchAnswer(body);
                },
              },
              messages: {
                post: ({ body }: { body: string }) => {
                  replyPosts.push(`${id}: ${body}`);
                  return replyAnswer();
                },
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
              // NOTE: pages like the route does (docs/pagination.md): a page past the end answers
              // the last one, and every request is recorded.
              get: async ({
                query,
              }: {
                query: {
                  page?: number;
                  pageSize?: number;
                  status?: string;
                  open?: string;
                  q?: string;
                  candidatesFor?: string;
                  organizationId?: string;
                };
              }) => {
                listRequests.push(query);
                if (
                  listFailsFor !== null &&
                  query.organizationId === listFailsFor
                )
                  return { data: null, error: { status: 503, value: {} } };
                const pageSize = query.pageSize ?? 20;
                const found = listed.filter(
                  (r) =>
                    (!query.candidatesFor || r.id !== query.candidatesFor) &&
                    (!query.q ||
                      `#${r.id} ${r.description}`.includes(query.q)) &&
                    (!query.status || r.server?.status === query.status) &&
                    (!query.open ||
                      ["new", "triaged", "accepted"].includes(
                        r.server?.status ?? "",
                      )),
                );
                const totalPages = Math.ceil(found.length / pageSize);
                const page = Math.min(
                  Math.max(1, query.page ?? 1),
                  Math.max(1, totalPages),
                );
                return {
                  data: {
                    newReplies: listNewReplies(query.organizationId),
                    reports: found.slice(
                      (page - 1) * pageSize,
                      page * pageSize,
                    ),
                    total: found.length,
                    page,
                    pageSize,
                    totalPages,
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
                };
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
const { resetAdminBugReportSummary } = await import(
  "@/client/lib/adminBugReportSummary"
);
const { AdminBugReportsPage } = await import(
  "@/client/pages/admin/AdminBugReportsPage"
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
  listRequests = [];
  replyPosts.length = 0;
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
test("saving sends only the note that changed, and the outcome and the link follow the server's answer", async () => {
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
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "Seen" },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  expect(patches).toEqual([{ internalNote: "Seen" }]);
  expect(await screen.findByText("Resolved in version 2.0.0.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Resolved" })).toBeNull();
  expect((screen.getByLabelText("Issue link") as HTMLInputElement).value).toBe(
    "https://elsewhere.example/1",
  );
});

test("a message typed into an outcome is unsaved, so closing the report or choosing the outcome again asks first", async () => {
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
  fireEvent.click(
    screen.getByRole("button", { name: "Fix in the next version" }),
  );
  fireEvent.change(
    screen.getByLabelText(/^Reply to the reporter \(optional\)/),
    {
      target: { value: "Shipping soon" },
    },
  );
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  expect(await screen.findByText("Discard changes?")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Fix in the next version" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
  expect(
    screen.queryByLabelText(/^Reply to the reporter \(optional\)/),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Fix in the next version" }),
  );
  expect(
    (
      screen.getByLabelText(
        /^Reply to the reporter \(optional\)/,
      ) as HTMLTextAreaElement
    ).value,
  ).toBe("");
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
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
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
      (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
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

// NOTE: #2771. The reporter turned the emails off: the admin is not told one failed.
test("a reply whose reporter does not get the emails says so", async () => {
  active = true;
  answersById.set("42", async () => ({
    data: { report: REPORT, deliveries: [], messages: [] },
    error: null,
  }));
  replyAnswer = async () => ({
    data: {
      message: {
        id: "m2",
        role: "admin",
        author: { name: "Ana" },
        body: "On it",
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
  await screen.findByText("Report #42");
  fireEvent.change(await screen.findByLabelText("Reply to the reporter"), {
    target: { value: "On it" },
  });
  await act(async () => {
    fireEvent.click(screen.getByText("Send to the reporter"));
  });
  expect(
    await screen.findByText(
      "Sent. The reporter does not get emails about their reports, so they see it in the app only.",
    ),
  ).toBeTruthy();
});

// NOTE: a report created on a node whose clock ran ahead of the database keeps that future time as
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
  const triaged = { ...REPORT.server, status: "triaged" };
  listed = [
    {
      ...REPORT,
      id: "7",
      server: triaged,
      description: "Read elsewhere",
      activity: { ...REPORT.activity, newReply: true },
    },
  ];
  answersById.set("7", async () => ({
    data: {
      report: {
        ...REPORT,
        id: "7",
        server: triaged,
        description: "Read elsewhere",
      },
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
  listed = [
    { ...REPORT, id: "7", server: triaged, description: "Read elsewhere" },
  ];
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
  fireEvent.click(
    screen.getByRole("button", { name: "Fix in the next version" }),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save outcome" }));
  });
  expect(await screen.findByText("Could not save.")).toBeTruthy();
});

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
  expect(await screen.findByText("Resolved.")).toBeTruthy();
  expect(
    (screen.getByLabelText(/^Internal note/) as HTMLTextAreaElement).value,
  ).toBe("my own note");
  expect((screen.getByLabelText("Issue link") as HTMLInputElement).value).toBe(
    "https://git.example/x/y/issues/9",
  );
});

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
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  expect(await screen.findByText("Resolved.")).toBeTruthy();
  // NOTE: the read left before the save and answers with the row as it was then.
  await act(async () => {
    answer({
      data: { report: { ...REPORT, id: "7" }, deliveries: [], messages: [] },
      error: null,
    });
  });
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.getByText("Resolved.")).toBeTruthy();
});

// NOTE: #684 (docs/pagination.md, the template's #685). 45 reports, 20 a page (no layout in
// happy-dom, so the page size is the screen's constant and never refitted).
test("the inbox has one bar above the reports, asks for a page by number and size, fills the last page and starts a new filter from page 1", async () => {
  active = true;
  listed = Array.from({ length: 45 }, (_, index) => ({
    ...REPORT,
    id: String(index + 100),
    description: `Report body ${index + 1}`,
    server: {
      ...REPORT.server,
      status: index % 3 === 0 ? "resolved" : "new",
    },
  }));
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?view=all"]}>
        <AdminBugReportsPage />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  const bar = await screen.findByRole("navigation", {
    name: "Pages of reports",
  });
  expect(bar.textContent).toContain("45 reports");
  const list = screen.getByText(/Report body 1$/).closest("ul") as HTMLElement;
  expect(
    bar.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();

  fireEvent.click(within(bar).getByRole("button", { name: "Page 3" }));
  await waitFor(() => expect(screen.getByText(/Report body 45$/)).toBeTruthy());
  expect(listRequests.at(-1)).toMatchObject({ page: 3, pageSize: 20 });
  // NOTE: 5 reports on the last page, so 15 empty rows make up the 20 of a full page.
  const fillers = list.querySelectorAll("li[data-page-filler]");
  expect(fillers).toHaveLength(15);
  for (const filler of fillers) {
    expect(filler.getAttribute("aria-hidden")).toBe("true");
    expect(filler.textContent?.replaceAll("\u2014", "")).toBe("");
  }

  fireEvent.click(
    within(screen.getByRole("group", { name: "Show" })).getByRole("button", {
      name: /^Open/,
    }),
  );
  await waitFor(() =>
    expect(listRequests.at(-1)).toMatchObject({ page: 1, open: "true" }),
  );
  await waitFor(() =>
    expect(
      screen.getByRole("navigation", { name: "Pages of reports" }).textContent,
    ).toContain("30 reports"),
  );
});

// NOTE: #1103, the outcome bar and the inbox's views.
function renderInbox(entry: string) {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[entry]}>
        <AdminBugReportsPage />
        <Where />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
}

function savedAs(status: string, admin: Record<string, unknown> = {}) {
  return () => ({
    data: {
      report: {
        ...REPORT,
        server: { ...REPORT.server, status },
        admin: { ...REPORT.admin, ...admin },
      },
      notice: "sent",
    },
    error: null,
  });
}

test("opening a New report reads it, and the report shows Triaged in the modal and in the list", async () => {
  active = true;
  listed = [{ ...REPORT, description: "Never opened" }];
  // NOTE: the server triages it on that read, so the list read after it answers Triaged too.
  readAnswer = async () => {
    listed = [
      {
        ...REPORT,
        description: "Never opened",
        server: { ...REPORT.server, status: "triaged" },
      },
    ];
    return { data: { read: true, triaged: true } };
  };
  renderInbox("/admin/bug-reports");
  fireEvent.click(await screen.findByText(/Never opened$/));
  await waitFor(() => expect(readPosts).toEqual(["42"]));
  // NOTE: the status labels come from a namespace this test does not load, so a badge reads its key.
  const dialog = await screen.findByRole("dialog");
  await waitFor(() =>
    expect(
      within(dialog).getAllByText("bugReports.status.triaged").length,
    ).toBeGreaterThan(0),
  );
  expect(within(dialog).queryByText("bugReports.status.new")).toBeNull();
  const row = screen
    .getAllByText(/Never opened$/)
    .find((node) => !dialog.contains(node))
    ?.closest("button") as HTMLElement;
  expect(within(row).getByText("bugReports.status.triaged")).toBeTruthy();
});

test("an open report offers the five outcomes by name alone, and no status picker", async () => {
  active = true;
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  for (const label of [
    "Resolved",
    "Fix in the next version",
    "Duplicate",
    "Not a bug",
    "Accept",
  ]) {
    const button = screen.getByRole("button", { name: label });
    expect(button.textContent).toBe(label);
  }
  expect(screen.queryByLabelText("Status")).toBeNull();
  expect(screen.queryByLabelText("Fixed in version")).toBeNull();
});

test("Accept saves at once and keeps the report open, without offering Accept again", async () => {
  active = true;
  patchAnswer = () => ({
    data: {
      report: { ...REPORT, server: { ...REPORT.server, status: "accepted" } },
      notice: null,
    },
    error: null,
  });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
  });
  expect(patches).toEqual([{ status: "accepted", expectedStatus: "new" }]);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull(),
  );
  expect(screen.getByRole("button", { name: "Resolved" })).toBeTruthy();
});

test("Resolved saves at once, with no confirmation and no version, and the bar becomes the outcome line with Reopen", async () => {
  active = true;
  patchAnswer = savedAs("resolved");
  renderInbox("/admin/bug-reports?report=42");
  // NOTE: fazer-ai/projects#1343. An empty state, saying who the operator's reply reaches.
  const state = expectEmptyState(await screen.findByText("No replies yet"));
  expect(state.textContent).toContain(
    "What you write below reaches the reporter.",
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Resolved" }));
  });
  expect(screen.queryByRole("button", { name: "Save outcome" })).toBeNull();
  expect(patches).toEqual([{ status: "resolved", expectedStatus: "new" }]);
  expect(await screen.findByText("Resolved.")).toBeTruthy();
  expect(screen.getByText("Saved. The reporter was emailed.")).toBeTruthy();
  expect(screen.queryByText("Create an issue")).toBeNull();
  patchAnswer = savedAs("triaged");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
  });
  expect(patches.at(-1)).toEqual({
    status: "triaged",
    expectedStatus: "resolved",
  });
  expect(await screen.findByRole("button", { name: "Resolved" })).toBeTruthy();
});

test("a report resolved with a version, from before #1103, still says the version", async () => {
  active = true;
  answersById.set("42", async () => ({
    data: {
      report: {
        ...REPORT,
        server: { ...REPORT.server, status: "resolved" },
        admin: { ...REPORT.admin, resolvedVersion: "2.4.0" },
      },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  renderInbox("/admin/bug-reports?report=42");
  expect(await screen.findByText("Resolved in version 2.4.0.")).toBeTruthy();
});

test("Duplicate picks the original from a paged search that leaves this report out, and sends it", async () => {
  active = true;
  listed = [
    { ...REPORT, id: "42", description: "Export hangs" },
    ...Array.from({ length: 11 }, (_, n) => ({
      ...REPORT,
      id: String(n + 1),
      description: `Other ${n + 1}`,
    })),
    { ...REPORT, id: "12", description: "Export freezes" },
  ];
  patchAnswer = savedAs("duplicate", {
    duplicateOf: { id: "12", status: "triaged" },
  });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.click(screen.getByRole("button", { name: "Duplicate" }));
  const confirm = screen.getByRole("button", {
    name: "Save outcome",
  }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  expect(screen.queryByLabelText("Number of the original report")).toBeNull();
  await screen.findByRole("radio", { name: /^#1 · Other 1/ });
  expect(screen.queryByRole("radio", { name: /^#42 ·/ })).toBeNull();
  expect(
    listRequests.filter((q) => q.candidatesFor === "42").length,
  ).toBeGreaterThan(0);
  fireEvent.change(screen.getByLabelText("Search by number or text"), {
    target: { value: "freezes" },
  });
  const original = await screen.findByRole("radio", {
    name: /^#12 · Export freezes/,
  });
  expect(screen.queryByRole("radio", { name: /^#1 · Other 1/ })).toBeNull();
  fireEvent.click(original);
  expect(confirm.disabled).toBe(false);
  await act(async () => {
    fireEvent.click(confirm);
  });
  expect(patches).toEqual([
    { status: "duplicate", duplicateOf: "12", expectedStatus: "new" },
  ]);
  const link = (await screen.findByRole("link", {
    name: "#12",
  })) as HTMLAnchorElement;
  expect(link.getAttribute("href")).toContain("report=12");
});

test("a refused original shows the server's reason and keeps the form", async () => {
  active = true;
  listed = [{ ...REPORT, id: "999", description: "Gone meanwhile" }];
  patchAnswer = () => ({
    data: null,
    error: { status: 400, value: { error: "There is no report #999" } },
  });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.click(screen.getByRole("button", { name: "Duplicate" }));
  fireEvent.click(await screen.findByRole("radio", { name: /^#999 ·/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save outcome" }));
  });
  expect(await screen.findByText("There is no report #999")).toBeTruthy();
  expect(screen.getByLabelText("Search by number or text")).toBeTruthy();
});

test("an outcome chosen on a report another admin closed meanwhile says so and keeps the report", async () => {
  active = true;
  patchAnswer = () => ({
    data: null,
    error: {
      status: 409,
      value: {
        error:
          "This report changed meanwhile. Open it again and choose the outcome.",
      },
    },
  });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Resolved" }));
  });
  expect(patches).toEqual([{ status: "resolved", expectedStatus: "new" }]);
  expect(
    await screen.findByText(
      "This report changed meanwhile. Open it again and choose the outcome.",
    ),
  ).toBeTruthy();
});

test("an outcome form opened before the read triages a New report is saved from Triaged", async () => {
  active = true;
  listed = [{ ...REPORT, description: "Never opened" }];
  let answerRead: (answer: unknown) => void = () => {};
  readAnswer = () =>
    new Promise((resolve) => {
      answerRead = resolve;
    });
  patchAnswer = savedAs("not_a_bug");
  renderInbox("/admin/bug-reports");
  fireEvent.click(await screen.findByText(/Never opened$/));
  await waitFor(() => expect(readPosts).toEqual(["42"]));
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  await act(async () => answerRead({ data: { read: true, triaged: true } }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save outcome" }));
  });
  expect(patches).toEqual([{ status: "not_a_bug", expectedStatus: "triaged" }]);
});

test("an outcome clicked before the opening's own read answers waits for it and is saved from Triaged", async () => {
  active = true;
  let answerRead: (answer: unknown) => void = () => {};
  readAnswer = () =>
    new Promise((resolve) => {
      answerRead = resolve;
    });
  patchAnswer = savedAs("resolved");
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  await waitFor(() => expect(readPosts).toEqual(["42"]));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Resolved" }));
  });
  expect(patches).toEqual([]);
  await act(async () => answerRead({ data: { read: true, triaged: true } }));
  await waitFor(() =>
    expect(patches).toEqual([
      { status: "resolved", expectedStatus: "triaged" },
    ]),
  );
});

test("a report waiting for the next version is resolved from its closed line, without reopening it", async () => {
  active = true;
  let status = "awaiting_release";
  answersById.set("42", async () => ({
    data: {
      report: {
        ...REPORT,
        server: { ...REPORT.server, status },
        admin: { ...REPORT.admin, markedVersion: "2.4.0" },
      },
      deliveries: [],
      messages: [],
    },
  }));
  patchAnswer = () => {
    status = "resolved";
    return savedAs(status)();
  };
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Fixed. Waiting for the version after 2.4.0.");
  expect(screen.getByRole("button", { name: "Reopen" })).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Resolved" }));
  });
  expect(patches).toEqual([
    { status: "resolved", expectedStatus: "awaiting_release" },
  ]);
  expect(await screen.findByText("Resolved.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Resolved" })).toBeNull();
});

test("a New report another admin's opening triaged first takes an outcome from Triaged", async () => {
  active = true;
  readAnswer = async () => ({ data: { read: true, triaged: false } });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  await waitFor(() => expect(readPosts).toEqual(["42"]));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Resolved" }));
  });
  expect(patches).toEqual([{ status: "resolved", expectedStatus: "triaged" }]);
});

test("a direct outcome that fails keeps the reply typed in another one on screen", async () => {
  active = true;
  patchAnswer = () => ({ data: null, error: { status: 503, value: {} } });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  const reply = () =>
    screen.getByLabelText(
      /^Reply to the reporter \(optional\)/,
    ) as HTMLTextAreaElement;
  fireEvent.change(reply(), { target: { value: "That is your keyboard." } });
  fireEvent.click(screen.getByRole("button", { name: "Resolved" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  });
  expect(screen.getByText("Could not save.")).toBeTruthy();
  expect(reply().value).toBe("That is your keyboard.");
});

// NOTE: fullstack-master#1117. A reply typed in one outcome was lost without a word when another click took its place.
describe("an outcome clicked with a reply typed in another", () => {
  const field = () =>
    screen.queryByLabelText(
      /^Reply to the reporter \(optional\)/,
    ) as HTMLTextAreaElement | null;
  const click = (name: string) =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name }));
    });
  const open = async (typed: string) => {
    active = true;
    renderInbox("/admin/bug-reports?report=42");
    await screen.findByText("Report #42");
    await click("Not a bug");
    fireEvent.change(field() as HTMLTextAreaElement, {
      target: { value: typed },
    });
  };

  for (const name of ["Resolved", "Accept", "Duplicate", "Not a bug"])
    test(`${name} asks first, and Keep editing leaves the reply and saves nothing`, async () => {
      await open("That is your keyboard.");
      await click(name);
      expect(screen.getByText("Discard changes?")).toBeTruthy();
      expect(patches).toEqual([]);
      await click("Keep editing");
      expect(screen.queryByText("Discard changes?")).toBeNull();
      expect(field()?.value).toBe("That is your keyboard.");
      expect(patches).toEqual([]);
    });

  test("Discard saves what was clicked, without the reply", async () => {
    patchAnswer = savedAs("resolved");
    await open("That is your keyboard.");
    await click("Resolved");
    await click("Discard");
    expect(patches).toEqual([{ status: "resolved", expectedStatus: "new" }]);
  });

  test("Discard on Duplicate opens the search, and the reply does not come back", async () => {
    await open("That is your keyboard.");
    await click("Duplicate");
    await click("Discard");
    expect(field()).toBeNull();
    expect(patches).toEqual([]);
    await click("Not a bug");
    expect(field()?.value).toBe("");
  });

  test("the other outcome with a reply keeps it and does not ask", async () => {
    await open("That is your keyboard.");
    for (const name of ["Fix in the next version", "Not a bug"]) {
      await click(name);
      expect(screen.queryByText("Discard changes?")).toBeNull();
      expect(field()?.value).toBe("That is your keyboard.");
    }
  });

  test("a New report triaged by this screen while it asks is saved from Triaged", async () => {
    let answerRead: (answer: unknown) => void = () => {};
    readAnswer = () =>
      new Promise((resolve) => {
        answerRead = resolve;
      });
    patchAnswer = savedAs("resolved");
    await open("That is your keyboard.");
    await click("Resolved");
    await act(async () => answerRead({ data: { read: true, triaged: true } }));
    await click("Discard");
    expect(patches).toEqual([
      { status: "resolved", expectedStatus: "triaged" },
    ]);
  });

  test("only spaces do not ask", async () => {
    patchAnswer = savedAs("accepted");
    await open("   ");
    await click("Accept");
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(patches).toEqual([{ status: "accepted", expectedStatus: "new" }]);
  });
});

test("Not a bug sends the message only when one was written", async () => {
  active = true;
  patchAnswer = savedAs("not_a_bug");
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  fireEvent.change(
    screen.getByLabelText(/^Reply to the reporter \(optional\)/),
    { target: { value: "That is your keyboard." } },
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save outcome" }));
  });
  expect(patches).toEqual([
    {
      status: "not_a_bug",
      message: "That is your keyboard.",
      expectedStatus: "new",
    },
  ]);
  expect(await screen.findByText("Not a bug.")).toBeTruthy();
});

test("the link of a duplicate opens its original, keeping the view", async () => {
  active = true;
  answersById.set("42", async () => ({
    data: {
      report: {
        ...REPORT,
        server: { ...REPORT.server, status: "duplicate" },
        admin: { ...REPORT.admin, duplicateOf: { id: "12", status: "new" } },
      },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  answersById.set("12", async () => ({
    data: {
      report: { ...REPORT, id: "12", description: "The original" },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  renderInbox("/admin/bug-reports?view=all&report=42");
  fireEvent.click(await screen.findByRole("link", { name: "#12" }));
  expect(await screen.findByText("Report #12")).toBeTruthy();
  await waitFor(() =>
    expect(screen.getByTestId("where").textContent).toBe("?view=all"),
  );
});

test("an outcome answered by a server from before the outcomes keeps the message and says so", async () => {
  active = true;
  // NOTE: the previous version answers 200 with the status saved and the message dropped, and its
  // admin view has no duplicateOf at all.
  const { duplicateOf: _dropped, ...previousAdmin } = REPORT.admin;
  patchAnswer = () => ({
    data: {
      report: {
        ...REPORT,
        server: { ...REPORT.server, status: "not_a_bug" },
        admin: previousAdmin,
      },
      notice: "sent",
    },
    error: null,
  });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  fireEvent.change(
    screen.getByLabelText(/^Reply to the reporter \(optional\)/),
    { target: { value: "That is your keyboard." } },
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save outcome" }));
  });
  expect(
    await screen.findByText(
      "The server did not record the whole outcome. Reload the page and check the report.",
    ),
  ).toBeTruthy();
  expect(
    (
      screen.getByLabelText(
        /^Reply to the reporter \(optional\)/,
      ) as HTMLTextAreaElement
    ).value,
  ).toBe("That is your keyboard.");
  expect(screen.queryByText("Saved. The reporter was emailed.")).toBeNull();
});

test("the link of a duplicate asks first when a note is unsaved, and opens the original only after Discard", async () => {
  active = true;
  answersById.set("42", async () => ({
    data: {
      report: {
        ...REPORT,
        server: { ...REPORT.server, status: "duplicate" },
        admin: { ...REPORT.admin, duplicateOf: { id: "12", status: "new" } },
      },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  answersById.set("12", async () => ({
    data: {
      report: { ...REPORT, id: "12", description: "The original" },
      deliveries: [],
      messages: [],
    },
    error: null,
  }));
  renderInbox("/admin/bug-reports?view=all&report=42");
  const link = await screen.findByRole("link", { name: "#12" });
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "Typed, not saved" },
  });
  fireEvent.click(link);
  expect(await screen.findByText("Discard changes?")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(screen.getByText("Report #42")).toBeTruthy();
  expect(
    (screen.getByLabelText(/^Internal note/) as HTMLTextAreaElement).value,
  ).toBe("Typed, not saved");
  fireEvent.click(screen.getByRole("link", { name: "#12" }));
  fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
  expect(await screen.findByText("Report #12")).toBeTruthy();
});

test("an issue being written stays on screen when the report gets an outcome", async () => {
  active = true;
  patchAnswer = savedAs("accepted");
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
  fireEvent.change(screen.getByLabelText(/^Title/), {
    target: { value: "Rewritten for the repo" },
  });
  patchAnswer = savedAs("not_a_bug");
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save outcome" }));
  });
  expect(await screen.findByText("Not a bug.")).toBeTruthy();
  const title = screen.getByLabelText(/^Title/) as HTMLInputElement;
  expect(title.value).toBe("Rewritten for the repo");
  fireEvent.keyDown(title, { key: "Escape" });
  expect(await screen.findByText("Discard changes?")).toBeTruthy();
});

test("an issue another admin created first keeps the text rewritten here, still unsaved", async () => {
  active = true;
  issueConflict = true;
  // NOTE: the other admin's issue exists once Create is clicked here.
  let createdElsewhere = false;
  answersById.set("42", async () => {
    const issueUrl = createdElsewhere
      ? "https://git.example.com/acme/app/issues/7"
      : null;
    return {
      data: {
        report: { ...REPORT, admin: { ...REPORT.admin, issueUrl } },
        deliveries: [],
        messages: [],
      },
      error: null,
    };
  });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.click(await screen.findByText("Write the issue"));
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
  fireEvent.change(
    screen.getAllByDisplayValue("Export hangs")[0] as HTMLInputElement,
    { target: { value: "Rewritten for the repo" } },
  );
  fireEvent.click(
    screen.getByLabelText(
      "I reviewed this text and it carries no personal data of the reporter.",
    ),
  );
  const create = screen.getByText("Create issue").closest("button");
  await waitFor(() => expect(create?.disabled).toBe(false));
  createdElsewhere = true;
  await act(async () => {
    fireEvent.click(create as HTMLButtonElement);
  });
  await waitFor(() =>
    expect(
      (screen.getByLabelText("Issue link") as HTMLInputElement).value,
    ).toBe("https://git.example.com/acme/app/issues/7"),
  );
  fireEvent.keyDown(screen.getByLabelText("Issue link"), { key: "Escape" });
  expect(await screen.findByText("Discard changes?")).toBeTruthy();
});

test("a message typed into an outcome stays on screen when the report comes back closed by another admin", async () => {
  active = true;
  patchAnswer = savedAs("resolved", { internalNote: "Seen" });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "Seen" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  fireEvent.change(
    screen.getByLabelText(/^Reply to the reporter \(optional\)/),
    { target: { value: "That is your keyboard." } },
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  expect(
    await screen.findByText(
      "Another operator closed this report meanwhile. Copy what you wrote before you leave.",
    ),
  ).toBeTruthy();
  expect(
    (
      screen.getByLabelText(
        /^Reply to the reporter \(optional\)/,
      ) as HTMLTextAreaElement
    ).value,
  ).toBe("That is your keyboard.");
  expect(screen.queryByRole("button", { name: "Reopen" })).toBeNull();
  expect(
    (screen.getByRole("button", { name: "Resolved" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
  expect(await screen.findByRole("button", { name: "Reopen" })).toBeTruthy();
});

test("an outcome form is saved with the status it opened on, not one another admin gave meanwhile", async () => {
  active = true;
  patchAnswer = savedAs("accepted", { internalNote: "Seen" });
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  fireEvent.change(screen.getByLabelText(/^Internal note/), {
    target: { value: "Seen" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull(),
  );
  patches.length = 0;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save outcome" }));
  });
  expect(patches).toEqual([{ status: "not_a_bug", expectedStatus: "new" }]);
});

test("the inbox opens on Open, keeps All and New replies in the address, and shows New replies only when there are some", async () => {
  active = true;
  listed = [
    { ...REPORT, id: "1", description: "Waiting" },
    {
      ...REPORT,
      id: "2",
      description: "Done",
      server: { ...REPORT.server, status: "resolved" },
    },
  ];
  listedCounts = {
    new: 1,
    triaged: 0,
    accepted: 0,
    duplicate: 0,
    not_a_bug: 0,
    awaiting_release: 0,
    resolved: 1,
  };
  renderInbox("/admin/bug-reports");
  expect(await screen.findByText(/Waiting$/)).toBeTruthy();
  expect(screen.queryByText(/Done$/)).toBeNull();
  expect(listRequests.at(-1)).toMatchObject({ open: "true" });
  const group = screen.getByRole("group", { name: "Show" });
  expect(
    within(group).queryByRole("button", { name: /New replies/ }),
  ).toBeNull();
  const open = within(group).getByRole("button", { name: /^Open/ });
  expect(open.getAttribute("aria-pressed")).toBe("true");
  await waitFor(() => expect(open.textContent).toContain("1"));
  fireEvent.click(within(group).getByRole("button", { name: /^All/ }));
  expect(await screen.findByText(/Done$/)).toBeTruthy();
  expect(screen.getByTestId("where").textContent).toBe("?view=all");
  expect(listRequests.at(-1)?.open).toBeUndefined();
});

test("New replies shows while some report has one, and keeps its view in the address", async () => {
  active = true;
  summaryNewReplies = 2;
  renderInbox("/admin/bug-reports");
  const group = await screen.findByRole("group", { name: "Show" });
  const chip = await within(group).findByRole("button", {
    name: /New replies/,
  });
  await waitFor(() => expect(chip.textContent).toContain("2"));
  fireEvent.click(chip);
  await waitFor(() =>
    expect(screen.getByTestId("where").textContent).toBe("?view=new-replies"),
  );
  await waitFor(() =>
    expect(listRequests.at(-1)).toMatchObject({ newReply: "true" }),
  );
});

test("the view of new replies goes back to Open once none is left", async () => {
  active = true;
  resetAdminBugReportSummary();
  summaryNewReplies = 0;
  renderInbox("/admin/bug-reports?view=new-replies");
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(""));
  const group = screen.getByRole("group", { name: "Show" });
  expect(
    within(group).queryByRole("button", { name: /New replies/ }),
  ).toBeNull();
  await waitFor(() =>
    expect(listRequests.at(-1)).toMatchObject({ open: "true" }),
  );
});

test("each outcome says what the reporter is told, behind the help and once chosen", async () => {
  active = true;
  renderInbox("/admin/bug-reports?report=42");
  await screen.findByText("Report #42");
  const effect = "Tells the reporter, with your reply if you write one.";
  expect(screen.queryByText(effect)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  expect(screen.getByText(effect)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Not a bug" }));
  fireEvent.click(screen.getByRole("button", { name: /Show help: Outcome/ }));
  expect(await screen.findByText(effect)).toBeTruthy();
  expect(
    screen.getByText(
      "Tells the reporter, and the reporters of its duplicates.",
    ),
  ).toBeTruthy();
});

// NOTE: #1378. A notice clicked while a report is open leads to the same page, whose modal is open.
function openWithNotices(first: string) {
  active = true;
  let go: (id: string) => void = () => {};
  function Notice() {
    const navigate = useNavigate();
    go = (id) => navigate(`/admin/bug-reports?report=${id}`);
    return null;
  }
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={[`/admin/bug-reports?report=${first}`]}>
        <AdminBugReportsPage />
        <Notice />
        <Where />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  return (id: string) => act(async () => go(id));
}

const said = (id: string, body: string, minute = 1, role = "reporter") => ({
  id,
  role,
  author: { id: "1", email: "ana@example.com", name: null },
  body,
  attachments: [],
  createdAt: `2026-11-06T13:0${minute}:00.000Z`,
});

const serve = (
  id: string,
  own: { status?: string; note?: string; issueUrl?: string } = {},
  messages: unknown[] = [said(`9${id}`, `Message ${id}`)],
) => {
  const report = {
    ...REPORT,
    id,
    description: `Text ${id}`,
    server: { ...REPORT.server, status: own.status ?? "new" },
    activity: { ...REPORT.activity, messages: messages.length, newReply: true },
    admin: {
      ...REPORT.admin,
      internalNote: own.note ?? null,
      issueUrl: own.issueUrl ?? null,
    },
  };
  answersById.set(id, async () => ({
    data: { report: { ...report }, deliveries: [], messages: [...messages] },
    error: null,
  }));
  return report;
};

const field = (label: string | RegExp) =>
  screen.getByLabelText(label) as HTMLInputElement;
// NOTE: fazer-ai/projects#1103. The status has no field: only an accepted report offers no Accept.
const offersAccept = () => screen.queryByText("Accept") !== null;
const replyBox = () => field("Reply to the reporter");
const write = (body: string) =>
  fireEvent.change(replyBox(), { target: { value: body } });
const send = () =>
  act(async () => {
    fireEvent.click(screen.getByText("Send to the reporter"));
  });
const stored = (body: string) => async () => ({
  data: { message: said("500", body, 5, "admin"), notice: "sent" },
  error: null,
});

test("a notice about another report opens it whole over the one on screen, and the reply goes to it", async () => {
  serve("42", { note: "Note 42" });
  serve("43", {
    status: "accepted",
    note: "Note 43",
    issueUrl: "https://git.example.com/acme/app/issues/43",
  });
  const notice = openWithNotices("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();

  await notice("43");
  expect(await screen.findByText("Message 43")).toBeTruthy();
  expect(screen.getByText("Report #43")).toBeTruthy();
  expect(screen.queryByText("Message 42")).toBeNull();
  expect([
    field(/^Internal note/).value,
    offersAccept(),
    field("Issue link").value,
  ]).toEqual(["Note 43", false, "https://git.example.com/acme/app/issues/43"]);

  write("For 43");
  await send();
  expect(replyPosts).toEqual(["43: For 43"]);
});

test("a reply being written stays with its report when another one's notice is clicked, and goes to nobody else", async () => {
  serve("42");
  serve("43");
  const notice = openWithNotices("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
  write("Only for 42");

  await notice("43");
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(""));
  expect(screen.getByText("Report #42")).toBeTruthy();
  expect(screen.getByText("Message 42")).toBeTruthy();
  expect(screen.queryByText("Message 43")).toBeNull();
  expect(replyBox().value).toBe("Only for 42");

  // NOTE: back to the first report through its own notice: the draft is where it was left.
  await notice("42");
  expect(replyBox().value).toBe("Only for 42");

  await send();
  expect(replyPosts).toEqual(["42: Only for 42"]);
});

test("once the reply is sent the other report's notice opens it, and the text is in neither box", async () => {
  serve("42");
  serve("43");
  const notice = openWithNotices("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
  replyAnswer = stored("Only for 42");
  write("Only for 42");
  await send();
  await waitFor(() => expect(replyBox().value).toBe(""));
  await notice("43");
  expect(await screen.findByText("Message 43")).toBeTruthy();
  expect(replyBox().value).toBe("");
  await notice("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
  expect(replyBox().value).toBe("");
});

for (const [what, label] of [
  ["note", /^Internal note/],
  ["triage", "Issue link"],
] as const) {
  test(`an unsaved ${what} keeps the open report on screen when another one's notice is clicked`, async () => {
    serve("42");
    serve("43");
    const notice = openWithNotices("42");
    expect(await screen.findByText("Message 42")).toBeTruthy();
    const input = field(label);
    fireEvent.change(input, { target: { value: "Edited" } });
    await notice("43");
    expect(screen.getByText("Report #42")).toBeTruthy();
    expect(field(label).value).toBe("Edited");

    // NOTE: undone by hand, so nothing is unsaved any more.
    fireEvent.change(input, { target: { value: "" } });
    await notice("43");
    expect(await screen.findByText("Message 43")).toBeTruthy();
  });
}

const replyHeld = () => {
  let settle: (answer: unknown) => void = () => {};
  replyAnswer = () =>
    new Promise((resolve) => {
      settle = resolve;
    });
  return (answer: unknown) => act(async () => settle(answer));
};

test("a reply on its way when another report's notice is clicked, and then refused, is still in its own box", async () => {
  serve("42");
  serve("43");
  const notice = openWithNotices("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
  const settle = replyHeld();
  write("On its way");
  await send();
  await notice("43");
  expect(screen.getByText("Report #42")).toBeTruthy();
  await settle({ data: null, error: { status: 503 } });
  expect(screen.getByText("Report #42")).toBeTruthy();
  expect(replyBox().value).toBe("On its way");
});

test("a reply on its way when another report's notice is clicked lands in its own conversation", async () => {
  serve("42");
  serve("43");
  const notice = openWithNotices("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
  const settle = replyHeld();
  write("On its way");
  await send();
  await notice("43");
  expect(screen.getByText("Report #42")).toBeTruthy();
  serve("42", {}, [
    said("942", "Message 42"),
    said("500", "On its way", 5, "admin"),
  ]);
  await settle(await stored("On its way")());
  expect(await screen.findByText("On its way")).toBeTruthy();
  expect(replyBox().value).toBe("");
  expect(replyPosts).toEqual(["42: On its way"]);

  await notice("43");
  expect(await screen.findByText("Message 43")).toBeTruthy();
  expect(screen.queryByText("On its way")).toBeNull();
});

const form = () => [
  field(/^Internal note/).value,
  offersAccept(),
  field(/^Internal note/).closest("fieldset")?.disabled,
];
const patchHeld = () => {
  let settle: (answer: unknown) => void = () => {};
  patchAnswer = () =>
    new Promise((resolve) => {
      settle = resolve;
    });
  return (answer: unknown) => act(async () => settle(answer));
};

// NOTE: nothing is unsaved while the outcome is in flight, so the notice is followed.
test("an outcome that answers after another report's notice never fills that report's form, and moves its own row", async () => {
  const first = serve("42", { note: "Note 42" });
  listed = [first];
  serve("43", { status: "accepted", note: "Note 43" });
  const notice = openWithNotices("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
  const settle = patchHeld();
  fireEvent.click(screen.getByText("Accept"));
  await waitFor(() => expect(patches).toHaveLength(1));
  await notice("43");
  expect(await screen.findByText("Message 43")).toBeTruthy();
  expect(form()).toEqual(["Note 43", false, false]);
  const saved = { ...first, server: { ...first.server, status: "accepted" } };
  listed = [saved];
  await settle({ data: { report: saved }, error: null });
  expect(form()).toEqual(["Note 43", false, false]);
  await waitFor(() =>
    expect(
      screen.getByText(/Text 42$/).closest("button")?.textContent,
    ).toContain("accepted"),
  );
});

test("what a failed save said stays with its report when another one's notice is clicked", async () => {
  serve("42");
  serve("43");
  const notice = openWithNotices("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
  patchAnswer = () => ({ data: null, error: { status: 503, value: {} } });
  const note = field(/^Internal note/);
  fireEvent.change(note, { target: { value: "Edited" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  expect(screen.getByText("Could not save.")).toBeTruthy();
  fireEvent.change(note, { target: { value: "" } });
  await notice("43");
  expect(await screen.findByText("Message 43")).toBeTruthy();
  expect(screen.queryByText("Could not save.")).toBeNull();
});

test("a notice about the report already open brings the new message, which counts as read, and says a failed link over it", async () => {
  const messages = [said("101", "First")];
  serve("42", {}, messages);
  const notice = openWithNotices("42");
  expect(await screen.findByText("First")).toBeTruthy();
  await waitFor(() => expect(readPosts).toEqual(["42"]));
  write("Half written");

  messages.push(said("102", "News", 2));
  await notice("42");
  expect(await screen.findByText("News")).toBeTruthy();
  await waitFor(() => expect(readPosts).toEqual(["42", "42"]));
  expect(replyBox().value).toBe("Half written");

  const fine = answersById.get("42") as () => Promise<unknown>;
  answersById.set("42", async () => ({ data: null, error: { status: 503 } }));
  await notice("42");
  expect(await screen.findByText("Could not open report #42.")).toBeTruthy();
  expect(screen.queryByText("Retry")).toBeNull();
  expect(screen.getByTestId("where").textContent).toBe("");
  expect(screen.getByText("News")).toBeTruthy();

  answersById.set("42", fine);
  messages.push(said("103", "More news", 3));
  await notice("42");
  expect(await screen.findByText("More news")).toBeTruthy();
  expect(replyBox().value).toBe("Half written");
});

test("a reply started while the notice's report loads keeps the open report on screen", async () => {
  serve("42");
  serve("43");
  const notice = openWithNotices("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
  const loaded = answersById.get("43") as () => Promise<unknown>;
  let settle: () => void = () => {};
  answersById.set(
    "43",
    () =>
      new Promise((resolve) => {
        settle = () => resolve(loaded());
      }),
  );
  await notice("43");
  write("Half written");
  await act(async () => settle());
  await waitFor(() => expect(screen.getByTestId("where").textContent).toBe(""));
  expect(screen.getByText("Report #42")).toBeTruthy();
  expect(replyBox().value).toBe("Half written");
});

// NOTE: #1378. A failed link stays in the address, and the notice that follows leads to that same one.
test("a notice for the report whose link had failed is read again", async () => {
  answersById.set("42", async () => ({ data: null, error: { status: 503 } }));
  const notice = openWithNotices("42");
  expect(await screen.findByText("Could not open report #42.")).toBeTruthy();
  serve("42");
  await notice("42");
  expect(await screen.findByText("Message 42")).toBeTruthy();
});

// NOTE: #1378. The title follows the modal's payload at once, so the body has to change in the same
// paint. The observer reads the page after each commit, which `act` would hide.
test("the report a notice opens never shows its title over the previous one", async () => {
  serve("42", { note: "Note 42" });
  serve("43", { note: "Note 43" });
  active = true;
  let go: () => void = () => {};
  function Notice() {
    const navigate = useNavigate();
    go = () => navigate("/admin/bug-reports?report=43");
    return null;
  }
  render(
    <ToastProvider>
      <MemoryRouter initialEntries={["/admin/bug-reports?report=42"]}>
        <AdminBugReportsPage />
        <Notice />
      </MemoryRouter>
    </ToastProvider>,
    { wrapper: i18nWrapper() },
  );
  expect(await screen.findByText("Message 42")).toBeTruthy();
  const seen: string[] = [];
  const observer = new MutationObserver(() => {
    const text = document.body.textContent ?? "";
    if (!text.includes("Report #43")) return;
    const mixed =
      /Text 42|Message 42/.test(text) ||
      field(/^Internal note/).value === "Note 42";
    seen.push(mixed ? "mixed" : "whole");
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
    go();
    const deadline = Date.now() + 3000;
    while (!screen.queryByText("Message 43") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = before;
    observer.disconnect();
  }
  expect(screen.getByText("Message 43")).toBeTruthy();
  expect(seen).toContain("whole");
  expect(seen).not.toContain("mixed");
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
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  await act(async () => {
    answerDetail({
      data: {
        report: {
          ...REPORT,
          id: "7",
          server: { ...REPORT.server, status: "triaged" },
          admin: {
            ...REPORT.admin,
            issueUrl: "https://git.example.com/6",
            updatedAt: "2026-11-06T12:01:00.000Z",
          },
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
            issueUrl: "https://git.example.com/7",
            updatedAt: "2026-11-06T12:05:00.000Z",
          },
        },
        notice: null,
      },
      error: null,
    });
  });
  expect(await screen.findByText("Resolved.")).toBeTruthy();
  // NOTE: and the untouched link, which the read had brought, follows the save too.
  expect(field("Issue link").value).toBe("https://git.example.com/7");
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
