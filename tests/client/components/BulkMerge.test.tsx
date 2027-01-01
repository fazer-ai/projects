/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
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
import { MemoryRouter, useLocation } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { oldestTask } from "@/client/components/tasks/BulkMerge";
import { TaskListProvider } from "@/client/components/tasks/TaskListContext";
import { TaskRow } from "@/client/components/tasks/TaskRow";
import { MeContext } from "@/client/contexts/MeContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import { setOfflineUser } from "@/client/lib/offlineCache";
import {
  resetOfflineQueueForTests,
  resolveTemporaryIdForTests,
} from "@/client/lib/offlineQueue";
import {
  patchFields,
  resetTaskMutationsForTests,
} from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import {
  cutMidBody,
  deferred,
  type FakeReply,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import {
  answerIfConnected,
  editOffline,
  installMemoryQueue,
  QUEUED_PATCH,
  reconnect,
  signInOffline,
} from "../utils/memoryQueue";
import { makeTask } from "../utils/taskFixture";
import { findToast } from "../utils/toasts";
import { raiseWaitCeiling } from "../utils/waitCeiling";

// NOTE: where the offline layer keeps who is signed in on this browser (`offlineCache.ts`), which
// `submittedBy` compares before each write.
const OFFLINE_USER_KEY = "@app:offline-user";

// NOTE: fazer-ai/projects#1314. "Merge N tasks" from the list's selection: the oldest stays by
// default, the others go into it one at a time, a refusal midway is reported, and the toast's Undo
// undoes every merge of the action in reverse order.

raiseWaitCeiling();
installMemoryQueue();

let restore: (() => void) | null = null;
// NOTE: what the answer of an edit sent now waits for.
let held: Promise<void> | undefined;
afterEach(() => {
  held = undefined;
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: undefined,
              timezone: "America/Sao_Paulo",
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <TaskListProvider>{children}</TaskListProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>
  );
}

// NOTE: listed newest first, so the default keeper is not simply the first row.
const TASKS = [
  makeTask({
    id: "40",
    title: "Quarta cópia",
    createdAt: "2026-12-04T12:00:00.000Z",
  }),
  makeTask({
    id: "31",
    title: "Terceira cópia",
    createdAt: "2026-12-03T12:00:00.000Z",
  }),
  makeTask({
    id: "22",
    title: "Original",
    createdAt: "2026-12-01T12:00:00.000Z",
  }),
  makeTask({
    id: "25",
    title: "Segunda cópia",
    createdAt: "2026-12-02T12:00:00.000Z",
  }),
];

const EMPTY_MOVES = {
  comments: { count: 0, ids: [] },
  attachments: { count: 0, items: [] },
  subtasks: { count: 0, ids: [] },
  linksRepointed: { count: 0, items: [] },
  linksDropped: { count: 0, items: [] },
  assigneesAdded: [],
  labelsAdded: [],
  subscribersAdded: 0,
  agentSessions: 0,
  reminders: 0,
  fieldsFilled: [],
  description: false,
};

// NOTE: the titles the dry run answers, the server's own, which the dialog shows over the
// selection's copy.
const titleOf = (id: string) =>
  TASKS.find((task) => task.id === id)?.title ?? id;

function preview(
  id: string,
  intoId: string,
  over: Record<string, unknown> = {},
) {
  return {
    dryRun: true,
    source: { id, title: titleOf(id) },
    target: { id: intoId, title: titleOf(intoId) },
    widensAudience: false,
    allowed: true,
    refusal: null,
    moves: EMPTY_MOVES,
    ends: { review: null, recurrence: null, relativeReminders: 0 },
    ...over,
    audienceKey:
      over.audienceKey ??
      (over.widensAudience ? `readers-${id}-${intoId}` : null),
  };
}

interface Server {
  merge?: (
    id: string,
    body: Record<string, unknown>,
  ) =>
    | FakeReply
    | Response
    | undefined
    | Promise<FakeReply | Response | undefined>;
  dryRun?: (id: string, intoId: string) => unknown;
  unmerge?: (id: string) => FakeReply | undefined;
  task?: (id: string) => unknown;
}

async function setup(tasks: Task[], server: Server = {}) {
  const merge = server.merge ?? (() => undefined);
  let inFlight = 0;
  let overlapped = false;
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({
      overdue: 0,
      today: 0,
      inProgress: 0,
      upcoming: 0,
    }),
    "POST /api/v1/tasks/:id/merge": async (call) => {
      const body = call.body as { intoId: string; dryRun?: boolean };
      if (body.dryRun) {
        const id = call.path.split("/")[4] as string;
        return server.dryRun?.(id, body.intoId) ?? preview(id, body.intoId);
      }
      inFlight++;
      if (inFlight > 1) overlapped = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      const id = call.path.split("/")[4] as string;
      const refused = await merge(id, call.body as Record<string, unknown>);
      if (refused) return refused;
      return {
        task: tasks.find((task) => task.id === "22"),
        moved: {},
        ends: {},
      };
    },
    "POST /api/v1/tasks/:id/unmerge": (call) => {
      const id = call.path.split("/")[4] as string;
      return (
        server.unmerge?.(id) ?? {
          task: tasks.find((task) => task.id === id),
          kept: [],
        }
      );
    },
    "PATCH /api/v1/tasks/:id": async (call) => {
      await held;
      return answerIfConnected(
        tasks.find((task) => task.id === call.path.split("/").pop()),
      );
    },
    [QUEUED_PATCH]: (call) =>
      answerIfConnected(
        tasks.find((task) => task.id === call.path.split("/").pop()),
      ),
    "GET /api/v1/tasks/:id": (call) =>
      server.task?.(call.path.split("/")[4] as string) ??
      reply(404, { error: "Task not found" }),
  });
  restore = api.restore;
  render(
    <Providers>
      <LocationProbe />
      <ul aria-label="Tasks">
        {tasks.map((task) => (
          <TaskRow key={task.id} task={task} />
        ))}
      </ul>
    </Providers>,
  );
  await act(async () => {});
  return { api, overlapped: () => overlapped };
}

async function selectAll(titles: string[]) {
  const [first, ...rest] = titles as [string, ...string[]];
  fireEvent.keyDown(
    screen.getByRole("button", { name: `Actions for ${first}` }),
    { key: "Enter" },
  );
  fireEvent.click(await screen.findByRole("menuitem", { name: "Select" }));
  expect(
    screen.getByRole("checkbox", { name: `Select ${first}` }),
  ).toBeChecked();
  for (const title of rest)
    fireEvent.click(screen.getByRole("checkbox", { name: `Select ${title}` }));
}

const mergeBodies = (api: { calls: { path: string; body: unknown }[] }) =>
  api.calls
    .filter(
      (c) =>
        /\/merge$/.test(c.path) &&
        !(c.body as { dryRun?: boolean } | null)?.dryRun,
    )
    .map((c) => [c.path.split("/")[4], c.body]);

const unmergeBodies = (api: { calls: { path: string; body: unknown }[] }) =>
  api.calls
    .filter((c) => /\/unmerge$/.test(c.path))
    .map((c) => [c.path.split("/")[4], c.body]);

describe("Merge N tasks from the list's selection", () => {
  // NOTE: fazer-ai/projects#1361. A merge goes by the tasks' numbers.
  test("a task still waiting to reach the server cannot be selected, and is once it has a number", async () => {
    await setup([
      makeTask({ id: "22", title: "Com número" }),
      makeTask({ id: "offline-k1", title: "Sem rede" }),
    ]);
    fireEvent.keyDown(
      screen.getByRole("button", { name: "Actions for Sem rede" }),
      { key: "Enter" },
    );
    await screen.findByRole("menuitem", { name: /Copy link/ });
    expect(screen.queryByRole("menuitem", { name: "Select" })).toBeNull();
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });

    await selectAll(["Com número"]);
    expect(
      screen.queryByRole("checkbox", { name: "Select Sem rede" }),
    ).toBeNull();
    act(() => resolveTemporaryIdForTests("offline-k1", "99"));
    const box = screen.getByRole("checkbox", { name: "Select Sem rede" });
    fireEvent.click(box);
    expect(box).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Merge 2 tasks" }));
    expect(
      await within(await screen.findByRole("dialog")).findByText("#99"),
    ).toBeInTheDocument();
    resetOfflineQueueForTests();
  });

  test("the oldest stays by default, the others go into it one at a time, and Undo undoes them all in reverse order", async () => {
    const { api, overlapped } = await setup(TASKS);
    // NOTE: no selection yet: no checkbox to pick a row with, no bar.
    expect(screen.queryByRole("checkbox", { name: /^Select / })).toBeNull();
    await selectAll(["Quarta cópia", "Original", "Segunda cópia"]);

    const bar = screen.getByRole("toolbar", { name: "Selected tasks" });
    expect(within(bar).getByText("3 tasks selected")).toBeInTheDocument();
    fireEvent.click(within(bar).getByRole("button", { name: "Merge 3 tasks" }));

    const dialog = await screen.findByRole("dialog", { name: "Merge 3 tasks" });
    expect(
      within(dialog).getByRole("radio", { name: /#22 Original/ }),
    ).toBeChecked();
    const confirm = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);

    expect(
      await screen.findByText("2 tasks merged into #22"),
    ).toBeInTheDocument();
    expect(mergeBodies(api)).toEqual([
      ["25", { intoId: "22" }],
      ["40", { intoId: "22" }],
    ]);
    expect(overlapped()).toBe(false);
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Merge 3 tasks" }),
      ).toBeNull(),
    );
    expect(
      screen.queryByRole("toolbar", { name: "Selected tasks" }),
    ).toBeNull();

    const toast = screen
      .getByText("2 tasks merged into #22")
      .closest("li") as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(unmergeBodies(api)).toEqual([
        ["40", { intoId: "22" }],
        ["25", { intoId: "22" }],
      ]),
    );
  });

  test("another task chosen to stay receives the others", async () => {
    const { api } = await setup(TASKS);
    await selectAll(["Original", "Terceira cópia"]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 2 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 2 tasks" });
    fireEvent.click(within(dialog).getByRole("radio", { name: /#31/ }));
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #31",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    await waitFor(() =>
      expect(mergeBodies(api)).toEqual([["22", { intoId: "31" }]]),
    );
  });

  test("a refusal midway stops there and says which went in, which failed and why, and which were not tried; Undo takes back the ones that went in", async () => {
    const { api } = await setup(TASKS, {
      merge: (id) =>
        id === "31"
          ? reply(403, {
              error:
                "This merge would show the task's comments and files to people who cannot see it now. Only the owner of its project or an admin can do it",
            })
          : undefined,
    });
    await selectAll([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
      "Terceira cópia",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 4 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 4 tasks" });
    const confirm = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);

    const report = await within(dialog).findByRole("alert");
    expect(report.textContent).toContain("Merged into #22: #25.");
    expect(report.textContent).toContain(
      "#31 was not merged: This merge would show the task's comments and files to people who cannot see it now.",
    );
    expect(report.textContent).toContain("Not tried, still selected: #40.");
    expect(report.textContent).not.toMatch(/403/);
    expect(mergeBodies(api)).toEqual([
      ["25", { intoId: "22" }],
      ["31", { intoId: "22" }],
    ]);

    const toast = (await screen.findByText("1 task merged into #22")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(unmergeBodies(api)).toEqual([["25", { intoId: "22" }]]),
    );
  });
});

describe("the bulk merge's checks before writing (Codex r1 on #1338)", () => {
  test("a merge that would show a task to more people is named, has to be confirmed, and is checked again when another task stays", async () => {
    const { api } = await setup(TASKS, {
      dryRun: (id, intoId) =>
        preview(id, intoId, { widensAudience: id === "40" && intoId === "22" }),
    });
    await selectAll(["Quarta cópia", "Original", "Terceira cópia"]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 3 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 3 tasks" });

    const note = await within(dialog).findByRole("note");
    expect(note.textContent).toContain("More people see #22 than #40");
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    expect(merge).toBeDisabled();
    fireEvent.click(
      within(note).getByRole("checkbox", {
        name: "I understand that more people will read them",
      }),
    );
    await waitFor(() => expect(merge).toBeEnabled());

    // NOTE: another task chosen to stay: every merge into it is checked again, and the confirmation
    // given for #22 does not carry over.
    fireEvent.click(within(dialog).getByRole("radio", { name: /#31/ }));
    await waitFor(() =>
      expect(
        api.calls
          .filter((c) => (c.body as { dryRun?: boolean } | null)?.dryRun)
          .map((c) => [
            c.path.split("/")[4],
            (c.body as { intoId: string }).intoId,
          ])
          .sort(),
      ).toEqual([
        ["22", "31"],
        ["31", "22"],
        ["40", "22"],
        ["40", "31"],
      ]),
    );
    await waitFor(() => expect(within(dialog).queryByRole("note")).toBeNull());
    expect(
      within(dialog).getByRole("button", { name: "Merge into #31" }),
    ).toBeEnabled();
    expect(mergeBodies(api)).toEqual([]);
  });

  test("a merge the server would refuse names the task and why, and nothing is written", async () => {
    const { api } = await setup(TASKS, {
      dryRun: (id, intoId) =>
        id === "25"
          ? preview(id, intoId, {
              widensAudience: true,
              allowed: false,
              refusal: "privacy",
            })
          : preview(id, intoId),
    });
    await selectAll(["Original", "Segunda cópia"]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 2 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 2 tasks" });
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain(
      "#25: Only the owner of the project of #25 or an admin can merge it into a task more people see.",
    );
    expect(
      within(dialog).getByRole("button", { name: "Merge into #22" }),
    ).toBeDisabled();
    expect(mergeBodies(api)).toEqual([]);
  });

  test("a merge whose answer never arrived but that landed counts as merged and keeps its Undo", async () => {
    const { api } = await setup(TASKS, {
      merge: (id) =>
        id === "25"
          ? cutMidBody(200, { task: {}, moved: {}, ends: {} })
          : undefined,
      task: (id) =>
        makeTask({
          id,
          merged: true,
          mergedInto: { id: "22", title: "Original" },
        }),
    });
    await selectAll(["Quarta cópia", "Original", "Segunda cópia"]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 3 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 3 tasks" });
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);

    expect(
      await screen.findByText("2 tasks merged into #22"),
    ).toBeInTheDocument();
    expect(mergeBodies(api).map(([id]) => id)).toEqual(["25", "40"]);
    const toast = screen
      .getByText("2 tasks merged into #22")
      .closest("li") as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(unmergeBodies(api).map(([id]) => id)).toEqual(["40", "25"]),
    );
  });

  test("an undo stopped midway names the task it could not bring back, apart from the reason, and the merges that still stand", async () => {
    await setup(TASKS, {
      unmerge: (id) =>
        id === "31"
          ? reply(409, {
              error:
                "A task or link this merge moved changed since (merged, purged or unlinked), so the merge cannot be undone safely. Nothing was changed",
              code: "undo_conflict",
            })
          : undefined,
    });
    await selectAll([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
      "Terceira cópia",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 4 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 4 tasks" });
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    const toast = (await screen.findByText("3 tasks merged into #22")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    expect(
      await findToast(
        /^#31 was not brought back\. A task or link this merge moved changed since .*[^.]\. Still merged: #31 and #25\.$/,
      ),
    ).toBeInTheDocument();
  });

  test("the report of a merge stopped midway opens a merged task, whose address leads to its Undo", async () => {
    await setup(TASKS, {
      merge: (id) =>
        id === "31" ? reply(403, { error: "Not allowed" }) : undefined,
    });
    await selectAll(["Original", "Segunda cópia", "Terceira cópia"]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 3 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 3 tasks" });
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    const report = await within(dialog).findByRole("alert");
    expect(report.textContent).not.toMatch(/from #22/);
    fireEvent.click(within(report).getByRole("button", { name: "Open #25" }));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/25"),
    );
  });
});

describe("oldestTask", () => {
  test("is the first created, the lower number breaking a tie", () => {
    const at = "2026-12-01T12:00:00.000Z";
    expect(
      oldestTask([
        { id: "9", title: "b", createdAt: at },
        { id: "10", title: "a", createdAt: at },
        { id: "3", title: "c", createdAt: "2026-12-02T12:00:00.000Z" },
      ]).id,
    ).toBe("9");
  });
});

describe("the bulk merge after the second review (Codex r2 on #1338)", () => {
  afterEach(() => {
    try {
      localStorage.removeItem(OFFLINE_USER_KEY);
    } catch {}
  });

  async function openDialog(titles: string[]) {
    await selectAll(titles);
    fireEvent.click(
      screen.getByRole("button", { name: `Merge ${titles.length} tasks` }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: `Merge ${titles.length} tasks`,
    });
    return dialog;
  }

  // NOTE: fazer-ai/projects#1341.
  test("a write waiting on one of the tasks names it and holds every merge until it is sent (bug: the task copied as it was before the edit)", async () => {
    const { api } = await setup(TASKS);
    await act(() => editOffline("31", "Terceira cópia"));
    await selectAll(["Original", "Segunda cópia", "Terceira cópia"]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 3 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 3 tasks" });
    await within(dialog).findByText(/^#31 has changes made on this device/);
    const button = within(dialog).getByRole("button", {
      name: "Merge into #22",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await reconnect("31");
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(within(dialog).queryByText(/has changes made/)).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByText("2 tasks merged into #22")).toBeTruthy();
    expect(mergeBodies(api)).toHaveLength(2);
  });

  test("a write kept after the checks takes them away and turns the merge off", async () => {
    await signInOffline();
    await setup(TASKS);
    await selectAll(["Original", "Segunda cópia"]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 2 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 2 tasks" });
    const button = within(dialog).getByRole("button", {
      name: "Merge into #22",
    }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    // NOTE: another edit still on its way holds the new check, so the old one is all there is.
    const saved = deferred<void>();
    held = saved.promise;
    const write = patchFields("25", { priority: 2 });
    await act(() => editOffline("25", "Segunda cópia"));
    expect(button.disabled).toBe(true);
    await within(dialog).findByText(/^#25 has changes made on this device/);
    await act(async () => {
      saved.resolve();
      await write;
    });
  });

  test("the checks from before the wait go with it, so a tick never covers an audience they did not name", async () => {
    const answers = deferred<void>();
    let late = false;
    const { api } = await setup(TASKS, {
      dryRun: async (id, intoId) => {
        if (late) await answers.promise;
        return preview(id, intoId, { widensAudience: true });
      },
    });
    await act(() => editOffline("25", "Segunda cópia"));
    const dialog = await openDialog([
      "Original",
      "Segunda cópia",
      "Quarta cópia",
    ]);
    await within(dialog).findByText(/^#25 has changes made on this device/);
    late = true;
    await reconnect("25");
    expect(within(dialog).queryByText(/These cannot go into/)).toBeNull();
    expect(within(dialog).queryByRole("checkbox")).toBeNull();
    await act(async () => answers.resolve());
    const box = await within(dialog).findByRole("checkbox");
    expect(box.getAttribute("aria-checked") ?? "false").toBe("false");
    expect(
      (
        within(dialog).getByRole("button", {
          name: "Merge into #22",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(mergeBodies(api)).toEqual([]);
  });

  test("a dry run that says nothing of the audience refuses that merge", async () => {
    const { api } = await setup(TASKS, {
      dryRun: (id, intoId) => {
        const { audienceKey: _unknown, ...old } = preview(id, intoId);
        return old;
      },
    });
    await selectAll(["Original", "Segunda cópia"]);
    fireEvent.click(screen.getByRole("button", { name: "Merge 2 tasks" }));
    const dialog = await screen.findByRole("dialog", { name: "Merge 2 tasks" });
    await within(dialog).findByText(
      /^#25: The server is on a version that cannot say/,
    );
    expect(
      (
        within(dialog).getByRole("button", {
          name: "Merge into #22",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(mergeBodies(api)).toEqual([]);
  });

  test("the audience key goes only with the merges that widen the audience, once confirmed", async () => {
    const { api } = await setup(TASKS, {
      dryRun: (id, intoId) =>
        preview(id, intoId, { widensAudience: id === "40" }),
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    const note = await within(dialog).findByRole("note");
    fireEvent.click(
      within(note).getByRole("checkbox", {
        name: "I understand that more people will read them",
      }),
    );
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    expect(
      await screen.findByText("2 tasks merged into #22"),
    ).toBeInTheDocument();
    expect(mergeBodies(api)).toEqual([
      ["25", { intoId: "22" }],
      ["40", { intoId: "22", confirmAudience: "readers-40-22" }],
    ]);
  });

  test("a 409 audience_unconfirmed midway stops, reads the rest again and asks for the wider audience before going on", async () => {
    let grown = false;
    const { api } = await setup(TASKS, {
      dryRun: (id, intoId) =>
        preview(id, intoId, { widensAudience: grown && id === "40" }),
      merge: (id, body) => {
        if (id === "25") {
          // NOTE: #22 went where more people see it while #25 was being merged.
          grown = true;
          return undefined;
        }
        return body.confirmAudience === "readers-40-22"
          ? undefined
          : reply(409, {
              error:
                "This merge would show the task's comments and files to people who cannot see it now.",
              code: "audience_unconfirmed",
            });
      },
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    expect(within(dialog).queryByRole("note")).toBeNull();
    const first = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(first).toBeEnabled());
    fireEvent.click(first);

    expect(
      await screen.findByText(
        "Who sees these tasks changed since the check, so the merge stopped. Read the merges again before confirming the rest.",
      ),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("1 task merged into #22"),
    ).toBeInTheDocument();
    const again = await screen.findByRole("dialog", { name: "Merge 2 tasks" });
    expect(within(again).queryByRole("radio", { name: /#25/ })).toBeNull();
    const note = await within(again).findByRole("note");
    expect(note.textContent).toContain("More people see #22 than #40");
    const merge = within(again).getByRole("button", {
      name: "Merge into #22",
    });
    expect(merge).toBeDisabled();
    fireEvent.click(
      within(note).getByRole("checkbox", {
        name: "I understand that more people will read them",
      }),
    );
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    await waitFor(() =>
      expect(mergeBodies(api)).toEqual([
        ["25", { intoId: "22" }],
        ["40", { intoId: "22" }],
        ["40", { intoId: "22", confirmAudience: "readers-40-22" }],
      ]),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: /Merge \d tasks/ }),
      ).toBeNull(),
    );
  });

  test("someone else signing in midway stops the merges: nothing more is sent", async () => {
    localStorage.setItem(OFFLINE_USER_KEY, "1");
    const { api } = await setup(TASKS, {
      merge: (id) => {
        if (id === "25") localStorage.setItem(OFFLINE_USER_KEY, "2");
        return undefined;
      },
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    const report = await within(dialog).findByRole("alert");
    expect(report.textContent).toContain(
      "#40 was not merged: someone else signed in on this browser, so nothing more was sent",
    );
    expect(mergeBodies(api).map(([id]) => id)).toEqual(["25"]);
  });

  test("someone else signing in while a merge waits behind an edit: told as in the rest of the batch, and nothing is sent", async () => {
    localStorage.setItem(OFFLINE_USER_KEY, "1");
    const { api } = await setup(TASKS);
    const dialog = await openDialog(["Original", "Segunda cópia"]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    const saved = deferred<void>();
    held = saved.promise;
    const write = patchFields("25", { priority: 2 });
    fireEvent.click(merge);
    localStorage.setItem(OFFLINE_USER_KEY, "2");
    await act(async () => {
      saved.resolve();
      await write.catch(() => {});
    });
    const report = await within(dialog).findByRole("alert");
    expect(report.textContent).toContain(
      "#25 was not merged: someone else signed in on this browser, so nothing more was sent",
    );
    expect(mergeBodies(api)).toEqual([]);
  });

  // NOTE: fazer-ai/projects#1677.
  test("an edit of a later task that fails while the first merge goes stops there, and the first one stays merged", async () => {
    const first = deferred<undefined>();
    const { api } = await setup(TASKS, {
      merge: (id) => (id === "25" ? first.promise : undefined),
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    const saved = deferred<void>();
    held = saved.promise.then(() => {
      throw new Error("500");
    });
    const write = patchFields("40", { priority: 2 }).catch(() => {});
    fireEvent.click(merge);
    await act(async () => {
      saved.resolve();
      await write;
    });
    await act(async () => {
      first.resolve(undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const report = await within(dialog).findByRole("alert");
    expect(report.textContent).toContain(
      "#40 was not merged: A change to #40 could not be saved, so the merge stopped.",
    );
    expect(mergeBodies(api).map(([id]) => id)).toEqual(["25"]);
  });

  test("an edit that failed while a merge went is still named when the audience is asked about again, until another task is chosen to stay", async () => {
    const first = deferred<FakeReply>();
    const { api } = await setup(TASKS, {
      merge: (id) => (id === "25" ? first.promise : undefined),
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    const button = (name: string) =>
      within(dialog).getByRole("button", { name });
    await waitFor(() => expect(button("Merge into #22")).toBeEnabled());
    const saved = deferred<void>();
    held = saved.promise.then(() => {
      throw new Error("500");
    });
    const write = patchFields("40", { priority: 2 }).catch(() => {});
    fireEvent.click(button("Merge into #22"));
    await act(async () => {
      saved.resolve();
      await write;
    });
    await act(async () => {
      first.resolve(
        reply(409, { error: "Confirm it", code: "audience_unconfirmed" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await within(dialog).findByText(/A change to #40 could not be saved/);
    expect(button("Merge into #22")).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("radio", { name: /#25/ }));
    await waitFor(() => expect(button("Merge into #25")).toBeEnabled());
    expect(mergeBodies(api).map(([id]) => id)).toEqual(["25"]);
  });

  test("someone else signing in while a write holds the merges: what was chosen before stays the first person's, and nothing is sent", async () => {
    const { api } = await setup(TASKS);
    await act(() => editOffline("25", "Segunda cópia"));
    const dialog = await openDialog(["Original", "Segunda cópia"]);
    await within(dialog).findByText(/^#25 has changes made on this device/);
    await act(() => setOfflineUser("8"));
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    const report = await within(dialog).findByRole("alert");
    expect(report.textContent).toContain(
      "#25 was not merged: someone else signed in on this browser, so nothing more was sent",
    );
    expect(mergeBodies(api)).toEqual([]);
  });

  test("someone else signing in midway stops the undo: nothing more is sent", async () => {
    localStorage.setItem(OFFLINE_USER_KEY, "1");
    const { api } = await setup(TASKS, {
      unmerge: (id) => {
        if (id === "40") localStorage.setItem(OFFLINE_USER_KEY, "2");
        return undefined;
      },
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    const toast = (await screen.findByText("2 tasks merged into #22")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    expect(
      await findToast(
        "Undo stopped: someone else signed in on this browser. Still merged: #25.",
      ),
    ).toBeInTheDocument();
    expect(unmergeBodies(api).map(([id]) => id)).toEqual(["40"]);
  });

  test("a merge with no answer whose task cannot be read is reported as unknown, never as not merged", async () => {
    await setup(TASKS, {
      merge: (id) =>
        id === "25"
          ? cutMidBody(200, { task: {}, moved: {}, ends: {} })
          : undefined,
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    const report = await within(dialog).findByRole("alert");
    expect(report.textContent).toContain(
      "It is not known whether #25 was merged",
    );
    expect(report.textContent).not.toMatch(/was not merged/);
    expect(
      within(report).getByRole("button", { name: "Open #25" }),
    ).toBeInTheDocument();
  });

  test("an undo whose answer was lost, or that the notice already made, is checked on the task and the rest goes on", async () => {
    const restored = new Set<string>();
    const { api } = await setup(TASKS, {
      unmerge: (id) => {
        if (id === "40") {
          restored.add(id);
          return cutMidBody(200, { task: {}, kept: [] });
        }
        if (id === "31") {
          // NOTE: brought back already, by the notice on its own address.
          restored.add(id);
          return reply(409, {
            error: "This task is not merged",
            code: "not_merged",
          });
        }
        restored.add(id);
        return undefined;
      },
      task: (id) =>
        restored.has(id)
          ? makeTask({ id, merged: false, mergedInto: null })
          : makeTask({
              id,
              merged: true,
              mergedInto: { id: "22", title: "Original" },
            }),
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
      "Terceira cópia",
    ]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    const toast = (await screen.findByText("3 tasks merged into #22")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Merges undone")).toBeInTheDocument();
    expect(unmergeBodies(api).map(([id]) => id)).toEqual(["40", "31", "25"]);
  });

  test("an undo with no answer and no way to read the task says it is not known, apart from a refusal", async () => {
    await setup(TASKS, {
      unmerge: (id) =>
        id === "40" ? cutMidBody(200, { task: {}, kept: [] }) : undefined,
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    fireEvent.click(merge);
    const toast = (await screen.findByText("2 tasks merged into #22")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    expect(
      await findToast(
        "It is not known whether #40 came back: the server did not confirm it. Open it to check. Still merged: #25.",
      ),
    ).toBeInTheDocument();
  });

  test("the dialog says what each merge ends, and that undoing does not reopen a review", async () => {
    await setup(TASKS, {
      dryRun: (id, intoId) =>
        preview(id, intoId, {
          ends:
            id === "40"
              ? { review: { id: "9" }, recurrence: null, relativeReminders: 0 }
              : { review: null, recurrence: null, relativeReminders: 2 },
        }),
    });
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    expect(
      await within(dialog).findByText(
        "The pending review of #40 will be closed, and undoing the merge does not reopen it.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "2 reminders relative to the dates of #25 will be removed.",
      ),
    ).toBeInTheDocument();
  });

  test("the dialog holds Back while the merges run", async () => {
    const gate = deferred<void>();
    window.history.replaceState(null, "");
    await setup(TASKS, {
      merge: async () => {
        await gate.promise;
        return undefined;
      },
    });
    const dialog = await openDialog(["Original", "Segunda cópia"]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    expect(window.history.state?.__unsavedBackGuard).toBeUndefined();
    fireEvent.click(merge);
    await waitFor(() =>
      expect(window.history.state?.__unsavedBackGuard).toBe(true),
    );
    act(() => {
      window.dispatchEvent(new Event("popstate"));
    });
    expect(
      screen.getByRole("dialog", { name: "Merge 2 tasks" }),
    ).toBeInTheDocument();
    gate.resolve();
    expect(
      await screen.findByText("1 task merged into #22"),
    ).toBeInTheDocument();
  });

  test("the tasks are named by the titles the dry run read", async () => {
    await setup(TASKS, {
      dryRun: (id, intoId) =>
        preview(id, intoId, {
          source: { id, title: `${titleOf(id)} (renomeada)` },
          target: { id: intoId, title: `${titleOf(intoId)} (renomeada)` },
        }),
    });
    const dialog = await openDialog(["Original", "Segunda cópia"]);
    expect(
      await within(dialog).findByRole("radio", {
        name: /#22 Original \(renomeada\)/,
      }),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByRole("radio", {
        name: /#25 Segunda cópia \(renomeada\)/,
      }),
    ).toBeInTheDocument();
  });

  test("merges previewed as one account send nothing once another signed in before the click (Codex r3 on #1338)", async () => {
    localStorage.setItem(OFFLINE_USER_KEY, "1");
    const { api } = await setup(TASKS);
    const dialog = await openDialog([
      "Quarta cópia",
      "Original",
      "Segunda cópia",
    ]);
    const merge = within(dialog).getByRole("button", {
      name: "Merge into #22",
    });
    await waitFor(() => expect(merge).toBeEnabled());
    localStorage.setItem(OFFLINE_USER_KEY, "2");
    fireEvent.click(merge);
    const report = await within(dialog).findByRole("alert");
    expect(report.textContent).toContain(
      "someone else signed in on this browser, so nothing more was sent",
    );
    expect(mergeBodies(api)).toEqual([]);
  });
});
