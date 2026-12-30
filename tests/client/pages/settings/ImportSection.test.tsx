/// <reference lib="dom" />

import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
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
import en from "@/client/locales/en.json";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { createTestI18n, i18nWrapper } from "@/tests/utils/i18n";
import { stubModule } from "@/tests/utils/stub-module";
import { findToast } from "../../utils/toasts";

// NOTE: fazer-ai/projects#976. Settings → Export and import, the import: the review with its people
// (matched by e-mail, mapped by hand, invited), "Importar", "Retomar" on a run that failed after
// writing, the undo's confirmation with what it removes and what the destination added, and a member
// seeing only the import of their own Pessoal.

type Run = Record<string, unknown> & { id: string; status: string };

const plan = {
  source: "projects",
  restore: false,
  personal: null,
  files: {
    count: 2,
    bytes: 2048,
    usedBytes: "0",
    allowedBytes: null,
    fits: true,
  },
  people: [
    {
      sourceId: "p1",
      name: "Ana Exemplo",
      email: "ana@example.com",
      kind: "HUMAN",
      userId: "7",
      matchedBy: "email",
    },
    {
      sourceId: "p2",
      name: "Bruno Fora",
      email: "bruno@example.com",
      kind: "HUMAN",
      userId: null,
      matchedBy: null,
    },
  ],
  counts: { tasks: 3, projects: 1, comments: 2 },
  viewsSkipped: [],
  losses: [
    { kind: "attachment_missing", sourceRef: "a1", detail: "x" },
    { kind: "something_new", sourceRef: "z", detail: "y" },
  ],
  refused: null,
};

const run = (over: Partial<Run> = {}): Run => ({
  id: "5",
  status: "REVIEW",
  source: "projects",
  scope: "organization",
  withoutFiles: false,
  requestedById: "1",
  error: null,
  plan,
  report: null,
  createdAt: "2026-11-25T10:00:00.000Z",
  appliedAt: null,
  finishedAt: null,
  undo: null,
  resumable: false,
  ...over,
});

let role = "owner";
let openInvites: Array<{ email: string; expired: boolean }> = [];
let membersDown = false;
let listed: Run[] = [];
// NOTE: a list read held until the test lets it answer.
let listHold: Promise<void> | null = null;
let invitesDown = false;
// NOTE: a members read held until the test answers it, with the members it had then.
let membersHold: Promise<void> | null = null;
const mockMap = mock(
  async (_id: string, people: Record<string, string | null>) =>
    run({
      plan: {
        ...plan,
        people: plan.people.map((p) =>
          p.sourceId in people
            ? { ...p, userId: people[p.sourceId], matchedBy: "hand" }
            : p,
        ),
      },
    }),
);
// NOTE: a run read alone is the listed one, with the rows written so far while it applies.
const mockRead = mock(async (id: string) => {
  const found =
    listed.find((item) => item.id === id) ?? run({ id, status: "APPLYING" });
  return {
    ...found,
    progress: found.status === "APPLYING" ? { written: 4 } : null,
  };
});
const mockApply = mock(
  async (_id: string, _key: string, _parentId?: string | null) =>
    run({ status: "APPLYING" }),
);
const mockUndo = mock(
  async (_id: string, _key: string, _seenFinishedAt?: string | null) =>
    run({
      status: "DONE",
      undo: { requestedAt: "x", paused: null, removed: {}, left: {} },
    }),
);
const mockUpload = mock(
  async (
    _file: File,
    _options: { withoutFiles: boolean },
    onRun: (run: Run) => void,
  ) => {
    onRun(run({ id: "9", status: "UPLOADING", plan: null }));
    return run({ id: "9" });
  },
);
const mockInvite = mock(async (_body: { email: string; role: string }) => ({
  data: {
    invite: { id: "1", email: "bruno@example.com" },
    delivery: "disabled",
    link: "http://localhost/convite/abc",
  },
  error: null,
}));

await stubModule("@/client/lib/imports", {
  listImports: async () => {
    if (listHold) await listHold;
    return listed;
  },
  readImport: mockRead,
  uploadImport: mockUpload,
  mapPeople: mockMap,
  applyImport: mockApply,
  cancelImport: async () => run({ status: "CANCELED" }),
  previewUndo: async (id: string) => ({
    run: listed.find((item) => item.id === id) ?? run({ status: "DONE" }),
    items: { task: 3, project: 1, comment: 2 },
    added: {
      tasks: [{ id: "12", title: "Nova aqui" }],
      moreTasks: false,
      comments: 1,
      commentList: [
        { on: "task", id: "12", title: "Nova aqui", excerpt: "Vi agora" },
      ],
      moreComments: false,
      reactions: 2,
    },
  }),
  undoImport: mockUndo,
});
await stubModule("@/client/lib/api", {
  api: {
    api: {
      v1: {
        organization: {
          members: {
            // NOTE: a held read answers with the members as they were before Bia joined.
            get: async () => {
              const held = membersHold;
              if (held) {
                membersHold = null;
                await held;
              }
              if (membersDown)
                return { data: null, error: { status: 503, value: null } };
              const all = [
                { id: "7", handle: "ana", name: "Ana", deactivated: false },
                { id: "8", handle: "bia", name: "Bia", deactivated: false },
              ];
              return {
                data: { data: held ? all.slice(0, 1) : all },
                error: null,
              };
            },
          },
          invites: {
            get: async () =>
              invitesDown
                ? { data: null, error: { status: 503, value: null } }
                : { data: { data: openInvites }, error: null },
            post: mockInvite,
          },
        },
      },
    },
  },
});
await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ organizationRole: role, user: { id: "1" } }),
});
const mockInvalidate = mock(async () => {});
await stubModule("@/client/contexts/TasksLiveContext", {
  useLiveHold: () => () => 0,
  useTasksLive: () => ({ invalidate: mockInvalidate }),
});

// NOTE: the sidebar's tree, which the review's parent select lists: two shared projects, one under the
// other, an Inbox and a merged one, which it leaves out.
await stubModule("@/client/contexts/ProjectTreeContext", {
  useOptionalProjectTree: () => ({
    nodes: [
      {
        id: "1",
        parentId: null,
        kind: "PERSONAL",
        sortOrder: 0,
        title: "Pessoal",
        merged: false,
      },
      {
        id: "2",
        parentId: null,
        kind: "STANDARD",
        sortOrder: 1024,
        title: "Clientes",
        merged: false,
      },
      {
        id: "3",
        parentId: "2",
        kind: "STANDARD",
        sortOrder: 1024,
        title: "Acme",
        merged: false,
      },
      {
        id: "4",
        parentId: null,
        kind: "STANDARD",
        sortOrder: 2048,
        title: "Antigo",
        merged: true,
      },
    ],
  }),
});

const { ToastProvider } = await import("@/client/components/Toast");
const { ApiError } = await import("@/client/lib/tasks");

const { ImportSection } = await import("@/client/pages/settings/ImportSection");

function renderSection(props: { filesOff?: boolean } = {}) {
  return render(
    <TooltipProvider>
      <ToastProvider>
        <ImportSection {...props} />
      </ToastProvider>
    </TooltipProvider>,
    {
      wrapper: i18nWrapper(createTestI18n("en", { en: { translation: en } })),
    },
  );
}

beforeEach(() => {
  role = "owner";
  openInvites = [];
  membersDown = false;
  listed = [];
  listHold = null;
  invitesDown = false;
  membersHold = null;
  for (const m of [
    mockMap,
    mockApply,
    mockUndo,
    mockUpload,
    mockInvite,
    mockRead,
  ])
    m.mockClear();
});

afterEach(() => cleanup());

test("the review shows each person by how they match, maps one by hand, invites one, and imports", async () => {
  listed = [run()];
  renderSection();
  await screen.findByText("Review before importing");
  expect(screen.getByText("Matched by e-mail")).toBeTruthy();
  expect(screen.getAllByText("No match").length).toBeGreaterThan(0);
  expect(screen.getByText("Tasks: 3")).toBeTruthy();
  // NOTE: the losses in words, a kind the screen does not know counted under the generic line.
  expect(
    screen.getByText("Attachments that came without their file: 1"),
  ).toBeTruthy();
  expect(
    screen.getByText("Other rows that do not come in as they were: 1"),
  ).toBeTruthy();
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Member here for Bruno Fora"), {
      target: { value: "8" },
    });
  });
  expect(mockMap).toHaveBeenCalledWith("5", { p2: "8" });
  expect(await screen.findByText("Mapped by hand")).toBeTruthy();
});

test("an unmatched person is invited from the review, and the link shows when no mail goes out", async () => {
  listed = [run()];
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));
  });
  expect(mockInvite).toHaveBeenCalledWith({
    email: "bruno@example.com",
    role: "member",
  });
  expect(screen.getByText("http://localhost/convite/abc")).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  });
  expect(mockMap).toHaveBeenCalledWith("5", {});
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
  });
  expect(mockApply).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("Importing")).toBeTruthy();
});

test("attachments that do not fit hold the import back, and say how to go on", async () => {
  listed = [run({ plan: { ...plan, files: { ...plan.files, fits: false } } })];
  renderSection();
  await screen.findByText("Review before importing");
  expect(screen.getByRole("alert").textContent).toContain(
    "Import without attachments",
  );
  expect(
    (screen.getByRole("button", { name: "Import" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

test("a run that failed after writing offers Resume and Undo, and the undo lists what it removes", async () => {
  listed = [
    run({
      status: "FAILED",
      appliedAt: "2026-11-25T10:01:00.000Z",
      error: "import_failed",
      resumable: true,
      report: { created: { tasks: 2 }, skipped: {}, losses: [] },
    }),
  ];
  renderSection();
  const resumeButton = await screen.findByRole("button", { name: "Resume" });
  await act(async () => {
    fireEvent.click(resumeButton);
  });
  expect(mockApply).toHaveBeenCalledTimes(1);
  listed = [run({ status: "DONE", report: { created: { tasks: 3 } } })];
  cleanup();
  renderSection();
  const undoButton = await screen.findByRole("button", {
    name: "Undo import",
  });
  await act(async () => {
    fireEvent.click(undoButton);
  });
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText("Tasks moved to the trash for 30 days: 3");
  expect(within(dialog).getByText("Projects removed for good: 1")).toBeTruthy();
  expect(within(dialog).getByText("#12 Nova aqui")).toBeTruthy();
  expect(
    within(dialog).getByText(
      "Comments added here to imported tasks and projects: 1",
    ),
  ).toBeTruthy();
  expect(within(dialog).getByText("On #12 Nova aqui: “Vi agora”")).toBeTruthy();
  // NOTE: the confirmation is an opening line, the counts, what was added since and one line on what
  // comes back; the caveats live in the docs and the report (fazer-ai/projects#976).
  expect(
    within(dialog).getByText(
      "Confirming removes what the import brought in and anything added to those items afterward.",
    ),
  ).toBeTruthy();
  expect(
    within(dialog).getByText(
      "You can restore tasks from the trash for 30 days and attachments for 7 days, but projects, imported comments, and saved views are removed for good.",
    ),
  ).toBeTruthy();
  expect(within(dialog).queryByText(/highest possible counts/)).toBeNull();
  expect(
    within(dialog).getByText(
      "Reactions removed for good with their comments: 2",
    ),
  ).toBeTruthy();
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Undo import" }),
    );
  });
  expect(mockUndo).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("Undoing")).toBeTruthy();
});

test("a member sees only the import into their own Pessoal, with no invite", async () => {
  role = "member";
  listed = [
    run({
      scope: "personal",
      plan: { ...plan, personal: { recipientId: "1", exporter: true } },
    }),
  ];
  renderSection();
  expect(await screen.findByText("Import into your Pessoal")).toBeTruthy();
  await screen.findByText("Review before importing");
  expect(screen.queryByRole("button", { name: "Invite" })).toBeNull();
  expect(
    screen.getByText("Destination: your Pessoal in this organization."),
  ).toBeTruthy();
});

test("a file is sent and its run shows up as soon as it exists", async () => {
  renderSection();
  expectEmptyState(await screen.findByText("No imports yet"));
  const file = new File(["zip"], "export.zip", { type: "application/zip" });
  fireEvent.change(screen.getByLabelText("Exported zip"), {
    target: { files: [file] },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send file" }));
  });
  expect(mockUpload).toHaveBeenCalledTimes(1);
  expect(mockUpload.mock.calls[0]?.[1]).toEqual({ withoutFiles: false });
  expect(await screen.findByText("Review before importing")).toBeTruthy();
});

test("Import waits for a mapping being saved, so the apply never takes the plan before it", async () => {
  listed = [run()];
  let release: (value: Run) => void = () => {};
  mockMap.mockImplementationOnce(
    () => new Promise<Run>((resolve) => (release = resolve)) as never,
  );
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Member here for Bruno Fora"), {
      target: { value: "8" },
    });
  });
  expect(
    (screen.getByRole("button", { name: "Import" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await act(async () => release(run()));
  expect(
    (screen.getByRole("button", { name: "Import" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
});

test("a run stuck reading its file can be cancelled", async () => {
  listed = [run({ status: "PARSING", plan: null })];
  renderSection();
  expect(
    await screen.findByRole("button", { name: "Cancel import" }),
  ).toBeTruthy();
});

test("an address with an open invite is not invited again, which would replace it", async () => {
  openInvites = [{ email: "Bruno@example.com", expired: false }];
  listed = [run()];
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));
  });
  expect(mockInvite).not.toHaveBeenCalled();
  expect(await screen.findByText(/already has an open invite/)).toBeTruthy();
});

test("a file that could not be read says so, and offers neither resume nor undo", async () => {
  listed = [run({ status: "FAILED", error: "import_failed", plan: null })];
  renderSection();
  expect(
    await screen.findByText(
      "The file could not be read, and nothing was written. Send a valid export of fazer.ai projects.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Undo import" })).toBeNull();
});

test("a person matched to a member the list does not have yet is never shown as No match", async () => {
  listed = [
    run({
      plan: {
        ...plan,
        people: [{ ...plan.people[0], userId: "99", matchedBy: "email" }],
      },
    }),
  ];
  renderSection();
  const select = (await screen.findByLabelText(
    "Member here for Ana Exemplo",
  )) as HTMLSelectElement;
  expect(select.value).toBe("99");
  expect(screen.getByText("A member here (#99)")).toBeTruthy();
});

test("Check again waits for a mapping being saved", async () => {
  listed = [run()];
  let release: (value: Run) => void = () => {};
  mockMap.mockImplementationOnce(
    () => new Promise<Run>((resolve) => (release = resolve)) as never,
  );
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Member here for Bruno Fora"), {
      target: { value: "8" },
    });
  });
  expect(
    (screen.getByRole("button", { name: "Check again" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await act(async () => release(run()));
});

test("a run back in review says why, a person mapped to nobody by hand is not offered an invite, and a server with no files says so", async () => {
  listed = [
    run({
      error: "mapping_stale",
      plan: {
        ...plan,
        people: [
          plan.people[0],
          { ...plan.people[1], userId: null, matchedBy: "hand" },
        ],
      },
    }),
  ];
  renderSection({ filesOff: true });
  expect(
    await screen.findByText(
      "A person the review mapped is no longer a member. Map the people again.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Invite" })).toBeNull();
  expect(
    screen.getByText(
      "This server stores no files, so the 2 attachments stay out.",
    ),
  ).toBeTruthy();
});

test("members that could not be read are said so, with a retry, and a restore says what it changes", async () => {
  membersDown = true;
  listed = [run({ plan: { ...plan, restore: true } })];
  renderSection();
  expect(
    await screen.findByText(
      "The members of this organization could not be loaded, so nobody can be picked yet.",
    ),
  ).toBeTruthy();
  expect(screen.getByText(/comes in as a restore/)).toBeTruthy();
  membersDown = false;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  });
  expect(
    screen.queryByText(
      "The members of this organization could not be loaded, so nobody can be picked yet.",
    ),
  ).toBeNull();
});

// NOTE: fazer-ai/projects#1313. The list's next read is 3 s away, and the views are read again by an effect
// that runs after "Imported" is on screen. Waiting for the text alone could check the count before the effect
// ran, on a busy machine. Here the read's timer is fired by hand, inside `act`, which ends with the effects run.
test("an apply that ends reads the live views again once, the sidebar's tree among them", async () => {
  jest.useFakeTimers();
  try {
    mockInvalidate.mockClear();
    listed = [run({ status: "APPLYING" })];
    await act(async () => {
      renderSection();
    });
    expect(screen.getByText(/rows written so far/)).toBeTruthy();
    expect(mockInvalidate).not.toHaveBeenCalled();
    listed = [run({ status: "DONE", report: { created: { tasks: 3 } } })];
    await act(async () => {
      jest.advanceTimersByTime(3000);
    });
    expect(screen.getByText("Imported")).toBeTruthy();
    expect(mockInvalidate).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

test("a mapping save that failed reads the run again, so the review shows what the apply would take", async () => {
  listed = [run()];
  mockMap.mockImplementationOnce(async () => {
    throw new Error("lost");
  });
  mockRead.mockImplementationOnce(
    async () =>
      ({
        ...run({
          plan: {
            ...plan,
            people: [
              plan.people[0],
              { ...plan.people[1], userId: "8", matchedBy: "hand" },
            ],
          },
        }),
        progress: null,
      }) as never,
  );
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Member here for Bruno Fora"), {
      target: { value: "8" },
    });
  });
  expect(mockRead).toHaveBeenCalledWith("5");
  expect(await screen.findByText("Mapped by hand")).toBeTruthy();
});

test("a run seen in review and then done, applied elsewhere, still refreshes the live views", async () => {
  mockInvalidate.mockClear();
  listed = [run()];
  renderSection();
  await screen.findByText("Review before importing");
  // NOTE: another tab applied it: this tab's Import is refused, and the list read after says done.
  listed = [run({ status: "DONE", report: { created: { tasks: 3 } } })];
  mockApply.mockImplementationOnce(async () => {
    throw new Error("not_in_review");
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
  });
  expect(await screen.findByText("Imported")).toBeTruthy();
  expect(mockInvalidate).toHaveBeenCalledTimes(1);
});

test("a plan from before the files were counted still renders its review", async () => {
  const { files: _files, ...old } = plan;
  listed = [run({ plan: old })];
  renderSection();
  expect(await screen.findByText("Review before importing")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "Import" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
});

test("a mapping save of unknown outcome holds Import until the run is read again", async () => {
  listed = [run()];
  mockMap.mockImplementationOnce(async () => {
    throw new Error("lost");
  });
  mockRead.mockImplementationOnce(async () => {
    throw new Error("still lost");
  });
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Member here for Bruno Fora"), {
      target: { value: "8" },
    });
  });
  expect(
    (screen.getByRole("button", { name: "Import" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

test("an empty file is not sent", async () => {
  renderSection();
  await screen.findByText("No imports yet");
  fireEvent.change(screen.getByLabelText("Exported zip"), {
    target: { files: [new File([], "vazio.zip", { type: "application/zip" })] },
  });
  expect(
    (screen.getByRole("button", { name: "Send file" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

test("a plan from before the mapping by hand reads a matched person as matched by e-mail, and the undo names its run", async () => {
  const legacy = plan.people.map(({ matchedBy: _m, ...person }) => person);
  listed = [run({ plan: { ...plan, people: legacy } })];
  renderSection();
  await screen.findByText("Review before importing");
  expect(screen.getByText("Matched by e-mail")).toBeTruthy();
  expect(screen.queryByText("Mapped by hand")).toBeNull();
  expect(screen.getAllByRole("button", { name: "Invite" }).length).toBe(1);
  cleanup();
  listed = [run({ status: "DONE", report: { created: { tasks: 3 } } })];
  renderSection();
  const undoButton = await screen.findByRole("button", { name: "Undo import" });
  await act(async () => {
    fireEvent.click(undoButton);
  });
  expect(
    await screen.findByRole("dialog", { name: "Undo import #5?" }),
  ).toBeTruthy();
});

test("an owner made a member while the page is open stops seeing the organization's runs, and the cancel of a review says the invites stay", async () => {
  listed = [run()];
  const view = renderSection();
  await screen.findByText("Review before importing");
  const cancelButton = screen.getByRole("button", { name: "Cancel import" });
  await act(async () => {
    fireEvent.click(cancelButton);
  });
  expect(
    await screen.findByText(/Invites already sent stay open/),
  ).toBeTruthy();
  // NOTE: only the import's own copy goes: a server export or a CLI file it read from stays (Codex r13).
  expect(
    screen.getByText(/The import's own copy of the file is deleted/),
  ).toBeTruthy();
  role = "member";
  listed = [];
  view.rerender(
    <TooltipProvider>
      <ToastProvider>
        <ImportSection />
      </ToastProvider>
    </TooltipProvider>,
  );
  expect(await screen.findByText("No imports yet")).toBeTruthy();
  expect(screen.queryByText("Review before importing")).toBeNull();
  expect(screen.queryByText(/Invites already sent stay open/)).toBeNull();
});

test("a mapping answered after its owner was made a member does not bring the organization's run back", async () => {
  listed = [run()];
  let release: (value: Run) => void = () => {};
  mockMap.mockImplementationOnce(
    () => new Promise<Run>((resolve) => (release = resolve)) as never,
  );
  const view = renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Member here for Bruno Fora"), {
      target: { value: "8" },
    });
  });
  role = "member";
  listed = [];
  view.rerender(
    <TooltipProvider>
      <ToastProvider>
        <ImportSection />
      </ToastProvider>
    </TooltipProvider>,
  );
  expect(await screen.findByText("No imports yet")).toBeTruthy();
  await act(async () => release(run()));
  expect(screen.getByText("No imports yet")).toBeTruthy();
  expect(screen.queryByText("ana@example.com")).toBeNull();
});

test("a file over a limit says how much it has against the limit, and a server with no files never says they fit", async () => {
  listed = [
    run({
      status: "FAILED",
      error: "too_many_tasks",
      finishedAt: "2026-11-25T10:01:00.000Z",
      plan: {
        ...plan,
        refused: { code: "too_many_tasks", count: 60000, limit: 50000 },
      },
    }),
  ];
  renderSection();
  expect(
    await screen.findByText(
      /This file has 60000 tasks, and this server accepts up to 50000\./,
    ),
  ).toBeTruthy();
  cleanup();
  listed = [run()];
  renderSection({ filesOff: true });
  await screen.findByText(/This server stores no files/);
  expect(screen.queryByText(/fit in the organization's storage/)).toBeNull();
});

test("a file sent before the first list read answers brings the rest of the runs with it", async () => {
  let open: () => void = () => {};
  listHold = new Promise<void>((resolve) => (open = resolve));
  listed = [
    run({
      id: "3",
      status: "DONE",
      createdAt: "2026-11-20T10:00:00.000Z",
      report: { created: { tasks: 1 } },
    }),
  ];
  renderSection();
  const file = new File(["zip"], "export.zip", { type: "application/zip" });
  fireEvent.change(screen.getByLabelText("Exported zip"), {
    target: { files: [file] },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send file" }));
  });
  await screen.findByText("Review before importing");
  await act(async () => open());
  expect(await screen.findByText("#3")).toBeTruthy();
});

test("an invite list that cannot be read sends no invite, which could replace one open there", async () => {
  invitesDown = true;
  listed = [run()];
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));
  });
  expect(mockInvite).not.toHaveBeenCalled();
});

test("Cancel waits for a mapping being saved, and leaving the page mid-send asks first", async () => {
  listed = [run()];
  let release: (value: Run) => void = () => {};
  mockMap.mockImplementationOnce(
    () => new Promise<Run>((resolve) => (release = resolve)) as never,
  );
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.change(screen.getByLabelText("Member here for Bruno Fora"), {
      target: { value: "8" },
    });
  });
  const cancelButton = () =>
    screen.getByRole("button", { name: "Cancel import" }) as HTMLButtonElement;
  expect(cancelButton().disabled).toBe(true);
  await act(async () => release(run()));
  expect(cancelButton().disabled).toBe(false);
  cleanup();

  let finish: (value: Run) => void = () => {};
  mockUpload.mockImplementationOnce(
    () => new Promise<Run>((resolve) => (finish = resolve)) as never,
  );
  listed = [];
  renderSection();
  await screen.findByText("No imports yet");
  const leave = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(leave()).toBe(false);
  fireEvent.change(screen.getByLabelText("Exported zip"), {
    target: { files: [new File(["zip"], "export.zip")] },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send file" }));
  });
  expect(leave()).toBe(true);
  await act(async () => finish(run()));
  expect(leave()).toBe(false);
});

test("an archive just over the size limit reads apart from the limit", async () => {
  listed = [
    run({
      status: "FAILED",
      error: "archive_too_large",
      finishedAt: "2026-11-25T10:01:00.000Z",
      plan: {
        ...plan,
        refused: {
          code: "archive_too_large",
          size: 134217729,
          limit: 134217728,
        },
      },
    }),
  ];
  renderSection();
  const line = await screen.findByText(
    /This file has .*, and this server accepts up to/,
  );
  const [, size, limit] =
    /This file has (.*), and this server accepts up to (.*)\./.exec(
      line.textContent ?? "",
    ) ?? [];
  expect(size).toBeTruthy();
  expect(size).not.toBe(limit);
});

test("the mapping stays as it was while Import is on its way", async () => {
  listed = [run()];
  let release: (value: Run) => void = () => {};
  mockApply.mockImplementationOnce(
    () => new Promise<Run>((resolve) => (release = resolve)) as never,
  );
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
  });
  const select = () =>
    screen.getByLabelText("Member here for Bruno Fora") as HTMLSelectElement;
  expect(select().disabled).toBe(true);
  await act(async () => release(run()));
  expect(select().disabled).toBe(false);
});

test("a reviewed file whose apply stopped before writing is not called unreadable, and a run without files says the icons stay out", async () => {
  listed = [
    run({
      status: "FAILED",
      error: "import_failed",
      finishedAt: "2026-11-25T10:01:00.000Z",
    }),
  ];
  renderSection();
  expect(
    await screen.findByText(
      "The import stopped before writing anything. Send the file again to try once more.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/could not be read/)).toBeNull();
  cleanup();
  listed = [
    run({
      withoutFiles: true,
      plan: { ...plan, files: { ...plan.files, count: 0, bytes: 0 } },
    }),
  ];
  renderSection();
  expect(
    await screen.findByText(
      "Attachments and project icons stay out, as asked.",
    ),
  ).toBeTruthy();
});

test("the undo sends the finish its preview read, asks again when the run changed since, and closes when it was undone by someone else", async () => {
  const done = run({
    status: "DONE",
    appliedAt: "2026-11-25T10:01:00.000Z",
    finishedAt: "2026-11-25T10:02:00.000Z",
    report: { created: { tasks: 3 } },
  });
  listed = [done];
  // NOTE: resumed and finished again in another tab while the dialog was open: the server refuses.
  mockUndo.mockImplementationOnce(async () => {
    listed = [{ ...done, finishedAt: "2026-11-25T10:09:00.000Z" }];
    throw new ApiError(409, "changed", { code: "undo_preview_stale" });
  });
  renderSection();
  const undoButton = await screen.findByRole("button", { name: "Undo import" });
  await act(async () => {
    fireEvent.click(undoButton);
  });
  await screen.findByRole("dialog", { name: "Undo import #5?" });
  const confirmButton = () =>
    screen
      .getAllByRole("button", { name: "Undo import" })
      .find((button) => button.closest("[role=dialog]")) as HTMLButtonElement;
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
  await act(async () => {
    fireEvent.click(confirmButton());
  });
  expect(mockUndo.mock.calls[0]?.[2]).toBe("2026-11-25T10:02:00.000Z");
  expect(
    await screen.findByText(/This import changed since the dialog opened/),
  ).toBeTruthy();
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
  // NOTE: a read of the run that fails after a refusal keeps the dialog, to try again.
  mockUndo.mockImplementationOnce(async () => {
    throw new ApiError(409, "changed", { code: "undo_preview_stale" });
  });
  mockRead.mockImplementationOnce(async () => {
    throw new ApiError(0, null);
  });
  await act(async () => {
    fireEvent.click(confirmButton());
  });
  expect(screen.getByRole("dialog", { name: "Undo import #5?" })).toBeTruthy();
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
  // NOTE: undone by another admin in the meantime: the refusal says stale, the run read says undone.
  mockUndo.mockImplementationOnce(async () => {
    listed = [{ ...done, status: "UNDONE" }];
    throw new ApiError(409, "changed", { code: "undo_preview_stale" });
  });
  await act(async () => {
    fireEvent.click(confirmButton());
  });
  expect(
    await screen.findByText(
      "This import was already undone, or is being undone.",
    ),
  ).toBeTruthy();
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Undo import #5?" }),
    ).toBeNull(),
  );
});

test("a run that failed again between two reads refreshes what it wrote", async () => {
  listed = [
    run(),
    run({
      id: "3",
      status: "FAILED",
      appliedAt: "2026-11-24T10:01:00.000Z",
      finishedAt: "2026-11-24T10:02:00.000Z",
      createdAt: "2026-11-24T10:00:00.000Z",
    }),
  ];
  renderSection();
  await screen.findByText("Review before importing");
  mockInvalidate.mockClear();
  // NOTE: an apply refused here reads the list again, which finds run #3 resumed and failed again.
  mockApply.mockImplementationOnce(async () => {
    throw new Error("busy");
  });
  listed = [
    run(),
    { ...listed[1], finishedAt: "2026-11-25T11:00:00.000Z" } as Run,
  ];
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
  });
  await waitFor(() => expect(mockInvalidate).toHaveBeenCalled());
});

test("a file sent but refused says so where it was sent", async () => {
  mockUpload.mockImplementationOnce(async () =>
    run({ id: "9", status: "FAILED", error: "not_admin", plan: null }),
  );
  renderSection();
  await screen.findByText("No imports yet");
  fireEvent.change(screen.getByLabelText("Exported zip"), {
    target: { files: [new File(["zip"], "export.zip")] },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Send file" }));
  });
  expect(
    await findToast("The file was sent but not accepted. Import #9 says why."),
  ).toBeTruthy();
});

test("an older read of the members that lands last does not take back one who joined", async () => {
  let open: () => void = () => {};
  membersHold = new Promise<void>((resolve) => (open = resolve));
  listed = [run()];
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  });
  await act(async () => open());
  expect(screen.getAllByRole("option", { name: "Bia (@bia)" }).length).toBe(2);
});

test("an invited person matched since loses the invite's instructions", async () => {
  listed = [run()];
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Invite" }));
  });
  expect(screen.getByText("http://localhost/convite/abc")).toBeTruthy();
  mockMap.mockImplementationOnce(async () =>
    run({
      plan: {
        ...plan,
        people: plan.people.map((p) =>
          p.sourceId === "p2" ? { ...p, userId: "8", matchedBy: "email" } : p,
        ),
      },
    }),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  });
  expect(screen.queryByText("http://localhost/convite/abc")).toBeNull();
  expect(screen.queryByText(/press "Check again"/)).toBeNull();
});

test("a saved view left out for an id in its filter says the import does not carry ids over yet", async () => {
  listed = [
    run({
      plan: {
        ...plan,
        losses: [
          { kind: "view_filter_names_ids", sourceRef: "v1", detail: "x" },
        ],
      },
    }),
  ];
  renderSection();
  expect(
    await screen.findByText(
      "Saved views whose filter names something by its id, which the import does not carry over yet: 1",
    ),
  ).toBeTruthy();
});

test("Cancel and Undo wait while an apply or a resume is on its way", async () => {
  listed = [run()];
  let release: (value: Run) => void = () => {};
  mockApply.mockImplementationOnce(
    () => new Promise<Run>((resolve) => (release = resolve)) as never,
  );
  renderSection();
  await screen.findByText("Review before importing");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
  });
  expect(
    (screen.getByRole("button", { name: "Cancel import" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await act(async () => release(run()));
  cleanup();
  listed = [
    run({
      status: "FAILED",
      error: "import_failed",
      appliedAt: "2026-11-25T10:01:00.000Z",
      finishedAt: "2026-11-25T10:02:00.000Z",
      resumable: true,
    }),
  ];
  mockApply.mockImplementationOnce(
    () => new Promise<Run>((resolve) => (release = resolve)) as never,
  );
  renderSection();
  const resume = await screen.findByRole("button", { name: "Resume" });
  await act(async () => {
    fireEvent.click(resume);
  });
  expect(
    (screen.getByRole("button", { name: "Undo import" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await act(async () => release(run({ status: "APPLYING" })));
});

test("an undo another admin already started closes the dialog saying so", async () => {
  const done = run({
    status: "DONE",
    appliedAt: "2026-11-25T10:01:00.000Z",
    finishedAt: "2026-11-25T10:02:00.000Z",
    report: { created: { tasks: 3 } },
  });
  listed = [done];
  mockUndo.mockImplementationOnce(async () => {
    listed = [
      {
        ...done,
        undo: { requestedAt: "x", paused: null, removed: {}, left: {} },
      },
    ];
    throw new ApiError(409, "already", { code: "already_undoing" });
  });
  renderSection();
  const undoButton = await screen.findByRole("button", { name: "Undo import" });
  await act(async () => {
    fireEvent.click(undoButton);
  });
  await screen.findByRole("dialog", { name: "Undo import #5?" });
  const confirmButton = () =>
    screen
      .getAllByRole("button", { name: "Undo import" })
      .find((button) => button.closest("[role=dialog]")) as HTMLButtonElement;
  await waitFor(() => expect(confirmButton().disabled).toBe(false));
  await act(async () => {
    fireEvent.click(confirmButton());
  });
  expect(
    await screen.findByText(
      "This import was already undone, or is being undone.",
    ),
  ).toBeTruthy();
});

test("an organization's file a member sent says only owners and admins import one, not that they lost the role", async () => {
  listed = [
    run({
      status: "CANCELED",
      error: "not_admin",
      plan: null,
      finishedAt: "2026-11-25T10:01:00.000Z",
    }),
  ];
  renderSection();
  expect(
    await screen.findByText(
      "The person who started this import is not an owner or admin, and only they import an organization's file.",
    ),
  ).toBeTruthy();
});

test("the review chooses the parent project the file's projects go under, the root by default", async () => {
  listed = [run()];
  renderSection();
  const select = (await screen.findByLabelText(
    "Parent project",
  )) as HTMLSelectElement;
  expect(select.value).toBe("");
  const options = [...select.options].map((option) => option.textContent);
  expect(options).toEqual([
    "None, at the organization's root",
    "Clientes",
    "Clientes › Acme",
  ]);
  await act(async () => {
    fireEvent.change(select, { target: { value: "3" } });
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Import" }));
  });
  expect(mockApply).toHaveBeenCalledTimes(1);
  expect(mockApply.mock.calls[0]?.[2]).toBe("3");
});

test("an import left at the root says so, and a resume keeps the parent of its first write", async () => {
  listed = [run()];
  renderSection();
  const importButton = await screen.findByRole("button", { name: "Import" });
  await act(async () => {
    fireEvent.click(importButton);
  });
  expect(mockApply.mock.calls[0]?.[2]).toBeNull();
  cleanup();
  mockApply.mockClear();
  listed = [
    run({
      status: "FAILED",
      appliedAt: "2026-11-25T10:01:00.000Z",
      error: "import_failed",
      resumable: true,
      parentId: "3",
      report: { created: { tasks: 2 }, skipped: {}, losses: [] },
    }),
  ];
  renderSection();
  expect(
    await screen.findByText("The imported projects go inside “Acme”."),
  ).toBeTruthy();
  expect(screen.queryByLabelText("Parent project")).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  });
  expect(mockApply.mock.calls[0]?.[2]).toBeUndefined();
});

test("a run back in review keeps the parent its last apply named", async () => {
  listed = [run({ error: "mapping_stale", parentId: "3" })];
  renderSection();
  const select = (await screen.findByLabelText(
    "Parent project",
  )) as HTMLSelectElement;
  expect(select.value).toBe("3");
});

test("a personal file has no parent to choose", async () => {
  listed = [
    run({
      scope: "personal",
      plan: { ...plan, personal: { recipientId: "1", exporter: true } },
    }),
  ];
  renderSection();
  await screen.findByText("Review before importing");
  expect(screen.queryByLabelText("Parent project")).toBeNull();
});

test("past the 2 days after the apply ended, the undo gives way to the date it could be asked until", async () => {
  listed = [
    run({
      status: "DONE",
      appliedAt: "2026-11-20T10:01:00.000Z",
      finishedAt: "2026-11-20T10:02:00.000Z",
      undoUntil: "2026-11-22T10:02:00.000Z",
      report: { created: { tasks: 3 }, skipped: {}, losses: [] },
    }),
  ];
  renderSection();
  expect(
    await screen.findByText(/^You could undo this import until /),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Undo import" })).toBeNull();
  cleanup();
  listed = [
    run({
      id: "6",
      status: "DONE",
      appliedAt: "2026-11-20T10:01:00.000Z",
      finishedAt: "2026-11-20T10:02:00.000Z",
      undoUntil: "2026-11-22T10:02:00.000Z",
      // NOTE: asked in time and paused since: it goes on.
      undo: { requestedAt: "x", paused: "not_admin", removed: {}, left: {} },
      report: { created: { tasks: 3 }, skipped: {}, losses: [] },
    }),
  ];
  renderSection();
  expect(
    await screen.findByRole("button", { name: "Resume undo" }),
  ).toBeTruthy();
});
