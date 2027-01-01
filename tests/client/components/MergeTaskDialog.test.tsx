/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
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
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from "react-router";
import { Modal, type ModalController } from "@/client/components/Modal";
import { TaskPanelHost } from "@/client/components/TaskPanel";
import { ToastProvider } from "@/client/components/Toast";
import {
  resetConfirmedTasksForTests,
  TaskPanelBody,
} from "@/client/components/tasks/TaskPanelBody";
import { MeContext } from "@/client/contexts/MeContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import {
  OFFLINE_CACHED_HEADER,
  OFFLINE_READ_STAMP_HEADER,
  setOfflineUser,
} from "@/client/lib/offlineCache";
import { resetOfflineQueueForTests } from "@/client/lib/offlineQueue";
import { resetPendingTicksForTests } from "@/client/lib/pendingTicks";
import {
  patchFields,
  resetTaskMutationsForTests,
} from "@/client/lib/taskMutations";
import { tick } from "@/client/lib/taskParts";
import type { Task } from "@/client/lib/tasks";
import { expectEmptyState } from "@/tests/utils/empty-state";
import {
  cutMidBody,
  deferred,
  type FakeReply,
  fakeCallsInFlight,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import {
  answerIfConnected,
  dismissRefused,
  editOffline,
  installMemoryQueue,
  QUEUED_PATCH,
  reconnect,
  reconnectRefused,
  signInOffline,
} from "../utils/memoryQueue";
import { makeTask } from "../utils/taskFixture";
import { findToast } from "../utils/toasts";
import { raiseWaitCeiling } from "../utils/waitCeiling";

// NOTE: fazer-ai/projects#1314. "Merge into…" of the task panel: a search, the dry run's preview, the
// merge, and the toast's Undo.

function RoutedPanel() {
  const { id } = useParams();
  return <TaskPanelBody taskId={id as string} />;
}

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="location">{location.pathname}</output>
      <button type="button" onClick={() => navigate(-1)}>
        history back
      </button>
      <button type="button" onClick={() => navigate(1)}>
        history forward
      </button>
    </>
  );
}

raiseWaitCeiling();

installMemoryQueue();

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
  resetConfirmedTasksForTests();
  resetPendingTicksForTests();
  resetOfflineQueueForTests();
});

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

const NO_ENDS = { review: null, recurrence: null, relativeReminders: 0 };

function preview(over: Record<string, unknown> = {}) {
  return {
    dryRun: true,
    source: { id: "12", title: "Login quebra no Safari" },
    target: { id: "70", title: "Login falha no Safari" },
    widensAudience: false,
    allowed: true,
    refusal: null,
    moves: EMPTY_MOVES,
    ends: NO_ENDS,
    ...over,
    // NOTE: the key of the readers the merge would add, as the server answers it with a wider audience.
    audienceKey:
      over.audienceKey ?? (over.widensAudience ? "readers-of-70" : null),
  };
}

function setup({
  dryRun,
  merge,
  landsBeforeAnswer = false,
  readAfterMerge,
  heldRead,
  search,
  patch,
  host = false,
}: {
  dryRun: (body: Record<string, unknown>) => unknown;
  merge?: (body: Record<string, unknown>) => FakeReply | Response | undefined;
  // NOTE: the server commits the merge whatever answer goes back (one lost on the way).
  landsBeforeAnswer?: boolean;
  // NOTE: how a read of the source answers once a merge was sent.
  readAfterMerge?: (task: Task) => Response | undefined;
  // NOTE: what a read of the task sent after the merge waits for. It answers what the server had when
  // it was asked.
  heldRead?: (id: string) => Promise<void> | undefined;
  search?: (body: Record<string, unknown>) => unknown;
  // NOTE: what the answer of an edit waits for.
  patch?: () => Promise<unknown>;
  // NOTE: the app's own panel host, whose Discard remounts the body (`discardBody`).
  host?: boolean;
}) {
  const source = makeTask({ id: "12", title: "Login quebra no Safari" });
  const target = makeTask({ id: "70", title: "Login falha no Safari" });
  const tasks: Record<string, Task> = { "12": source, "70": target };
  let mergeSent = false;
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({
      overdue: 0,
      today: 0,
      inProgress: 0,
      upcoming: 0,
    }),
    "GET /api/v1/tasks/:id": (call) => {
      const task = tasks[call.path.split("/").pop() as string] as Task;
      const answer = (mergeSent && readAfterMerge?.(task)) || task;
      const held = mergeSent ? heldRead?.(task.id) : undefined;
      if (!held) return answer;
      const asked = answer instanceof Response ? answer : { ...answer };
      return held.then(() => asked);
    },
    "PATCH /api/v1/tasks/:id": async (call) => {
      const refused = await patch?.();
      if (refused) return refused as Response;
      return answerIfConnected(tasks[call.path.split("/").pop() as string]);
    },
    [QUEUED_PATCH]: (call) =>
      answerIfConnected(tasks[call.path.split("/").pop() as string]),
    "GET /api/v1/statuses": () => ({ data: [] }),
    "GET /api/v1/labels": () => ({ data: [] }),
    "POST /api/v1/tasks/search": (call) =>
      search?.(call.body as Record<string, unknown>) ?? {
        data: [source, target],
        total: 2,
      },
    "POST /api/v1/tasks/:id/merge": (call) => {
      const body = call.body as Record<string, unknown>;
      if (body.dryRun) return dryRun(body);
      mergeSent = true;
      if (landsBeforeAnswer) {
        source.mergedInto = { id: "70", title: target.title };
        source.merged = true;
      }
      const refused = merge?.(body);
      if (refused) return refused;
      source.mergedInto = { id: "70", title: target.title };
      source.merged = true;
      return { task: target, moved: EMPTY_MOVES, ends: NO_ENDS };
    },
    "POST /api/v1/tasks/:id/unmerge": () => {
      source.mergedInto = null;
      source.merged = false;
      return { task: source, kept: [] };
    },
  });
  restore = api.restore;
  const controller: ModalController<void> = {
    isOpen: true,
    payload: undefined,
    open: () => {},
    close: mock(() => {}),
  };
  render(
    <MemoryRouter initialEntries={["/", "/t/12"]}>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: undefined,
              timezone: "America/Sao_Paulo",
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              {host ? (
                <TaskPanelHost enabled />
              ) : (
                <Modal modal={controller} variant="side" title="Task">
                  <Routes>
                    <Route path="/t/:id" element={<RoutedPanel />} />
                  </Routes>
                </Modal>
              )}
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
      <LocationProbe />
    </MemoryRouter>,
  );
  return { ...api, source };
}

async function pickSeventy() {
  await screen.findByDisplayValue("Login quebra no Safari");
  fireEvent.click(screen.getByRole("button", { name: /Merge into…/ }));
  const dialog = await screen.findByRole("dialog", {
    name: /Merge #12 into…/,
  });
  fireEvent.change(
    within(dialog).getByRole("searchbox", {
      name: /Search the task that stays/,
    }),
    { target: { value: "Safari" } },
  );
  const results = await within(dialog).findByRole("list", {
    name: "Tasks found",
  });
  // NOTE: the task being merged is never offered as its own target.
  expect(within(results).queryByText("Login quebra no Safari")).toBeNull();
  fireEvent.click(within(results).getByRole("button", { name: /#70/ }));
  return dialog;
}

describe("Merge into… on the task panel", () => {
  test("opens the flow, previews what the dry run counts with the privacy warning, merges, and the toast's Undo calls the undo", async () => {
    const api = setup({
      dryRun: () =>
        preview({
          widensAudience: true,
          moves: {
            ...EMPTY_MOVES,
            comments: { count: 3, ids: ["1", "2", "3"] },
            attachments: { count: 2, items: [] },
            subtasks: { count: 1, ids: ["30"] },
          },
          ends: {
            review: { id: "5" },
            recurrence: { rrule: "FREQ=WEEKLY", shorthand: null },
            relativeReminders: 2,
          },
        }),
    });
    const dialog = await pickSeventy();

    expect(
      await within(dialog).findByText(
        /^3 comments, 2 files,? and 1 subtask go to #70\.$/,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "The pending review of #12 will be closed, and undoing the merge does not reopen it.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(/The recurrence of #12 will be removed/),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "2 reminders relative to the dates of #12 will be removed.",
      ),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("note").textContent).toContain(
      "More people see #70 than #12",
    );
    expect(
      api.calls
        .filter((c) => c.path === "/api/v1/tasks/12/merge")
        .map((c) => c.body),
    ).toEqual([{ intoId: "70", dryRun: true }]);

    // NOTE: a merge that shows the task to more people waits for that to be confirmed, and only
    // then sends the dry run's key as `confirmAudience` (Codex r2 and r3 on #1338).
    const mergeButton = within(dialog).getByRole("button", {
      name: /Merge into #70/,
    }) as HTMLButtonElement;
    expect(mergeButton.disabled).toBe(true);
    fireEvent.click(
      within(dialog).getByRole("checkbox", {
        name: "I understand that more people will read it",
      }),
    );
    expect(mergeButton.disabled).toBe(false);
    fireEvent.click(mergeButton);
    expect(await screen.findByText("#12 merged into #70")).toBeInTheDocument();
    expect(
      api.calls
        .filter((c) => c.path === "/api/v1/tasks/12/merge")
        .map((c) => c.body),
    ).toEqual([
      { intoId: "70", dryRun: true },
      { intoId: "70", confirmAudience: "readers-of-70" },
    ]);
    // NOTE: the panel follows the merged task to the one it went into.
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/70"),
    );

    const toast = screen
      .getByText("#12 merged into #70")
      .closest("li") as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(
        api.calls
          .filter((c) => c.path === "/api/v1/tasks/12/unmerge")
          .map((c) => c.body),
      ).toEqual([{ intoId: "70" }]),
    );
    // NOTE: the notice of the merge on the target leaves for the task the undo brought back.
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/12"),
    );
  });

  // NOTE: fazer-ai/projects#1415. The undo used to find no notice to retire until the target was read.
  test("the toast's Undo before the target is read goes back to the task it brought back", async () => {
    const gate = deferred();
    setup({
      dryRun: () => preview(),
      heldRead: (id) => (id === "70" ? gate.promise : undefined),
    });
    const dialog = await pickSeventy();
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    );
    const toast = (await screen.findByText("#12 merged into #70")).closest(
      "li",
    ) as HTMLElement;
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/70"),
    );
    expect(screen.queryByText("#12 was merged here")).toBeNull();
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await screen.findByText("Merge undone");
    gate.resolve();
    await screen.findByDisplayValue("Login quebra no Safari");
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
    expect(screen.queryByText("#12 was merged here")).toBeNull();
  });

  // NOTE: the read asked for before the undo still says merged, and lands after it, on its own: the
  // reread the undo asks for is still out, as on a slow network.
  test("the toast's Undo before the merged task is read again stays on it, and merging the two again shows the notice", async () => {
    const stale = deferred();
    const fresh = deferred();
    let gate: { promise: Promise<void> } | null = stale;
    const api = setup({
      dryRun: () => preview(),
      heldRead: (id) => (id === "12" ? gate?.promise : undefined),
    });
    const mergeIntoSeventy = async () => {
      const dialog = await pickSeventy();
      await within(dialog).findByText(
        /No comments, files or subtasks go to #70/,
      );
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Merge into #70/ }),
      );
    };
    const readsOfTwelve = () =>
      api.calls.filter(
        (call) => call.method === "GET" && call.path === "/api/v1/tasks/12",
      ).length;
    await mergeIntoSeventy();
    const toast = (await screen.findByText("#12 merged into #70")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await screen.findByText("Merge undone");
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
    const before = readsOfTwelve();
    gate = fresh;
    await act(async () => {
      stale.resolve();
      await waitFor(() => expect(readsOfTwelve()).toBeGreaterThan(before));
    });
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
    gate = null;
    fresh.resolve();
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
    expect(screen.queryByText("#12 was merged here")).toBeNull();

    await mergeIntoSeventy();
    await screen.findByText("#12 was merged here");
    expect(screen.getByTestId("location").textContent).toBe("/t/70");
  });

  // NOTE: the redirect was asked for before the undo, and the question about the draft holds it.
  test("the toast's Undo while the redirect asks about a draft stays on the task it brought back after Discard", async () => {
    setup({ dryRun: () => preview(), host: true });
    const dialog = await pickSeventy();
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    fireEvent.change(screen.getByDisplayValue("Login quebra no Safari"), {
      target: { value: "Rascunho na origem" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    );
    const toast = (await screen.findByText("#12 merged into #70")).closest(
      "li",
    ) as HTMLElement;
    await screen.findByText("Discard changes?");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await screen.findByText("Merge undone");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    });
    await screen.findByDisplayValue("Login quebra no Safari");
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
    expect(screen.queryByText("#12 was merged here")).toBeNull();
  });

  // NOTE: the connection drops right after the undo, and the copy was kept while the task was merged.
  test.each(["toast", "notice"])(
    "the %s's Undo stays on the task it brought back when only its offline copy answers",
    async (from) => {
      let undone = false;
      // NOTE: after the undos of the tests before this one, which the page still remembers.
      const copiedAt = tick();
      const api = setup({
        dryRun: () => preview(),
        readAfterMerge: (task) =>
          undone && task.id === "12"
            ? new Response(
                JSON.stringify({
                  ...task,
                  merged: true,
                  mergedInto: { id: "70", title: "Login falha no Safari" },
                }),
                {
                  status: 200,
                  headers: {
                    "Content-Type": "application/json",
                    [OFFLINE_CACHED_HEADER]: "2026-12-20T12:00:00.000Z",
                    [OFFLINE_READ_STAMP_HEADER]: String(copiedAt),
                  },
                },
              )
            : undefined,
      });
      const dialog = await pickSeventy();
      await within(dialog).findByText(
        /No comments, files or subtasks go to #70/,
      );
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Merge into #70/ }),
      );
      const text =
        from === "toast" ? "#12 merged into #70" : "#12 was merged here";
      await screen.findByText("#12 was merged here");
      const place = (await screen.findByText(text)).closest(
        from === "toast" ? "li" : "[role=status]",
      ) as HTMLElement;
      undone = true;
      fireEvent.click(within(place).getByRole("button", { name: "Undo" }));
      await screen.findByDisplayValue("Login quebra no Safari");
      await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
      expect(screen.getByTestId("location").textContent).toBe("/t/12");
      expect(
        api.calls.some((call) => call.path === "/api/v1/tasks/12/unmerge"),
      ).toBe(true);
    },
  );

  test("a preview the merge would refuse says why, and Merge stays off", async () => {
    setup({
      dryRun: () =>
        preview({ widensAudience: true, allowed: false, refusal: "privacy" }),
    });
    const dialog = await pickSeventy();
    expect((await within(dialog).findByRole("alert")).textContent).toBe(
      "Only the owner of the project of #12 or an admin can merge it into a task more people see.",
    );
    expect(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    ).toBeDisabled();
  });

  test("a refusal of the merge itself is told in words, the dialog stays open, and no code reaches the screen", async () => {
    setup({
      dryRun: () => preview(),
      merge: () =>
        reply(409, {
          error:
            "A file is still being sent to this task. Wait for it to finish and try again",
          code: "uploads_pending",
        }),
    });
    const dialog = await pickSeventy();
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    );
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe(
      "A file is still being sent to this task. Wait for it to finish and try again",
    );
    expect(alert.textContent).not.toMatch(/uploads_pending|409/);
    expect(screen.queryByText("#12 merged into #70")).toBeNull();
    expect(
      screen.getByRole("dialog", { name: /Merge #12 into…/ }),
    ).toBeTruthy();
  });

  test("a dry run the server refuses (the task already merged) is told in words", async () => {
    setup({
      dryRun: () =>
        reply(409, {
          error:
            "This task was merged into another: it cannot be changed, merged again or receive another task",
          code: "merged",
        }),
    });
    const dialog = await pickSeventy();
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toBe(
      "This task was merged into another: it cannot be changed, merged again or receive another task",
    );
    expect(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    ).toBeDisabled();
  });
});

describe("Merge into… after the first review (Codex r1 on #1338)", () => {
  test("the preview also says what the merge writes on the target: the description, the empty fields, the links removed and the followers", async () => {
    setup({
      dryRun: () =>
        preview({
          moves: {
            ...EMPTY_MOVES,
            linksDropped: { count: 1, items: [] },
            subscribersAdded: 2,
            agentSessions: 1,
            reminders: 1,
            fieldsFilled: ["startAt", "dueAt", "allDay", "timezone"],
            description: true,
          },
        }),
    });
    const dialog = await pickSeventy();
    expect(
      await within(dialog).findByText(
        /^1 agent session and 1 reminder go to #70\.$/,
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "The description of #12 is added at the end of the description of #70.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "Empty fields of #70 take the value of #12: start date and due date.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText(
        "1 link of #12 is removed: a link between the two tasks, one #70 already has, or the one that makes #12 a subtask when #70 is already a subtask of another task.",
      ),
    ).toBeInTheDocument();
    expect(
      within(dialog).getByText("2 people who follow #12 start following #70."),
    ).toBeInTheDocument();
  });

  test("a quick search shows no loading rows, and the list on screen stays while the next text loads", async () => {
    setup({ dryRun: () => preview() });
    await screen.findByDisplayValue("Login quebra no Safari");
    fireEvent.click(screen.getByRole("button", { name: /Merge into…/ }));
    const dialog = await screen.findByRole("dialog", {
      name: /Merge #12 into…/,
    });
    const box = within(dialog).getByRole("searchbox", {
      name: /Search the task that stays/,
    });
    fireEvent.change(box, { target: { value: "Safari" } });
    expect(within(dialog).queryByRole("status")).toBeNull();
    await within(dialog).findByRole("list", { name: "Tasks found" });
    expect(within(dialog).queryByRole("status")).toBeNull();

    fireEvent.change(box, { target: { value: "Login" } });
    expect(
      within(dialog).getByRole("list", { name: "Tasks found" }),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole("status")).toBeNull();
  });

  test("with nothing typed the dialog lists the project's latest tasks, on opening and after the search is cleared (#1347)", async () => {
    const source = makeTask({ id: "12", title: "Login quebra no Safari" });
    // NOTE: ten fill the list, so the source has to be left out before the cut.
    const recent = Array.from({ length: 10 }, (_, i) =>
      makeTask({ id: String(80 + i), title: "Atualizada agora" }),
    );
    // NOTE: they all sit in this task's project, so its name is left out of the row; a search's
    // rows say theirs.
    const expected = recent.map((task) => `#${task.id}Atualizada agora`);
    const elsewhere = makeTask({
      id: "70",
      title: "De outro projeto",
      project: { id: "44", title: "Fechamento", kind: "STANDARD" },
    });
    const bodies: Record<string, unknown>[] = [];
    setup({
      dryRun: () => preview(),
      search: (body) => {
        bodies.push(body);
        const { field, value } = body.filter as {
          field: string;
          value: string;
        };
        const data =
          field === "project"
            ? [source, ...recent]
            : value === "outro"
              ? [elsewhere]
              : [];
        return { data, total: data.length };
      },
    });
    await screen.findByDisplayValue("Login quebra no Safari");
    fireEvent.click(screen.getByRole("button", { name: /Merge into…/ }));
    const dialog = await screen.findByRole("dialog", {
      name: /Merge #12 into…/,
    });
    const listed = async () => {
      const list = await within(dialog).findByRole("list", {
        name: "Tasks found",
      });
      return within(list)
        .getAllByRole("button")
        .map((row) => row.textContent);
    };
    expect(await listed()).toEqual(expected);
    expect(bodies[0]).toMatchObject({
      filter: { field: "project", op: "eq", value: source.projectId },
      sort: [{ field: "updatedAt", dir: "desc" }],
    });

    const box = within(dialog).getByRole("searchbox");
    fireEvent.change(box, { target: { value: "zzz" } });
    expectEmptyState(await within(dialog).findByText("Nothing found"));
    fireEvent.change(box, { target: { value: "outro" } });
    expect(await listed()).toEqual(["#70De outro projetoFechamento"]);
    fireEvent.change(box, { target: { value: "" } });
    await waitFor(async () => expect(await listed()).toEqual(expected));
  });

  test("the latest tasks follow the project the task moves to, and closing asks for no further page (#1480)", async () => {
    const inProject = (id: string, project: string) =>
      makeTask({ id, title: `Do projeto ${project}`, projectId: project });
    const asked: [string, number][] = [];
    const held = deferred();
    let hold = false;
    const api = setup({
      dryRun: () => preview(),
      search: async (body) => {
        const { value } = body.filter as { value: string };
        asked.push([value, body.offset as number]);
        if (hold) await held.promise;
        return { data: [inProject("81", value)], total: hold ? 100 : 1 };
      },
    });
    await screen.findByDisplayValue("Login quebra no Safari");
    const openDialog = async () => {
      fireEvent.click(screen.getByRole("button", { name: /Merge into…/ }));
      return screen.findByRole("dialog", { name: /Merge #12 into…/ });
    };
    const dialog = await openDialog();
    const before = api.source.projectId;
    await within(dialog).findByText(`Do projeto ${before}`);
    api.source.projectId = "44";
    fireEvent.focus(window);
    await within(dialog).findByText("Do projeto 44");
    expect(asked).toEqual([
      [before, 0],
      ["44", 0],
    ]);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    hold = true;
    const again = await openDialog();
    await waitFor(() => expect(asked).toHaveLength(3));
    fireEvent.click(within(again).getByRole("button", { name: "Cancel" }));
    await act(async () => held.resolve());
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    await act(async () => {});
    expect(asked).toHaveLength(3);
  });

  test("a project with no other task invites to type instead of saying nothing was found (#1347)", async () => {
    const source = makeTask({ id: "12", title: "Login quebra no Safari" });
    setup({
      dryRun: () => preview(),
      search: () => ({ data: [source], total: 1 }),
    });
    await screen.findByDisplayValue("Login quebra no Safari");
    fireEvent.click(screen.getByRole("button", { name: /Merge into…/ }));
    const dialog = await screen.findByRole("dialog", {
      name: /Merge #12 into…/,
    });
    expect(
      await within(dialog).findByText(/Type part of the title or the number/),
    ).toBeVisible();
    expect(within(dialog).queryByText("Nothing found")).toBeNull();
  });

  test("a merge whose answer was lost but that landed is told as merged, with its Undo", async () => {
    setup({
      dryRun: () => preview(),
      merge: () => cutMidBody(200, { task: {}, moved: {}, ends: {} }),
      landsBeforeAnswer: true,
    });
    const dialog = await pickSeventy();
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    );
    const toast = (await screen.findByText("#12 merged into #70")).closest(
      "li",
    ) as HTMLElement;
    expect(within(toast).getByRole("button", { name: "Undo" })).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#1341.
  const WAITING =
    /^#(12|70) has changes made on this device that have not reached the server yet\./;
  const sentTo = (api: ReturnType<typeof setup>) =>
    api.calls.filter((c) => c.path === "/api/v1/tasks/12/merge").length;

  test.each(["12", "70"])(
    "a write of #%s waiting on this device holds the check and the merge, and once it is sent the merge is checked and goes (bug: a passage deleted offline copied into the target)",
    async (id) => {
      const api = setup({ dryRun: () => preview() });
      await screen.findByDisplayValue("Login quebra no Safari");
      await act(() => editOffline(id, "Login"));
      const dialog = await pickSeventy();
      const told = await within(dialog).findByText(WAITING);
      expect(told.textContent).toStartWith(`#${id} has`);
      // NOTE: the check it refused says the same, and is told once, never as an error.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(within(dialog).getAllByText(WAITING)).toHaveLength(1);
      expect(within(dialog).queryByRole("alert")).toBeNull();
      const button = within(dialog).getByRole("button", {
        name: /Merge into #70/,
      }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      expect(sentTo(api)).toBe(0);

      await reconnect(id);
      await within(dialog).findByText(
        /No comments, files or subtasks go to #70/,
      );
      expect(within(dialog).queryByText(WAITING)).toBeNull();
      fireEvent.click(button);
      expect(await screen.findByText("#12 merged into #70")).toBeTruthy();
      expect(sentTo(api)).toBe(2);
    },
  );

  test("someone else signing in while a write holds the merge ends it: the merge is not checked again as them", async () => {
    const api = setup({ dryRun: () => preview() });
    await screen.findByDisplayValue("Login quebra no Safari");
    await act(() => editOffline("12", "Login"));
    const dialog = await pickSeventy();
    await within(dialog).findByText(WAITING);
    await act(() => setOfflineUser("8"));
    await within(dialog).findByText(
      /^Someone else signed in on this browser since this merge was checked/,
    );
    expect(within(dialog).queryByText(WAITING)).toBeNull();
    expect(
      (
        within(dialog).getByRole("button", {
          name: /Merge into #70/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(sentTo(api)).toBe(0);
  });

  test("a write kept after the check takes the preview away and turns Merge off", async () => {
    const api = setup({ dryRun: () => preview() });
    const dialog = await pickSeventy();
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    await act(() => editOffline("12", "Login"));
    await within(dialog).findByText(WAITING);
    expect(
      within(dialog).queryByText(/No comments, files or subtasks go/),
    ).toBeNull();
    expect(
      (
        within(dialog).getByRole("button", {
          name: /Merge into #70/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(sentTo(api)).toBe(1);
  });

  test("a waiting write the server refuses still holds the merge, says so, and lets it go once the person decides", async () => {
    const api = setup({ dryRun: () => preview() });
    await screen.findByDisplayValue("Login quebra no Safari");
    await act(() => editOffline("70", "Login"));
    const dialog = await pickSeventy();
    await within(dialog).findByText(WAITING);
    await reconnectRefused("70");
    await within(dialog).findByText(/^#70 has a change that was not saved\./);
    expect(within(dialog).queryByText(WAITING)).toBeNull();
    expect(
      (
        within(dialog).getByRole("button", {
          name: /Merge into #70/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(sentTo(api)).toBe(0);
    await dismissRefused("70");
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
  });

  test("the check waits for a write of either task still on its way", async () => {
    const saved = deferred<void>();
    const api = setup({ dryRun: () => preview(), patch: () => saved.promise });
    await screen.findByDisplayValue("Login quebra no Safari");
    const write = patchFields("70", { priority: 2 });
    const dialog = await pickSeventy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(sentTo(api)).toBe(0);
    await act(async () => {
      saved.resolve();
      await write;
    });
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    expect(sentTo(api)).toBe(1);
  });

  // NOTE: fazer-ai/projects#1677.
  test("a write the check waited for that fails is named, with nothing from before it shown", async () => {
    const saved = deferred<void>();
    const api = setup({
      dryRun: () => preview(),
      patch: () =>
        saved.promise.then(() => {
          throw new Error("500");
        }),
    });
    await screen.findByDisplayValue("Login quebra no Safari");
    const write = patchFields("70", { priority: 2 }).catch(() => {});
    const dialog = await pickSeventy();
    await act(async () => {
      saved.resolve();
      await write;
    });
    await within(dialog).findByText(/^A change to #70 could not be saved/);
    expect(
      within(dialog).queryByText(/No comments, files or subtasks/),
    ).toBeNull();
    expect(sentTo(api)).toBe(0);
  });

  test("a failed edit stays named when the end of another task's hold checks the merge again, until the task is chosen again", async () => {
    const saved = deferred<void>();
    const api = setup({
      dryRun: () => preview(),
      patch: () =>
        saved.promise.then(() => reply(500, { error: "Internal error" })),
    });
    await screen.findByDisplayValue("Login quebra no Safari");
    await act(() => signInOffline());
    const write = patchFields("12", { priority: 2 }).catch(() => {});
    await act(() => editOffline("70", "Login falha no Safari"));
    const dialog = await pickSeventy();
    await act(async () => {
      saved.resolve();
      await write;
    });
    await within(dialog).findByText(/^#70 has changes made on this device/);
    await reconnect("70");
    await within(dialog).findByText(/^A change to #12 could not be saved/);
    expect(sentTo(api)).toBe(0);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Choose another task" }),
    );
    fireEvent.click(await within(dialog).findByRole("button", { name: /#70/ }));
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    expect(sentTo(api)).toBe(1);
  });

  test("a dry run from a server that says nothing of the audience is refused, and no merge is sent (bug: a personal task shown to the admins with no warning)", async () => {
    const api = setup({
      dryRun: () => {
        const { audienceKey: _unknown, ...old } = preview();
        return old;
      },
    });
    const dialog = await pickSeventy();
    await within(dialog).findByText(
      /^The server is on a version that cannot say who would read/,
    );
    expect(
      (
        within(dialog).getByRole("button", {
          name: /Merge into #70/,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(sentTo(api)).toBe(1);
  });

  test("the merge sends the audience key only once the wider audience is confirmed, and a 409 audience_unconfirmed reads the merge again and asks again (Codex r2 on #1338)", async () => {
    let widens = false;
    const api = setup({
      dryRun: () => preview({ widensAudience: widens }),
      merge: (body) => {
        if (body.confirmAudience === "readers-of-70") return undefined;
        // NOTE: the target went where more people see it after the first check.
        widens = true;
        return reply(409, {
          error:
            "This merge would show the task's comments and files to people who cannot see it now.",
          code: "audience_unconfirmed",
        });
      },
    });
    const dialog = await pickSeventy();
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    expect(within(dialog).queryByRole("note")).toBeNull();
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    );
    expect(
      await within(dialog).findByText(
        "Who sees these tasks changed since the check. Read the merge again before confirming it.",
      ),
    ).toBeInTheDocument();
    const note = await within(dialog).findByRole("note");
    expect(note.textContent).toContain("More people see #70 than #12");
    const mergeButton = within(dialog).getByRole("button", {
      name: /Merge into #70/,
    }) as HTMLButtonElement;
    expect(mergeButton.disabled).toBe(true);
    fireEvent.click(
      within(note).getByRole("checkbox", {
        name: "I understand that more people will read it",
      }),
    );
    fireEvent.click(mergeButton);
    expect(await screen.findByText("#12 merged into #70")).toBeInTheDocument();
    expect(
      api.calls
        .filter((c) => c.path === "/api/v1/tasks/12/merge")
        .map((c) => c.body),
    ).toEqual([
      { intoId: "70", dryRun: true },
      { intoId: "70" },
      { intoId: "70", dryRun: true },
      { intoId: "70", confirmAudience: "readers-of-70" },
    ]);
  });

  test("the cycle refusal names no direction the merge does not have (Codex r2 on #1338)", async () => {
    setup({
      dryRun: () => preview({ allowed: false, refusal: "cycle" }),
    });
    const dialog = await pickSeventy();
    expect(
      await within(dialog).findByText(
        "The merge would make #70 a subtask of itself, because one of the two tasks sits above the other among the subtasks.",
      ),
    ).toBeInTheDocument();
  });

  test("the confirmation names the tasks by the titles the dry run read, not the search result's (Codex r2 on #1338)", async () => {
    setup({
      dryRun: () =>
        preview({
          source: { id: "12", title: "Fonte renomeada" },
          target: { id: "70", title: "Alvo renomeado" },
        }),
    });
    const dialog = await pickSeventy();
    expect(
      await within(dialog).findByText(/#12 goes into #70 Alvo renomeado,/),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(/Login falha no Safari/)).toBeNull();
    expect(screen.getByText("Fonte renomeada")).toBeInTheDocument();
  });

  test("a lost merge answer checked against the offline copy is told as unconfirmed, never as not merged (Codex r2 on #1338)", async () => {
    setup({
      dryRun: () => preview(),
      merge: () => cutMidBody(200, { task: {}, moved: {}, ends: {} }),
      readAfterMerge: (task) =>
        new Response(JSON.stringify(task), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            [OFFLINE_CACHED_HEADER]: "2026-12-20T12:00:00.000Z",
          },
        }),
    });
    const dialog = await pickSeventy();
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    );
    expect(
      await within(dialog).findByText(
        /The server did not confirm the merge, and #12 could not be read to check it/,
      ),
    ).toBeInTheDocument();
  });

  test("the results keep the loading rows' height once they were shown (Codex r2 on #1338)", async () => {
    const gate = deferred<void>();
    const source = makeTask({ id: "12", title: "Login quebra no Safari" });
    setup({
      dryRun: () => preview(),
      search: async () => {
        await gate.promise;
        return { data: [source], total: 1 };
      },
    });
    await screen.findByDisplayValue("Login quebra no Safari");
    fireEvent.click(screen.getByRole("button", { name: /Merge into…/ }));
    const dialog = await screen.findByRole("dialog", {
      name: /Merge #12 into…/,
    });
    fireEvent.change(
      within(dialog).getByRole("searchbox", {
        name: /Search the task that stays/,
      }),
      { target: { value: "Safari" } },
    );
    await within(dialog).findByRole("status");
    gate.resolve();
    expectEmptyState(await within(dialog).findByText("Nothing found"));
    expect(dialog.querySelector("[data-typeahead-held]")).not.toBeNull();
  });

  describe("the toast's Undo while the target holds a draft (Codex r2 on #1338)", () => {
    async function mergedWithDraft(from: "toast" | "notice" = "toast") {
      setup({ dryRun: () => preview(), host: true });
      const dialog = await pickSeventy();
      await within(dialog).findByText(
        /No comments, files or subtasks go to #70/,
      );
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Merge into #70/ }),
      );
      const toast = (await screen.findByText("#12 merged into #70")).closest(
        "li",
      ) as HTMLElement;
      await waitFor(() =>
        expect(screen.getByTestId("location").textContent).toBe("/t/70"),
      );
      expect(
        await screen.findByText("#12 was merged here"),
      ).toBeInTheDocument();
      fireEvent.change(
        await screen.findByDisplayValue("Login falha no Safari"),
        { target: { value: "Rascunho no alvo" } },
      );
      const place =
        from === "toast"
          ? toast
          : (screen
              .getByText("#12 was merged here")
              .closest("[role=status]") as HTMLElement);
      fireEvent.click(within(place).getByRole("button", { name: "Undo" }));
      expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    }

    test("Keep editing stays on the target with the draft, and the notice of the undone merge is gone", async () => {
      await mergedWithDraft();
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      await waitFor(() =>
        expect(screen.queryByText("Discard changes?")).toBeNull(),
      );
      expect(screen.getByTestId("location").textContent).toBe("/t/70");
      expect(screen.getByDisplayValue("Rascunho no alvo")).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.queryByText("#12 was merged here")).toBeNull(),
      );
    });

    test("Discard leaves for the task the undo brought back", async () => {
      await mergedWithDraft();
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.getByTestId("location").textContent).toBe("/t/12"),
      );
    });

    // NOTE: fazer-ai/projects#1415. Discard remounts the panel, and the undo is only sent then.
    test("Discard after the notice's own Undo leaves for the task it brought back", async () => {
      await mergedWithDraft("notice");
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.getByTestId("location").textContent).toBe("/t/12"),
      );
      await screen.findByDisplayValue("Login quebra no Safari");
      expect(screen.queryByText("#12 was merged here")).toBeNull();
    });
  });

  // NOTE: fazer-ai/projects#1415. The entry the merge left in the history still says "merged from".
  test("coming back to the target after the merge was undone from another page shows no notice of it", async () => {
    setup({ dryRun: () => preview(), host: true });
    const dialog = await pickSeventy();
    await within(dialog).findByText(/No comments, files or subtasks go to #70/);
    fireEvent.click(
      within(dialog).getByRole("button", { name: /Merge into #70/ }),
    );
    const toast = (await screen.findByText("#12 merged into #70")).closest(
      "li",
    ) as HTMLElement;
    await screen.findByText("#12 was merged here");
    fireEvent.click(screen.getByText("history back"));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/"),
    );
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await screen.findByText("Merge undone");
    fireEvent.click(screen.getByText("history forward"));
    await screen.findByDisplayValue("Login quebra no Safari");
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
    expect(screen.queryByText("#12 was merged here")).toBeNull();
  });

  describe("the account that asked for the preview (Codex r3 on #1338)", () => {
    // NOTE: where the offline layer keeps who is signed in on this browser (`offlineCache.ts`), which
    // `submittedBy` compares before each write.
    const USER_KEY = "@app:offline-user";
    afterEach(() => {
      try {
        localStorage.removeItem(USER_KEY);
      } catch {}
    });

    test("a merge previewed as one account sends nothing once another signed in", async () => {
      localStorage.setItem(USER_KEY, "1");
      const api = setup({ dryRun: () => preview() });
      const dialog = await pickSeventy();
      await within(dialog).findByText(
        /No comments, files or subtasks go to #70/,
      );
      localStorage.setItem(USER_KEY, "2");
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Merge into #70/ }),
      );
      expect(
        await within(dialog).findByText(
          /^Someone else signed in on this browser since this merge was checked, so nothing was sent\./,
        ),
      ).toBeInTheDocument();
      expect(
        api.calls
          .filter((c) => c.path === "/api/v1/tasks/12/merge")
          .map((c) => c.body),
      ).toEqual([{ intoId: "70", dryRun: true }]);
    });

    test("the toast's Undo sends nothing once another account signed in after the merge", async () => {
      localStorage.setItem(USER_KEY, "1");
      const api = setup({ dryRun: () => preview() });
      const dialog = await pickSeventy();
      await within(dialog).findByText(
        /No comments, files or subtasks go to #70/,
      );
      fireEvent.click(
        within(dialog).getByRole("button", { name: /Merge into #70/ }),
      );
      const toast = (await screen.findByText("#12 merged into #70")).closest(
        "li",
      ) as HTMLElement;
      localStorage.setItem(USER_KEY, "2");
      fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
      expect(
        await findToast(
          "Undo stopped: someone else signed in on this browser. Still merged: #12.",
        ),
      ).toBeInTheDocument();
      expect(
        api.calls.filter((c) => c.path === "/api/v1/tasks/12/unmerge"),
      ).toEqual([]);
    });
  });
});
