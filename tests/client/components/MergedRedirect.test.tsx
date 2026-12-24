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
import { ToastProvider } from "@/client/components/Toast";
import {
  resetConfirmedTasksForTests,
  TaskPanelBody,
} from "@/client/components/tasks/TaskPanelBody";
import { MeContext } from "@/client/contexts/MeContext";
import {
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { resetOfflineQueueForTests } from "@/client/lib/offlineQueue";
import { resetPendingTicksForTests } from "@/client/lib/pendingTicks";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import {
  deferred,
  type FakeReply,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import { makeTask } from "../utils/taskFixture";
import { raiseWaitCeiling } from "../utils/waitCeiling";

// NOTE: fazer-ai/projects#1241. The address of a merged task opens the task it was merged into, with
// a notice naming the merged one and its undo.

function RoutedPanel() {
  const { id } = useParams();
  return <TaskPanelBody taskId={id as string} />;
}

function Reread() {
  const { invalidate } = useTasksLive();
  return (
    <button type="button" onClick={() => void invalidate()}>
      reread
    </button>
  );
}

function OpenTwelve() {
  const navigate = useNavigate();
  return (
    <button type="button" onClick={() => navigate("/t/12")}>
      open-12
    </button>
  );
}

// NOTE: a link inside the panel copies the history state to the task it opens (`openTaskAt`).
function OpenEighty() {
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <button
      type="button"
      onClick={() => navigate("/t/80", { state: location.state })}
    >
      open-80
    </button>
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

raiseWaitCeiling();

let restore: (() => void) | null = null;
// NOTE: the panel keeps what it showed per task id at module level: left behind, a later file's row
// of the same id would read it.
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
  resetConfirmedTasksForTests();
  resetPendingTicksForTests();
  resetOfflineQueueForTests();
});

function open(
  tasks: Record<string, Task>,
  unmerged: () => undefined | FakeReply | Promise<undefined | FakeReply>,
  initial = "/t/12",
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({
      overdue: 0,
      today: 0,
      inProgress: 0,
      upcoming: 0,
    }),
    "GET /api/v1/tasks/:id": (call) =>
      tasks[call.path.split("/").pop() as string] as Task,
    "GET /api/v1/statuses": () => ({ data: [] }),
    "GET /api/v1/labels": () => ({ data: [] }),
    "POST /api/v1/tasks/:id/unmerge": async (call) => {
      const refused = await unmerged();
      if (refused) return refused;
      const id = call.path.split("/")[4] as string;
      return {
        task: { ...(tasks[id] as Task), mergedInto: null, merged: false },
        kept: [],
      };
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
    <MemoryRouter initialEntries={[initial]}>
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
              <Reread />
              <OpenTwelve />
              <OpenEighty />
              <Modal modal={controller} variant="side" title="Task">
                <Routes>
                  <Route path="/t/:id" element={<RoutedPanel />} />
                </Routes>
              </Modal>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
      <LocationProbe />
    </MemoryRouter>,
  );
  return api;
}

describe("a merged task's address", () => {
  test("leads to the task it was merged into, which says so and offers the undo", async () => {
    let undone = false;
    const source = makeTask({
      id: "12",
      title: "Login quebra no Safari",
      mergedInto: { id: "70", title: "Login falha no Safari" },
      merged: true,
    });
    const target = makeTask({ id: "70", title: "Login falha no Safari" });
    const api = open({ "12": source, "70": target }, () => {
      undone = true;
      source.mergedInto = null;
      source.merged = false;
    });
    await act(async () => {});

    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/70"),
    );
    expect(
      await screen.findByText(/#12 (was merged here|foi mesclada aqui)/),
    ).toBeInTheDocument();
    expect(
      await screen.findByDisplayValue("Login falha no Safari"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Undo|Desfazer/ }));
    await waitFor(() => expect(undone).toBe(true));
    // NOTE: the undo names the target the notice shows, so the server refuses it once the task's last
    // merge went elsewhere (fazer-ai/projects#1317).
    expect(
      api.calls
        .filter(
          (c) => c.method === "POST" && c.path === "/api/v1/tasks/12/unmerge",
        )
        .map((c) => c.body),
    ).toEqual([{ intoId: "70" }]);
    // NOTE: the source is back on its own: its address opens it, with no notice.
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/12"),
    );
    await waitFor(() =>
      expect(
        screen.queryByText(/#12 (was merged here|foi mesclada aqui)/),
      ).toBeNull(),
    );
  });

  test("a task that is not merged opens with no notice", async () => {
    open({ "12": makeTask({ id: "12", title: "Sozinha" }) }, () => {});
    expect(await screen.findByDisplayValue("Sozinha")).toBeInTheDocument();
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
    expect(screen.queryByRole("button", { name: /Undo|Desfazer/ })).toBeNull();
  });

  test("a merge found while a draft is being typed asks before leaving, and Keep editing keeps the draft (bug: the reread unmounting the panel and losing the draft)", async () => {
    const source = makeTask({ id: "12", title: "Login quebra no Safari" });
    const target = makeTask({ id: "70", title: "Login falha no Safari" });
    open({ "12": source, "70": target }, () => {});
    const title = await screen.findByDisplayValue("Login quebra no Safari");
    fireEvent.change(title, { target: { value: "Rascunho do título" } });

    source.mergedInto = { id: "70", title: "Login falha no Safari" };
    source.merged = true;
    fireEvent.click(screen.getByText("reread"));

    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(screen.getByDisplayValue("Rascunho do título")).toBeInTheDocument();
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard changes?")).toBeNull(),
    );
    expect(screen.getByDisplayValue("Rascunho do título")).toBeInTheDocument();
    expect(screen.getByTestId("location").textContent).toBe("/t/12");
  });

  test("the undo asks before it leaves a draft on the task it was merged into (bug: Undo navigating away from an unsaved draft)", async () => {
    let undone = false;
    const source = makeTask({
      id: "12",
      title: "Login quebra no Safari",
      mergedInto: { id: "70", title: "Login falha no Safari" },
      merged: true,
    });
    const target = makeTask({ id: "70", title: "Login falha no Safari" });
    const api = open({ "12": source, "70": target }, () => {
      undone = true;
    });
    const title = await screen.findByDisplayValue("Login falha no Safari");
    fireEvent.change(title, { target: { value: "Rascunho no alvo" } });

    fireEvent.click(screen.getByRole("button", { name: /Undo|Desfazer/ }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(undone).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard changes?")).toBeNull(),
    );
    expect(undone).toBe(false);
    expect(
      api.calls.some(
        (c) => c.method === "POST" && c.path === "/api/v1/tasks/12/unmerge",
      ),
    ).toBe(false);
    expect(screen.getByDisplayValue("Rascunho no alvo")).toBeInTheDocument();
  });

  test("the task is held still while the undo is in flight, so nothing can be typed that the undo would drop (bug: a draft begun during a slow undo lost)", async () => {
    const source = makeTask({
      id: "12",
      title: "Login quebra no Safari",
      mergedInto: { id: "70", title: "Login falha no Safari" },
      merged: true,
    });
    const target = makeTask({ id: "70", title: "Login falha no Safari" });
    const answer = deferred();
    open({ "12": source, "70": target }, async () => {
      await answer.promise;
      source.mergedInto = null;
      source.merged = false;
      return undefined;
    });
    const title = await screen.findByDisplayValue("Login falha no Safari");
    expect(title.closest("[inert]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Undo|Desfazer/ }));
    await waitFor(() => expect(title.closest("[inert]")).not.toBeNull());
    await act(async () => answer.resolve());
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/12"),
    );
  });

  test("an undo that answers after the panel moved to another task leaves the panel there (bug: a slow undo replacing the task the person opened since)", async () => {
    const source = makeTask({
      id: "12",
      title: "Login quebra no Safari",
      mergedInto: { id: "70", title: "Login falha no Safari" },
      merged: true,
    });
    const target = makeTask({ id: "70", title: "Login falha no Safari" });
    const other = makeTask({ id: "80", title: "Outra tarefa" });
    const answer = deferred();
    open({ "12": source, "70": target, "80": other }, async () => {
      await answer.promise;
      source.mergedInto = null;
      source.merged = false;
      return undefined;
    });
    await screen.findByDisplayValue("Login falha no Safari");
    fireEvent.click(screen.getByRole("button", { name: /Undo|Desfazer/ }));
    fireEvent.click(screen.getByText("open-80"));
    expect(await screen.findByDisplayValue("Outra tarefa")).toBeInTheDocument();
    await act(async () => answer.resolve());
    await act(async () => {});
    expect(screen.getByTestId("location").textContent).toBe("/t/80");
    expect(screen.getByDisplayValue("Outra tarefa")).toBeInTheDocument();
  });

  test("a task opened from the one a merged address led to shows no notice of that merge (bug: Undo offered for a merge into another task)", async () => {
    const source = makeTask({
      id: "12",
      title: "Login quebra no Safari",
      mergedInto: { id: "70", title: "Login falha no Safari" },
      merged: true,
    });
    const target = makeTask({ id: "70", title: "Login falha no Safari" });
    const other = makeTask({ id: "80", title: "Outra tarefa" });
    open({ "12": source, "70": target, "80": other }, () => undefined);
    expect(
      await screen.findByText(/#12 (was merged here|foi mesclada aqui)/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByText("open-80"));
    expect(await screen.findByDisplayValue("Outra tarefa")).toBeInTheDocument();
    expect(
      screen.queryByText(/#12 (was merged here|foi mesclada aqui)/),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Undo|Desfazer/ })).toBeNull();
  });

  test("a refused undo after Discard says why and leaves the guard standing (bug: a 409 swallowed and the draft unguarded)", async () => {
    const source = makeTask({
      id: "12",
      title: "Login quebra no Safari",
      mergedInto: { id: "70", title: "Login falha no Safari" },
      merged: true,
    });
    const target = makeTask({ id: "70", title: "Login falha no Safari" });
    open({ "12": source, "70": target }, () =>
      reply(409, {
        error: "O destino foi mesclado depois",
        code: "target_merged",
      }),
    );
    const title = await screen.findByDisplayValue("Login falha no Safari");
    fireEvent.change(title, { target: { value: "Rascunho no alvo" } });
    fireEvent.click(screen.getByRole("button", { name: /Undo|Desfazer/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));

    expect(
      await screen.findByText("O destino foi mesclado depois"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("location").textContent).toBe("/t/70");
    fireEvent.change(screen.getByDisplayValue(/Rascunho no alvo|Login falha/), {
      target: { value: "Outro rascunho" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Undo|Desfazer/ }));
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
  });

  test("a merged task opened again from the panel redirects again (bug: the second visit stuck on a skeleton)", async () => {
    const source = makeTask({
      id: "12",
      title: "Login quebra no Safari",
      mergedInto: { id: "70", title: "Login falha no Safari" },
      merged: true,
    });
    const target = makeTask({ id: "70", title: "Login falha no Safari" });
    open({ "12": source, "70": target }, () => undefined);
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/70"),
    );
    fireEvent.click(screen.getByText("open-12"));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/70"),
    );
    expect(
      await screen.findByDisplayValue("Login falha no Safari"),
    ).toBeInTheDocument();
  });
});
