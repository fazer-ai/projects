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
import { type ReactNode, useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { Modal, type ModalController } from "@/client/components/Modal";
import { ToastProvider } from "@/client/components/Toast";
import * as panelModule from "@/client/components/tasks/TaskPanelBody";
import { TaskPanelBody } from "@/client/components/tasks/TaskPanelBody";
import { TaskRow } from "@/client/components/tasks/TaskRow";
import { MeContext } from "@/client/contexts/MeContext";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
  type TasksSocket,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import {
  OFFLINE_CACHED_HEADER,
  setOfflineUser,
} from "@/client/lib/offlineCache";
import {
  resetOfflineQueueForTests,
  resolveTemporaryIdForTests,
} from "@/client/lib/offlineQueue";
import { resetPendingTicksForTests } from "@/client/lib/pendingTicks";
import { zonedIso } from "@/client/lib/taskDates";
import {
  patchFields,
  resetTaskMutationsForTests,
} from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import {
  LABEL_TITLE_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from "@/shared/text-limits";
import {
  answerLater,
  deferred,
  type FakeCall,
  fakeApiDelayMs,
  fakeCallsInFlight,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { UNPACED } from "../utils/livePace";
import { holdMidday } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";
import { findToast, toastText } from "../utils/toasts";
import { raiseWaitCeiling } from "../utils/waitCeiling";

const TZ = "America/Sao_Paulo";
const STATUSES = [
  {
    id: "2",
    workflowId: "1",
    name: "A fazer",
    category: "TODO",
    color: "#3b82f6",
    sortOrder: 1,
    isDefault: true,
    externalId: null,
  },
  {
    id: "4",
    workflowId: "1",
    name: "Em progresso",
    category: "IN_PROGRESS",
    color: "#f59e0b",
    sortOrder: 2,
    isDefault: false,
    externalId: null,
  },
];
const PEOPLE = [
  {
    id: "2",
    handle: "lucas",
    name: "Lucas Moreira",
    email: "lucas@example.com",
    kind: "HUMAN",
  },
  {
    id: "3",
    handle: "lucia",
    name: "Lúcia Andrade",
    email: "lucia@example.com",
    kind: "HUMAN",
  },
];

// NOTE: /people answers one kind when a `kind` is asked for, as the API does (fazer-ai/projects#211).
function ofKind<T extends { kind: string }>(call: FakeCall, people: T[]): T[] {
  const kind = call.query.get("kind");
  return kind ? people.filter((person) => person.kind === kind) : people;
}

// NOTE: what the API does with a date it is sent: a bare date is that whole day, stored as noon in
// the task's zone; an instant is that exact time. Both dates share the flag.
function asServerDates(body: Partial<Task>): Partial<Task> {
  const out: Partial<Task> = { ...body };
  for (const field of ["startAt", "dueAt"] as const) {
    const value = body[field];
    if (typeof value !== "string") continue;
    const bare = /^\d{4}-\d{2}-\d{2}$/.test(value);
    out[field] = bare ? `${value}T12:00:00-03:00` : value;
    out.allDay = bare;
  }
  return out;
}

// NOTE: lets a test close the panel (unmount it) while the provider and the fake API stay.
let closePanel: () => void = () => {};
// NOTE: or move it to another task.
let showTask: (id: string) => void = () => {};
// NOTE: or draw it again with nothing changed.
let redrawPanel: () => void = () => {};
function PanelSlot({ id }: { id: string }) {
  const [shown, setShown] = useState<string | null>(id);
  closePanel = () => setShown(null);
  showTask = setShown;
  const [, redraw] = useState(0);
  redrawPanel = () => redraw((n) => n + 1);
  return shown === null ? null : <TaskPanelBody taskId={shown} />;
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

holdMidday();

let restore: (() => void) | null = null;
let slowAnswers: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  slowAnswers?.();
  slowAnswers = null;
  resetTaskMutationsForTests();
  (
    panelModule as { resetConfirmedTasksForTests?: () => void }
  ).resetConfirmedTasksForTests?.();
  resetPendingTicksForTests();
  resetOfflineQueueForTests();
});

async function open(
  task: Task | null,
  routes: Parameters<typeof installFakeApi>[0] = {},
  id = task?.id ?? "1",
  probe: ReactNode = null,
  socket: TasksSocket | null = null,
) {
  let current = task;
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({
      overdue: 0,
      today: 0,
      inProgress: 0,
      upcoming: 0,
    }),
    "GET /api/v1/tasks/:id": () =>
      current ? current : reply(404, { error: "Task not found" }),
    "GET /api/v1/statuses": () => ({ data: STATUSES }),
    "GET /api/v1/labels": () => ({
      data: [{ id: "5", title: "fiscal", color: null }],
    }),
    "GET /api/v1/people": (call) => ({
      data: ofKind(call, PEOPLE),
      total: 2,
      limit: 8,
      offset: 0,
    }),
    "PATCH /api/v1/tasks/:id": (call) => {
      current = {
        ...(current as Task),
        ...asServerDates(call.body as Partial<Task>),
      };
      return current;
    },
    ...routes,
  });
  restore = api.restore;
  const onClose = mock(() => {});
  const controller: ModalController<void> = {
    isOpen: true,
    payload: undefined,
    open: () => {},
    close: onClose,
  };
  render(
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={socket} pace={UNPACED}>
              <Modal modal={controller} variant="side" title="Task">
                <PanelSlot id={id} />
              </Modal>
              {probe}
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
      <LocationProbe />
    </MemoryRouter>,
  );
  await act(async () => {});
  return {
    api,
    onClose,
    // NOTE: mutates what the fake server answers without going through the UI, so a test can play
    // "another tab (or a teammate) changed the task" and then trigger the same live reread a real
    // `tasks.changed` event would.
    setServerTask: (next: Task) => {
      current = next;
    },
  };
}

async function triggerLiveReload() {
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setTimeout(resolve, LIVE_DEBOUNCE_MS + 50));
  });
}

// NOTE: a live round and every read it caused answered (#400): for a test that counts reads after the
// round, which a slow runner answers after any fixed delay. Only where no call is held on purpose.
async function liveRoundSettled() {
  await triggerLiveReload();
  await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
  await act(async () => {});
}

describe("TaskPanelBody", () => {
  test("a task that does not exist, or an id that cannot be one, is not found", async () => {
    const { api } = await open(null, {}, "99");
    expect(
      await screen.findByText(/Task not found|Tarefa não encontrada/),
    ).toBeInTheDocument();
    cleanup();
    restore?.();
    const second = await open(null, {}, "abc");
    expect(
      screen.getByText(/Task not found|Tarefa não encontrada/),
    ).toBeInTheDocument();
    expect(
      second.api.calls.filter((c) => c.path.startsWith("/api/v1/tasks")),
    ).toHaveLength(0);
    expect(api.calls.some((c) => c.path === "/api/v1/tasks/99")).toBe(true);
  });

  test("the title is saved on Enter as a patch of the title alone; a blank or unchanged one is not sent", async () => {
    const { api } = await open(makeTask());
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "Pagar o DAS de setembro" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({ title: "Pagar o DAS de setembro" });
    expect(api.writes()[0]?.headers["idempotency-key"]).toBeTruthy();

    fireEvent.change(title, { target: { value: "   " } });
    fireEvent.blur(title);
    await act(async () => {});
    expect(api.writes()).toHaveLength(1);
    expect(title).toHaveValue("Pagar o DAS de setembro");

    // NOTE: the same title with spaces around it is no change.
    fireEvent.change(title, {
      target: { value: "  Pagar o DAS de setembro " },
    });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await act(async () => {});
    expect(api.writes()).toHaveLength(1);
    expect(title).toHaveValue("Pagar o DAS de setembro");
  });

  // NOTE: Codex r12 on #437. A save confirmed, then a reread that found no connection and answered
  // with the older copy: the panel keeps what the server confirmed.
  test("a reread answered by an older offline copy does not take back a saved title", async () => {
    const base = makeTask({
      title: "Antigo",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    let server = base;
    let fromCopy = false;
    await open(base, {
      "GET /api/v1/tasks/:id": () =>
        fromCopy
          ? new Response(JSON.stringify(base), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : server,
      "PATCH /api/v1/tasks/:id": (call) => {
        server = {
          ...server,
          ...(call.body as Partial<Task>),
          updatedAt: "2026-10-15T11:00:00.000Z",
        };
        return server;
      },
    });
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "Novo" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await waitFor(() => expect(title).toHaveValue("Novo"));
    await triggerLiveReload();
    fromCopy = true;
    await triggerLiveReload();
    await act(async () => {});
    expect(title).toHaveValue("Novo");
  });

  // NOTE: Codex r40 on #437. A write made outside the panel's own save (Complete, a board's edit)
  // answered with the whole task, then a reread answered by the older copy: the panel shows the write.
  test("a write outside the panel's save stands over an older copy at the reread", async () => {
    const base = makeTask({
      title: "Antigo",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    let fromCopy = false;
    await open(base, {
      "GET /api/v1/tasks/:id": () =>
        fromCopy
          ? new Response(JSON.stringify(base), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : base,
      "PATCH /api/v1/tasks/:id": (call) => {
        fromCopy = true;
        return {
          ...base,
          ...(call.body as Partial<Task>),
          updatedAt: "2026-10-15T11:00:00.000Z",
        };
      },
    });
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    await act(async () => {
      await patchFields(base.id, { title: "Do quadro" });
    });
    await triggerLiveReload();
    await act(async () => {});
    expect(title).toHaveValue("Do quadro");
  });

  // NOTE: Codex r44 on #437. The shared snapshot does not stand over a newer task already on screen.
  test("a newer task on screen is kept over an older shared snapshot at a reread from the copy", async () => {
    const base = makeTask({
      title: "v1",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    let mode: "server" | "copy" = "server";
    let server: Task = base;
    await open(base, {
      "GET /api/v1/tasks/:id": () =>
        mode === "copy"
          ? new Response(JSON.stringify(base), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : server,
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...base,
        ...(call.body as Partial<Task>),
        updatedAt: "2026-10-15T11:00:00.000Z",
      }),
    });
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    await act(async () => {
      await patchFields(base.id, { title: "v2" });
    });
    server = { ...base, title: "v3", updatedAt: "2026-10-15T12:00:00.000Z" };
    await triggerLiveReload();
    await act(async () => {});
    expect(title).toHaveValue("v3");
    mode = "copy";
    await triggerLiveReload();
    await act(async () => {});
    expect(title).toHaveValue("v3");
  });

  // NOTE: Codex r45 on #437. A panel save (v2), then a write outside it (v3), then rereads answered
  // by the copy (v1): every reread keeps v3.
  test("rereads from the copy keep the newest of the panel's save and a later write", async () => {
    const base = makeTask({
      title: "v1",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    let fromCopy = false;
    let version = 10;
    await open(base, {
      "GET /api/v1/tasks/:id": () =>
        fromCopy
          ? new Response(JSON.stringify(base), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : base,
      "PATCH /api/v1/tasks/:id": (call) => {
        fromCopy = true;
        version += 1;
        return {
          ...base,
          ...(call.body as Partial<Task>),
          updatedAt: `2026-10-15T${version}:00:00.000Z`,
        };
      },
    });
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "v2" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await waitFor(() => expect(title).toHaveValue("v2"));
    await act(async () => {
      await patchFields(base.id, { title: "v3" });
    });
    for (let i = 0; i < 3; i += 1) {
      await triggerLiveReload();
      await act(async () => {});
      expect(title).toHaveValue("v3");
    }
  });

  // NOTE: Codex r47 on #437. A panel save answered with a field another client changed: the panel
  // merges only its own field, the shared snapshot keeps the whole answer, and a task opened again
  // from the copy shows the whole answer.
  test("a task opened again from the copy shows the whole answer a save got, not only its own field", async () => {
    const taskA = makeTask({
      id: "1",
      title: "Tarefa A",
      priority: 0,
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    const taskB = makeTask({ id: "2", title: "Tarefa B" });
    let aFromCopy = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id": (call) => {
        if (call.path.endsWith("/2")) return taskB;
        return aFromCopy
          ? new Response(JSON.stringify(taskA), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : taskA;
      },
      "GET /api/v1/statuses": () => ({ data: STATUSES }),
      "GET /api/v1/labels": () => ({ data: [] }),
      "GET /api/v1/people": () => ({ data: [], total: 0, limit: 8, offset: 0 }),
      "PATCH /api/v1/tasks/:id": (call) => {
        aFromCopy = true;
        return {
          ...taskA,
          ...(call.body as Partial<Task>),
          priority: 3,
          updatedAt: "2026-10-15T11:00:00.000Z",
        };
      },
    });
    restore = api.restore;
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    function Harness({ id }: { id: string }) {
      return (
        <MemoryRouter>
          <ToastProvider>
            <TooltipPrimitive.Provider>
              <MeContext.Provider
                value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
              >
                <TasksLiveProvider enabled socket={null} pace={UNPACED}>
                  <Modal modal={controller} variant="side" title="Task">
                    <TaskPanelBody taskId={id} />
                  </Modal>
                </TasksLiveProvider>
              </MeContext.Provider>
            </TooltipPrimitive.Provider>
          </ToastProvider>
        </MemoryRouter>
      );
    }
    const { rerender } = render(<Harness id="1" />);
    await act(async () => {});
    const titleField = () =>
      screen.getByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(titleField(), { target: { value: "Tarefa A editada" } });
    fireEvent.blur(titleField());
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await act(async () => {});
    rerender(<Harness id="2" />);
    await waitFor(() => expect(titleField()).toHaveValue("Tarefa B"));
    const { getTaskSnapshot } = await import("@/client/lib/taskMutations");
    expect(
      (getTaskSnapshot("1") as (Task & { priority?: number }) | undefined)
        ?.priority,
    ).toBe(3);
    rerender(<Harness id="1" />);
    await act(async () => {});
    await act(async () => {});
    expect(titleField()).toHaveValue("Tarefa A editada");
    expect(
      screen.getByRole("combobox", { name: /Priority|Prioridade/ }),
    ).toHaveValue("3");
  });

  // NOTE: Codex r48 on #437. A save answered after the person changed lays nothing the next
  // person's panel would read.
  test("a save answered after the person changed is not what the next panel shows", async () => {
    const base = makeTask({
      title: "Antigo",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    const answer = deferred<Task>();
    const { api } = await open(base, {
      "GET /api/v1/tasks/:id": () => base,
      "PATCH /api/v1/tasks/:id": () => answer.promise,
    });
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "Novo" } });
    fireEvent.blur(title);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    const kept = await import("@/client/lib/confirmedTasks").catch(() => null);
    kept?.clearConfirmedTasks();
    const { clearTaskSnapshots } = (await import(
      "@/client/lib/taskMutations"
    )) as { clearTaskSnapshots?: () => void };
    clearTaskSnapshots?.();
    await act(async () => {
      answer.resolve({
        ...base,
        title: "Novo",
        updatedAt: "2026-10-15T11:00:00.000Z",
      });
    });
    await act(async () => {});
    cleanup();
    restore?.();
    await open(base, {
      "GET /api/v1/tasks/:id": () =>
        new Response(JSON.stringify(base), {
          headers: {
            "content-type": "application/json",
            [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
          },
        }),
    });
    expect(
      await screen.findByRole("textbox", { name: /Title|Título/ }),
    ).toHaveValue("Antigo");
  });

  // NOTE: Codex r51 on #437. A write that leaves the version as it was (a recurrence), then a reread
  // answered by a copy read before it: on the tie, the write's snapshot stands.
  test("a copy behind a confirmed write loses a tie of versions to the write's snapshot", async () => {
    const { OFFLINE_BEHIND_WRITE_HEADER } = await import(
      "@/client/lib/offlineCache"
    );
    const base = makeTask({
      title: "Antigo",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    let fromCopy = false;
    await open(base, {
      "GET /api/v1/tasks/:id": () =>
        fromCopy
          ? new Response(JSON.stringify(base), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
                [OFFLINE_BEHIND_WRITE_HEADER]: "1",
              },
            })
          : base,
      "PATCH /api/v1/tasks/:id": (call) => {
        fromCopy = true;
        return { ...base, ...(call.body as Partial<Task>) };
      },
    });
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    await act(async () => {
      await patchFields(base.id, { title: "Novo" });
    });
    await triggerLiveReload();
    await act(async () => {});
    expect(title).toHaveValue("Novo");
  });

  // NOTE: Codex r13 on #437. With no online reread in between: the save's own answer is what the
  // panel remembers, since the merged title does not carry its version.
  test("a reread by the copy right after a save keeps the saved title", async () => {
    const base = makeTask({
      title: "Antigo",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    let fromCopy = false;
    const { api } = await open(base, {
      "GET /api/v1/tasks/:id": () =>
        fromCopy
          ? new Response(JSON.stringify(base), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : base,
      "PATCH /api/v1/tasks/:id": (call) => {
        fromCopy = true;
        return {
          ...base,
          ...(call.body as Partial<Task>),
          updatedAt: "2026-10-15T11:00:00.000Z",
        };
      },
    });
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "Novo" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await triggerLiveReload();
    await act(async () => {});
    expect(title).toHaveValue("Novo");
  });

  // NOTE: fazer-ai/projects#456. The title is a textarea that wraps, but still one line of text:
  // Enter saves once and never breaks the line, Shift+Enter does nothing, and a break in a paste is
  // a space.
  test("the title wraps in a textarea that never takes a line break: Enter saves once, Shift+Enter does nothing, a pasted break is a space", async () => {
    const { api } = await open(makeTask());
    const title = (await screen.findByRole("textbox", {
      name: /Title|Título/,
    })) as HTMLTextAreaElement;
    expect(title.tagName).toBe("TEXTAREA");
    expect(title.getAttribute("rows")).toBe("1");
    expect(title.maxLength).toBe(TASK_TITLE_MAX_LENGTH);

    title.focus();
    fireEvent.change(title, { target: { value: "linha um" } });
    const shifted = fireEvent.keyDown(title, { key: "Enter", shiftKey: true });
    expect(shifted).toBe(false);
    await act(async () => {});
    expect(api.writes()).toHaveLength(0);
    expect(document.activeElement).toBe(title);

    fireEvent.change(title, { target: { value: "colado\nem duas\r\nlinhas" } });
    expect(title).toHaveValue("colado em duas linhas");
    const entered = fireEvent.keyDown(title, { key: "Enter" });
    expect(entered).toBe(false);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({ title: "colado em duas linhas" });
    await act(async () => {});
    expect(api.writes()).toHaveLength(1);
  });

  test("a live update to the title does not overwrite an unsaved edit, and does land once clean", async () => {
    const task = makeTask({ title: "Original" });
    const { setServerTask } = await open(task);
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "Editando aqui" } });

    // NOTE: another tab (or a teammate) renamed the task while this draft is unsaved.
    setServerTask({ ...task, title: "Renomeada em outra aba" });
    await triggerLiveReload();
    expect(title).toHaveValue("Editando aqui");

    // Once the field is clean again (blurred, nothing typed), a later live update does land.
    fireEvent.blur(title);
    await act(async () => {});
    setServerTask({ ...task, title: "Renomeada em outra aba" });
    await triggerLiveReload();
    expect(title).toHaveValue("Renomeada em outra aba");
  });

  // NOTE: fazer-ai/projects#1361. A merge goes by the tasks' numbers.
  test("Merge into is offered on a task created offline only once it has a number", async () => {
    const temp = "offline-k1";
    await open(makeTask({ id: temp }), {}, temp);
    await screen.findByRole("button", { name: /^(Delete|Excluir)$/ });
    const merge = { name: /Merge into…|Mesclar em…/ };
    expect(screen.queryByRole("button", merge)).toBeNull();
    act(() => resolveTemporaryIdForTests(temp, "99"));
    fireEvent.click(screen.getByRole("button", merge));
    expect(
      await screen.findByRole("dialog", { name: /#99/ }),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r100 on #438.
  test("a description being written on a task created offline stays when the task gets the server's id", async () => {
    const temp = "offline-k1";
    const task = makeTask({ id: temp, description: null });
    const { setServerTask } = await open(task, {}, temp);
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Add a description|Adicionar/,
      }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: /Description|Descrição/ }),
      { target: { value: "ainda escrevendo" } },
    );

    resolveTemporaryIdForTests(temp, "99");
    setServerTask({ ...task, id: "99" });
    await liveRoundSettled();
    expect(
      screen.getByRole("textbox", { name: /Description|Descrição/ }),
    ).toHaveValue("ainda escrevendo");
  });

  // NOTE: Codex r14 on #437. The version a save confirmed is kept per task: A's save answered
  // after the panel moved to B, and saved there, does not stand in for B's.
  test("a late save of the task left behind does not replace the version confirmed for the one shown", async () => {
    const taskA = makeTask({ id: "1", title: "Tarefa A" });
    const taskB = makeTask({
      id: "2",
      title: "Tarefa B",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    const patchA = deferred<Task>();
    let bFromCopy = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id": (call) => {
        if (call.path.endsWith("/1")) return taskA;
        return bFromCopy
          ? new Response(JSON.stringify(taskB), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : taskB;
      },
      "GET /api/v1/statuses": () => ({ data: STATUSES }),
      "GET /api/v1/labels": () => ({ data: [] }),
      "GET /api/v1/people": () => ({ data: [], total: 0, limit: 8, offset: 0 }),
      "PATCH /api/v1/tasks/:id": (call) => {
        if (call.path.endsWith("/1")) return patchA.promise;
        bFromCopy = true;
        return {
          ...taskB,
          ...(call.body as Partial<Task>),
          updatedAt: "2026-10-15T11:00:00.000Z",
        };
      },
    });
    restore = api.restore;
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    function Harness({ id }: { id: string }) {
      return (
        <MemoryRouter>
          <ToastProvider>
            <TooltipPrimitive.Provider>
              <MeContext.Provider
                value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
              >
                <TasksLiveProvider enabled socket={null} pace={UNPACED}>
                  <Modal modal={controller} variant="side" title="Task">
                    <TaskPanelBody taskId={id} />
                  </Modal>
                </TasksLiveProvider>
              </MeContext.Provider>
            </TooltipPrimitive.Provider>
          </ToastProvider>
        </MemoryRouter>
      );
    }
    const { rerender } = render(<Harness id="1" />);
    await act(async () => {});
    const titleField = () =>
      screen.getByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(titleField(), { target: { value: "Tarefa A editada" } });
    fireEvent.blur(titleField());
    rerender(<Harness id="2" />);
    await act(async () => {});
    expect(titleField()).toHaveValue("Tarefa B");
    fireEvent.change(titleField(), { target: { value: "Tarefa B editada" } });
    fireEvent.blur(titleField());
    await waitFor(() =>
      expect(api.writes().filter((c) => c.path.endsWith("/2"))).toHaveLength(1),
    );
    await triggerLiveReload();
    await act(async () => {
      patchA.resolve({
        ...taskA,
        title: "Tarefa A editada",
        updatedAt: "2026-10-15T12:00:00.000Z",
      });
    });
    await triggerLiveReload();
    await act(async () => {});
    expect(titleField()).toHaveValue("Tarefa B editada");
  });

  // NOTE: Codex r28 on #437. A save confirmed, its reread answered by the older copy, then the
  // panel moved to another task and back: the task opened again keeps what the save left it as.
  test("a task opened again from the older copy keeps what a save confirmed", async () => {
    const taskA = makeTask({
      id: "1",
      title: "Tarefa A",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    const taskB = makeTask({ id: "2", title: "Tarefa B" });
    let aFromCopy = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id": (call) => {
        if (call.path.endsWith("/2")) return taskB;
        return aFromCopy
          ? new Response(JSON.stringify(taskA), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : taskA;
      },
      "GET /api/v1/statuses": () => ({ data: STATUSES }),
      "GET /api/v1/labels": () => ({ data: [] }),
      "GET /api/v1/people": () => ({ data: [], total: 0, limit: 8, offset: 0 }),
      "PATCH /api/v1/tasks/:id": (call) => {
        aFromCopy = true;
        return {
          ...taskA,
          ...(call.body as Partial<Task>),
          updatedAt: "2026-10-15T11:00:00.000Z",
        };
      },
    });
    restore = api.restore;
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    function Harness({ id }: { id: string }) {
      return (
        <MemoryRouter>
          <ToastProvider>
            <TooltipPrimitive.Provider>
              <MeContext.Provider
                value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
              >
                <TasksLiveProvider enabled socket={null} pace={UNPACED}>
                  <Modal modal={controller} variant="side" title="Task">
                    <TaskPanelBody taskId={id} />
                  </Modal>
                </TasksLiveProvider>
              </MeContext.Provider>
            </TooltipPrimitive.Provider>
          </ToastProvider>
        </MemoryRouter>
      );
    }
    const { rerender } = render(<Harness id="1" />);
    await act(async () => {});
    const titleField = () =>
      screen.getByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(titleField(), { target: { value: "Tarefa A editada" } });
    fireEvent.blur(titleField());
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await act(async () => {});
    rerender(<Harness id="2" />);
    await waitFor(() => expect(titleField()).toHaveValue("Tarefa B"));
    rerender(<Harness id="1" />);
    await act(async () => {});
    await act(async () => {});
    expect(titleField()).toHaveValue("Tarefa A editada");
  });

  // NOTE: Codex r29 on #437. The save's answer lands after the panel moved to another task: the
  // task opened again from the older copy still keeps what the save left it as.
  test("a save answered after the panel left the task is kept when it is opened again from the copy", async () => {
    const taskA = makeTask({
      id: "1",
      title: "Tarefa A",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    const taskB = makeTask({ id: "2", title: "Tarefa B" });
    let aFromCopy = false;
    const patchA = deferred<void>();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id": (call) => {
        if (call.path.endsWith("/2")) return taskB;
        return aFromCopy
          ? new Response(JSON.stringify(taskA), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : taskA;
      },
      "GET /api/v1/statuses": () => ({ data: STATUSES }),
      "GET /api/v1/labels": () => ({ data: [] }),
      "GET /api/v1/people": () => ({ data: [], total: 0, limit: 8, offset: 0 }),
      "PATCH /api/v1/tasks/:id": (call) => {
        aFromCopy = true;
        return patchA.promise.then(() => ({
          ...taskA,
          ...(call.body as Partial<Task>),
          updatedAt: "2026-10-15T11:00:00.000Z",
        }));
      },
    });
    restore = api.restore;
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    function Harness({ id }: { id: string }) {
      return (
        <MemoryRouter>
          <ToastProvider>
            <TooltipPrimitive.Provider>
              <MeContext.Provider
                value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
              >
                <TasksLiveProvider enabled socket={null} pace={UNPACED}>
                  <Modal modal={controller} variant="side" title="Task">
                    <TaskPanelBody taskId={id} />
                  </Modal>
                </TasksLiveProvider>
              </MeContext.Provider>
            </TooltipPrimitive.Provider>
          </ToastProvider>
        </MemoryRouter>
      );
    }
    const { rerender } = render(<Harness id="1" />);
    await act(async () => {});
    const titleField = () =>
      screen.getByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(titleField(), { target: { value: "Tarefa A editada" } });
    fireEvent.blur(titleField());
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    rerender(<Harness id="2" />);
    await waitFor(() => expect(titleField()).toHaveValue("Tarefa B"));
    await act(async () => {
      patchA.resolve();
    });
    await act(async () => {});
    rerender(<Harness id="1" />);
    await act(async () => {});
    await act(async () => {});
    expect(titleField()).toHaveValue("Tarefa A editada");
  });

  // NOTE: Codex r30 on #437. The panel mounted again while the save was in flight shows the older
  // copy; once the save is answered, the next reread shows what it left the task as.
  test("a save answered after the panel was mounted again stands over the older task it shows", async () => {
    const taskA = makeTask({
      id: "1",
      title: "Tarefa A",
      updatedAt: "2026-10-15T10:00:00.000Z",
    });
    const taskB = makeTask({ id: "2", title: "Tarefa B" });
    let aFromCopy = false;
    const patchA = deferred<void>();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id": (call) => {
        if (call.path.endsWith("/2")) return taskB;
        return aFromCopy
          ? new Response(JSON.stringify(taskA), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-15T10:00:00.000Z",
              },
            })
          : taskA;
      },
      "GET /api/v1/statuses": () => ({ data: STATUSES }),
      "GET /api/v1/labels": () => ({ data: [] }),
      "GET /api/v1/people": () => ({ data: [], total: 0, limit: 8, offset: 0 }),
      "PATCH /api/v1/tasks/:id": (call) => {
        aFromCopy = true;
        return patchA.promise.then(() => ({
          ...taskA,
          ...(call.body as Partial<Task>),
          updatedAt: "2026-10-15T11:00:00.000Z",
        }));
      },
    });
    restore = api.restore;
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    function Harness({ id }: { id: string }) {
      return (
        <MemoryRouter>
          <ToastProvider>
            <TooltipPrimitive.Provider>
              <MeContext.Provider
                value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
              >
                <TasksLiveProvider enabled socket={null} pace={UNPACED}>
                  <Modal modal={controller} variant="side" title="Task">
                    <TaskPanelBody taskId={id} />
                  </Modal>
                </TasksLiveProvider>
              </MeContext.Provider>
            </TooltipPrimitive.Provider>
          </ToastProvider>
        </MemoryRouter>
      );
    }
    render(<Harness id="1" />);
    await act(async () => {});
    const titleField = () =>
      screen.getByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(titleField(), { target: { value: "Tarefa A editada" } });
    fireEvent.blur(titleField());
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    cleanup();
    render(<Harness id="1" />);
    await waitFor(() => expect(titleField()).toHaveValue("Tarefa A"));
    await act(async () => {
      patchA.resolve();
    });
    await act(async () => {});
    await triggerLiveReload();
    await act(async () => {});
    expect(titleField()).toHaveValue("Tarefa A editada");
  });

  test("a stale save response for a task the panel already left does not overwrite the one now shown", async () => {
    // NOTE: this panel instance is not remounted per task (TaskPanelHost keeps the same one across
    // `/t/:id` changes), so a PATCH for task A still in flight when the panel switches to task B must
    // not splice A's answer into B's fields once it lands (round 2 review, TaskPanelBody.tsx).
    //
    // `TaskDetail.save` calls `invalidate()` right after `onSaved`, which rereads this very panel
    // (`useTasksLive(resource.reload)`) and would self-heal a wrong write almost at once against a
    // fake API that answers synchronously — hiding exactly the bug this guards against. The second
    // GET for task B (`getBCalls > 1`, `invalidate`'s own correcting reread) is held open on
    // `staleWindow` so the assertion runs in the window where only the guard, not a lucky reread,
    // can be why the panel still shows B.
    const taskA = makeTask({ id: "1", title: "Tarefa A" });
    const taskB = makeTask({
      id: "2",
      title: "Tarefa B",
      project: { id: "11", title: "Pessoal", kind: "STANDARD" },
    });
    const patchA = deferred<Task>();
    const staleWindow = deferred<Task>();
    let getBCalls = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id": (call) => {
        if (call.path.endsWith("/1")) return taskA;
        if (!call.path.endsWith("/2")) {
          return reply(404, { error: "Task not found" });
        }
        getBCalls += 1;
        return getBCalls === 1 ? taskB : staleWindow.promise;
      },
      "GET /api/v1/statuses": () => ({ data: STATUSES }),
      "GET /api/v1/labels": () => ({ data: [] }),
      "GET /api/v1/people": () => ({ data: [], total: 0, limit: 8, offset: 0 }),
      "PATCH /api/v1/tasks/:id": (call) =>
        call.path.endsWith("/1")
          ? patchA.promise
          : reply(422, { error: "unexpected PATCH" }),
    });
    restore = api.restore;
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    function Harness({ id }: { id: string }) {
      return (
        <MemoryRouter>
          <ToastProvider>
            <TooltipPrimitive.Provider>
              <MeContext.Provider
                value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
              >
                <TasksLiveProvider enabled socket={null} pace={UNPACED}>
                  <Modal modal={controller} variant="side" title="Task">
                    <TaskPanelBody taskId={id} />
                  </Modal>
                </TasksLiveProvider>
              </MeContext.Provider>
            </TooltipPrimitive.Provider>
          </ToastProvider>
        </MemoryRouter>
      );
    }

    const { rerender } = render(<Harness id="1" />);
    await act(async () => {});
    const titleField = () =>
      screen.getByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(titleField(), { target: { value: "Tarefa A editada" } });
    fireEvent.blur(titleField()); // commits: PATCH /tasks/1, held open by `patchA`

    rerender(<Harness id="2" />);
    await act(async () => {});
    expect(titleField()).toHaveValue("Tarefa B");

    // The stale PATCH for task A resolves only now, after the panel already shows task B. Its own
    // `invalidate()` starts a correcting reread of task B (`getBCalls` #2), which `staleWindow` holds
    // open, so nothing here can self-heal a wrong write before the assertion runs.
    await act(async () => {
      patchA.resolve({ ...taskA, title: "Tarefa A editada" });
    });
    expect(titleField()).toHaveValue("Tarefa B");
    expect(screen.getByText("Pessoal")).toBeInTheDocument();
    expect(getBCalls).toBeGreaterThan(1);

    await act(async () => staleWindow.resolve(taskB));
  });

  test("status and priority each send only their own field", async () => {
    const { api } = await open(makeTask());
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } });
    fireEvent.change(
      screen.getByRole("combobox", { name: /Priority|Prioridade/ }),
      {
        target: { value: "3" },
      },
    );
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes().map((c) => c.body)).toEqual([
      { statusId: "4" },
      { priority: 3 },
    ]);
  });

  test("dates go together: a due date on a dateless task, then the same dates as exact times", async () => {
    const { api } = await open(makeTask());
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-02" } });
    fireEvent.blur(due);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    // NOTE: Start is untouched (round 25: an untouched field is OMITTED, not resent), so only Due
    // goes in this first PATCH.
    expect(api.writes()[0]?.body).toEqual({ dueAt: "2026-10-02" });

    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes()[1]?.body).toEqual({
      startAt: null,
      dueAt: zonedIso("2026-10-02", "09:00", TZ),
    });
  });

  test("an unchanged date is not sent again", async () => {
    const { api } = await open(
      makeTask({ dueAt: "2026-10-02T12:00:00-03:00" }),
    );
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    expect(due).toHaveValue("2026-10-02");
    fireEvent.blur(due);
    await act(async () => {});
    expect(api.writes()).toHaveLength(0);
  });

  test("a live update to the dates does not overwrite an unsaved edit", async () => {
    const task = makeTask({ dueAt: "2026-10-02T12:00:00-03:00" });
    const { setServerTask } = await open(task);
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    expect(due).toHaveValue("2026-10-02");
    fireEvent.change(due, { target: { value: "2026-10-15" } });

    // NOTE: another tab (or a teammate) changed this task's dates while this edit is unsaved.
    setServerTask({ ...task, dueAt: "2026-11-01T12:00:00-03:00" });
    await triggerLiveReload();
    expect(due).toHaveValue("2026-10-15");
  });

  test("a newer date edit made while a failed save is in flight is not discarded by that failure", async () => {
    // NOTE: `commit`'s failure branch used to revert unconditionally to `saved`; a SLOW failing
    // PATCH landing after the user has already typed a further edit (the field stays enabled while
    // it awaits) blew that further edit away too, not just the one that actually failed (round 9
    // self-scan).
    const gate = deferred<ReturnType<typeof reply>>();
    let patchCalls = 0;
    await open(makeTask({ dueAt: "2026-10-02T12:00:00-03:00" }), {
      "PATCH /api/v1/tasks/:id": async () => {
        patchCalls += 1;
        return gate.promise;
      },
    });
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due);
    await waitFor(() => expect(patchCalls).toBe(1));
    // The PATCH for "2026-10-15" is still in flight (the field stays enabled while it awaits, so
    // nothing stops further typing). The user edits the date again, WITHOUT blurring/committing
    // this second keystroke yet, before the first request's failure comes back.
    fireEvent.change(due, { target: { value: "2026-10-20" } });
    await act(async () =>
      gate.resolve(reply(422, { error: "could not update the task" })),
    );
    await act(async () => {});
    // The stale failure for "2026-10-15" must not stomp the newer, still-uncommitted "2026-10-20"
    // keystroke back to the original saved date.
    expect(due).toHaveValue("2026-10-20");
    expect(patchCalls).toBe(1);
  });

  test("editing a date without committing arms the discard guard", async () => {
    await open(makeTask({ dueAt: "2026-10-02T12:00:00-03:00" }));
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
  });

  test("clicking the project name with unsaved changes asks before navigating away", async () => {
    // NOTE: react-router's own navigation never runs through the modal's discard guard, so this
    // link needs the same requestClose funnel TaskLinks.tsx's linked task and MarkdownView.tsx's
    // internal links already use, or an unsaved edit here is unmounted with no confirmation.
    await open(makeTask({ dueAt: "2026-10-02T12:00:00-03:00" }));
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });

    fireEvent.click(await screen.findByRole("link", { name: "Financeiro" }));
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/");

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/p/10"),
    );
  });

  test("a modified click on the project name is never intercepted, even with unsaved changes", async () => {
    await open(makeTask({ dueAt: "2026-10-02T12:00:00-03:00" }));
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });

    fireEvent.click(await screen.findByRole("link", { name: "Financeiro" }), {
      metaKey: true,
    });
    expect(screen.queryByText("Discard changes?")).toBeNull();
  });

  test("assignees are added and removed one by one", async () => {
    const { api } = await open(
      makeTask({
        assignees: [
          {
            id: "3",
            handle: "lucia",
            name: "Lúcia Andrade",
            kind: "HUMAN",
            avatarUrl: null,
          },
        ],
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Assign|Atribuir/ }),
    );
    const option = await screen.findByRole("option", { name: /Lucas Moreira/ });
    fireEvent.click(option);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({ addAssigneeIds: ["2"] });

    fireEvent.click(screen.getByRole("button", { name: /Remove|Remover/ }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes()[1]?.body).toEqual({ removeAssigneeIds: ["3"] });
  });

  test("an agent in the assignee picker names its owner in the option's own text, so two people's agents are told apart", async () => {
    const agentOf = (id: string, owner: string) => ({
      id,
      handle: `${owner}-agente`,
      name: "Agente de Ana",
      email: null,
      kind: "AGENT",
      owner: { id: `${id}0`, handle: owner, name: "Ana", avatarUrl: null },
    });
    await open(makeTask(), {
      "GET /api/v1/people": (call) => ({
        data: ofKind(call, [agentOf("7", "ana80"), agentOf("8", "ana81")]),
        total: 2,
        limit: 8,
        offset: 0,
      }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /Assign|Atribuir/ }),
    );
    // NOTE: text in the option, not a tooltip: it is part of the option's accessible name.
    expect(
      await screen.findByRole("option", {
        name: /Agente de Ana.*@ana80-agente.*(agent of|agente de) @ana80$/,
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("option", {
        name: /(agent of|agente de) @ana81$/,
      }),
    ).toBeTruthy();
    // NOTE: fazer-ai/projects#337. Each option's avatar carries its own owner's badge.
    expect(
      screen
        .getAllByRole("option")
        .map((o) =>
          o
            .querySelector("[data-owner-badge]")
            ?.getAttribute("data-owner-badge"),
        ),
    ).toEqual(["ana80", "ana81"]);
    // NOTE: the highlighted option hands its own fill to the badge's ring; the others keep the
    // popover's.
    const options = screen.getAllByRole("option");
    expect(
      options.map((o) =>
        o.classList.contains("[--avatar-ring:var(--color-bg-hover)]"),
      ),
    ).toEqual(options.map((o) => o.classList.contains("bg-bg-hover")));
    expect(
      options.map((o) =>
        o.classList.contains("[--avatar-badge-fill:var(--color-bg-secondary)]"),
      ),
    ).toEqual(options.map((o) => o.classList.contains("bg-bg-hover")));
    expect(options.some((o) => o.classList.contains("bg-bg-hover"))).toBe(true);
  });

  // NOTE: fazer-ai/projects#1126.
  test("the assignee picker marks who has no access, still pickable, and the field then says so", async () => {
    const marked = PEOPLE.map((person) => ({
      ...person,
      hasAccess: person.handle !== "lucia",
    }));
    const lucia = { id: "3", handle: "lucia", name: "Lúcia Andrade" };
    const assigned = makeTask({
      assignees: [{ ...lucia, kind: "HUMAN", avatarUrl: null }] as never,
    });
    const panel = await open(makeTask(), {
      "GET /api/v1/projects/:id/people": (call) => ({
        data: ofKind(call, marked),
        total: 2,
        limit: 8,
        offset: 0,
      }),
      "PATCH /api/v1/tasks/:id": () => {
        panel.setServerTask(assigned);
        return {
          ...assigned,
          withoutAccess: [{ ...lucia, kind: "HUMAN", as: ["assigned"] }],
        };
      },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /Assign|Atribuir/ }),
    );
    fireEvent.click(
      await screen.findByRole("option", {
        name: /Lúcia Andrade.*(No access|Sem acesso)/,
      }),
    );
    expect(
      screen.getByRole("option", { name: /Lucas Moreira/ }).textContent,
    ).not.toMatch(/No access|Sem acesso/);
    expect(
      await screen.findByText(
        /^Lúcia Andrade (has no access to this task|não tem acesso a esta tarefa)/,
      ),
    ).toBeInTheDocument();
  });

  test("a double click on a label chip's remove sends only one PATCH", async () => {
    // NOTE: neither LabelsField's nor AssigneesField's `onRemove` guarded against a second click
    // before the first PATCH lands, so a double click (or a double dispatch) could fire two
    // concurrent removes of the same label, each under its own idempotency key (self-scan, round
    // 17). ChipRemove is the one caller both fields share, so this pins the fix at that chokepoint.
    const gate = deferred<Task>();
    let patchCalls = 0;
    await open(
      makeTask({ labels: [{ id: "5", title: "fiscal", color: null }] }),
      {
        "PATCH /api/v1/tasks/:id": () => {
          patchCalls += 1;
          return gate.promise;
        },
      },
    );
    // NOTE: queried by chip text + structure, not by the remove button's own accessible name, so the
    // query does not depend on `t()` interpolating `{{label}}`.
    const findRemove = () =>
      Array.from(document.querySelectorAll("span"))
        .find(
          (span) =>
            span.textContent?.includes("fiscal") &&
            span.querySelector("button"),
        )
        ?.querySelector("button") as HTMLButtonElement | null | undefined;
    await waitFor(() => expect(findRemove()).toBeTruthy(), { timeout: 2000 });
    const remove = findRemove() as HTMLButtonElement;
    fireEvent.click(remove);
    fireEvent.click(remove);
    await act(async () => gate.resolve({ ...makeTask(), labels: [] } as Task));
    expect(patchCalls).toBe(1);
  });

  test("a label that does not exist is created from the search and added", async () => {
    const { api } = await open(makeTask(), {
      "POST /api/v1/labels": () => ({ id: "9", title: "urgente", color: null }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Label|Etiqueta)$/ }),
    );
    const search = await screen.findByRole("combobox", {
      name: /Labels|Etiquetas/,
    });
    fireEvent.change(search, { target: { value: "urgente" } });
    // NOTE: the name interpolates the text, or is the bare template under a stubbed i18n.
    const create = await screen.findByRole("option", {
      name: /urgente|\{\{title\}\}/,
    });
    fireEvent.click(create);
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes().map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/v1/labels", { title: "urgente" }],
      ["PATCH", "/api/v1/tasks/1", { addLabelIds: ["9"] }],
    ]);
  });

  // NOTE: fazer-ai/projects#379. The API takes a label's title up to LABEL_TITLE_MAX_LENGTH; a longer
  // name typed in the picker was sent whole and refused with a 422 naming `title`.
  test("a label name longer than the API takes stops at its limit, and what is sent fits", async () => {
    const { api } = await open(makeTask(), {
      "POST /api/v1/labels": () => ({ id: "9", title: "x", color: null }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Label|Etiqueta)$/ }),
    );
    const search = (await screen.findByRole("combobox", {
      name: /Labels|Etiquetas/,
    })) as HTMLInputElement;
    expect(search.maxLength).toBe(LABEL_TITLE_MAX_LENGTH);
    const long = "e".repeat(LABEL_TITLE_MAX_LENGTH + 5);
    fireEvent.change(search, { target: { value: long } });
    expect(search.value).toHaveLength(LABEL_TITLE_MAX_LENGTH);
    expect(
      screen
        .getByText(
          new RegExp(`${LABEL_TITLE_MAX_LENGTH} (characters|caracteres)`),
        )
        .getAttribute("role"),
    ).toBe("status");
    fireEvent.click(
      await screen.findByRole("option", {
        name: new RegExp(`e{${LABEL_TITLE_MAX_LENGTH}}|\\{\\{title\\}\\}`),
      }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes()[0]?.body).toEqual({
      title: "e".repeat(LABEL_TITLE_MAX_LENGTH),
    });
  });

  test("the assignee picker has no limit of its own: it never creates", async () => {
    await open(makeTask());
    fireEvent.click(
      await screen.findByRole("button", { name: /Assign|Atribuir/ }),
    );
    const search = (await screen.findByRole("combobox", {
      name: /Assignees|Responsáveis/,
    })) as HTMLInputElement;
    expect(search.maxLength).toBe(-1);
  });

  test("the description is edited in markdown and saved as a patch of the description", async () => {
    const { api } = await open(makeTask());
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Add a description|Adicionar/,
      }),
    );
    const editor = screen.getByRole("textbox", {
      name: /Description|Descrição/,
    });
    fireEvent.change(editor, { target: { value: "**negrito** e texto" } });
    fireEvent.click(screen.getByRole("button", { name: /^(Save|Salvar)$/ }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({
      description: "**negrito** e texto",
    });
    expect(await screen.findByText("negrito")).toHaveProperty(
      "tagName",
      "STRONG",
    );
  });

  // NOTE: fazer-ai/projects#528. The editor's own Cancel asks like every other exit.
  test("Cancel on a changed description asks first: Keep editing keeps the draft, Discard drops it unsaved", async () => {
    const { api } = await open(makeTask({ description: "antes" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Edit|Editar)$/ }),
    );
    const editor = () =>
      screen.getByRole("textbox", { name: /Description|Descrição/ });
    fireEvent.change(editor(), { target: { value: "antes e depois" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
    );
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard changes?")).toBeNull(),
    );
    expect(editor()).toHaveValue("antes e depois");
    fireEvent.click(
      screen.getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: /Description|Descrição/ }),
      ).toBeNull(),
    );
    expect(screen.getByText("antes")).toBeInTheDocument();
    expect(api.writes()).toHaveLength(0);
  });

  test("Cancel on a description typed back to what editing started with closes at once", async () => {
    await open(makeTask({ description: "antes" }));
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Edit|Editar)$/ }),
    );
    const editor = screen.getByRole("textbox", {
      name: /Description|Descrição/,
    });
    fireEvent.change(editor, { target: { value: "antes!" } });
    fireEvent.change(editor, { target: { value: "antes" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
    );
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(
      screen.queryByRole("textbox", { name: /Description|Descrição/ }),
    ).toBeNull();
  });

  // NOTE: fazer-ai/projects#454. A box of the description is ticked in place: it shows at once, the
  // request names the item as it was seen, and a refusal puts it back with a toast and a reread.
  test("a description box ticks at once and is saved by its own route, naming the item as seen", async () => {
    const gate = deferred();
    const task = makeTask({ description: "- [ ] ligar\n- [ ] escrever" });
    const saved = { ...task, description: "- [ ] ligar\n- [x] escrever" };
    const { api, setServerTask } = await open(task, {
      "POST /api/v1/tasks/:id/description/checkbox": async () => {
        await gate.promise;
        setServerTask(saved);
        return saved;
      },
    });
    const box = await screen.findByRole("checkbox", { name: "escrever" });
    expect(box).toBeEnabled();
    fireEvent.click(box);
    expect(screen.getByRole("checkbox", { name: "escrever" })).toBeChecked();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.path).toBe("/api/v1/tasks/1/description/checkbox");
    expect(api.writes()[0]?.body).toEqual({
      index: 1,
      checked: false,
      text: "escrever",
    });
    expect(api.writes()[0]?.headers["idempotency-key"]).toBeTruthy();
    await act(async () => gate.resolve());
    await act(async () => {});
    expect(screen.getByRole("checkbox", { name: "escrever" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "ligar" })).not.toBeChecked();
  });

  // NOTE: Codex r1 and r6 on #459. Edit waits while a tick is on the wire, then starts from the
  // description the tick's answer carried, even before the task is read again.
  test("Edit waits for a tick on the wire, then starts from the description it saved", async () => {
    const gate = deferred();
    const task = makeTask({ description: "- [ ] ligar" });
    const saved = { ...task, description: "- [x] ligar" };
    const { setServerTask } = await open(task, {
      "POST /api/v1/tasks/:id/description/checkbox": async () => {
        await gate.promise;
        setServerTask(saved);
        return saved;
      },
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    const edit = screen.getByRole("button", { name: /^(Edit|Editar)$/ });
    expect(edit).toBeDisabled();
    await act(async () => gate.resolve());
    await waitFor(() => expect(edit).toBeEnabled());
    fireEvent.click(edit);
    expect(
      screen.getByRole("textbox", { name: /Description|Descrição/ }),
    ).toHaveValue("- [x] ligar");
  });

  // NOTE: Codex r6 on #459. A panel closed and opened again while a tick is on the wire still shows
  // it, and Edit still waits.
  test("a tick on the wire survives the panel closing and opening again", async () => {
    const gate = deferred();
    const task = makeTask({ description: "- [ ] ligar" });
    const routes = {
      "POST /api/v1/tasks/:id/description/checkbox": async () => {
        await gate.promise;
        return { ...task, description: "- [x] ligar" };
      },
    };
    await open(task, routes);
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    cleanup();
    restore?.();
    await open(task, routes);
    expect(
      await screen.findByRole("checkbox", { name: "ligar" }),
    ).toBeChecked();
    expect(
      screen.getByRole("button", { name: /^(Edit|Editar)$/ }),
    ).toBeDisabled();
    await act(async () => gate.resolve());
  });

  // NOTE: Codex r7 on #459. A tick that lands while the panel is closed leaves nothing behind: the
  // panel opened later shows the task as read then, edits made since included.
  test("a tick that lands while the panel is closed does not hide what changed since", async () => {
    const gate = deferred();
    const task = makeTask({ description: "- [ ] ligar" });
    const routes = {
      "POST /api/v1/tasks/:id/description/checkbox": async () => {
        await gate.promise;
        return { ...task, description: "- [x] ligar" };
      },
    };
    await open(task, routes);
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    cleanup();
    await act(async () => gate.resolve());
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    restore?.();
    await open({ ...task, description: "- [x] ligar\n- [ ] escrever" }, routes);
    expect(
      await screen.findByRole("checkbox", { name: "escrever" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "ligar" })).toBeChecked();
  });

  // NOTE: a failure that carries nothing (a 500, a lost answer): the box goes back, Edit is free
  // again, and the task is read again to learn what the server has.
  test("a tick that fails with nothing carried goes back, frees Edit, and the task is read again", async () => {
    const task = makeTask({ description: "- [ ] ligar" });
    const { api } = await open(task, {
      "POST /api/v1/tasks/:id/description/checkbox": () =>
        reply(500, { error: "Internal error" }),
    });
    const reads = () =>
      api.calls.filter(
        (call) => call.method === "GET" && call.path === "/api/v1/tasks/1",
      ).length;
    const before = reads();
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "ligar" })).not.toBeChecked(),
    );
    expect(
      screen.getByRole("button", { name: /^(Edit|Editar)$/ }),
    ).toBeEnabled();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  // NOTE: Codex r12 on #459. An edit saved after a tick shows, even when no reread has landed: the
  // edit's answer carries a newer revision than the tick's.
  test("a description saved after a tick shows over the tick, with no reread", async () => {
    let reads = 0;
    const task = makeTask({
      description: "- [ ] ligar",
      updatedAt: "2026-10-16T12:00:00.000Z",
    });
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        reads += 1;
        return reads === 1 ? task : new Promise(() => {});
      },
      "POST /api/v1/tasks/:id/description/checkbox": () => ({
        ...task,
        description: "- [x] ligar",
        updatedAt: "2026-10-16T12:01:00.000Z",
      }),
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...task,
        ...(call.body as Partial<Task>),
        updatedAt: "2026-10-16T12:02:00.000Z",
      }),
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    const edit = screen.getByRole("button", { name: /^(Edit|Editar)$/ });
    await waitFor(() => expect(edit).toBeEnabled());
    fireEvent.click(edit);
    const editor = screen.getByRole("textbox", {
      name: /Description|Descrição/,
    });
    expect(editor).toHaveValue("- [x] ligar");
    fireEvent.change(editor, { target: { value: "- [x] ligar\n\nnota" } });
    fireEvent.click(screen.getByRole("button", { name: /^(Save|Salvar)$/ }));
    expect(await screen.findByText("nota")).toBeInTheDocument();
  });

  // NOTE: Codex r13 on #459. A tick's answer that arrives after a reread brought someone else's newer
  // edit does not take its place.
  test("a tick's late answer does not replace a newer read of the task", async () => {
    const gate = deferred();
    const task = makeTask({
      description: "- [ ] ligar",
      updatedAt: "2026-10-16T12:00:00.000Z",
    });
    const remote = {
      ...task,
      description: "- [x] ligar\n\nnota remota",
      updatedAt: "2026-10-16T12:05:00.000Z",
    };
    let reads = 0;
    let remoteRead = false;
    await open(task, {
      // NOTE: the first read is the task, the live round's brings the remote edit, and every read
      // after hangs: only the guard, not a lucky reread, can keep the remote edit on screen.
      "GET /api/v1/tasks/:id": () => {
        reads += 1;
        if (reads === 1) return task;
        if (!remoteRead) {
          remoteRead = true;
          return remote;
        }
        return new Promise(() => {});
      },
      "POST /api/v1/tasks/:id/description/checkbox": async () => {
        await gate.promise;
        return {
          ...task,
          description: "- [x] ligar",
          updatedAt: "2026-10-16T12:01:00.000Z",
        };
      },
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    await triggerLiveReload();
    await waitFor(() => expect(remoteRead).toBe(true));
    await act(async () => gate.resolve());
    await act(async () => {});
    expect(screen.getByText("nota remota")).toBeInTheDocument();
  });

  // NOTE: Codex r14 on #459. A status change moves the task's revision; its answer carries the
  // description too, so a panel that kept the description from before a tick never shows it again.
  test("a status change after a tick landed on a remounted panel keeps the ticked description", async () => {
    const gate = deferred();
    const task = makeTask({
      description: "- [ ] ligar",
      updatedAt: "2026-10-16T12:00:00.000Z",
    });
    const ticked = {
      ...task,
      description: "- [x] ligar",
      updatedAt: "2026-10-16T12:01:00.000Z",
    };
    let reads = 0;
    const routes = {
      // NOTE: the panel's first read of each mount is the task from before the tick, and every
      // reread after hangs: what shows comes from the answers alone.
      "GET /api/v1/tasks/:id": () => {
        reads += 1;
        return reads <= 2 ? task : new Promise(() => {});
      },
      "POST /api/v1/tasks/:id/description/checkbox": async () => {
        await gate.promise;
        return ticked;
      },
      "PATCH /api/v1/tasks/:id": (call: { body: unknown }) => ({
        ...ticked,
        ...(call.body as Partial<Task>),
        status: STATUSES[1],
        updatedAt: "2026-10-16T12:02:00.000Z",
      }),
    };
    await open(task, routes);
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    cleanup();
    restore?.();
    await open(task, routes);
    await act(async () => gate.resolve());
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "ligar" })).toBeChecked(),
    );
    const status = screen.getByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } });
    await act(async () => {});
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "ligar" })).toBeChecked(),
    );
    await act(async () => {});
    expect(screen.getByRole("checkbox", { name: "ligar" })).toBeChecked();
  });

  // NOTE: Codex r15 on #459. A status change's late answer does not put back the description a newer
  // reread brought.
  test("a status change's late answer does not replace a newer description", async () => {
    const gate = deferred();
    const task = makeTask({
      description: "original",
      updatedAt: "2026-10-16T12:00:00.000Z",
    });
    const remote = {
      ...task,
      description: "editada por outro",
      updatedAt: "2026-10-16T12:05:00.000Z",
    };
    let reads = 0;
    let remoteRead = false;
    await open(task, {
      // NOTE: the first read is the task, the live round's brings the remote edit, and every read
      // after hangs.
      "GET /api/v1/tasks/:id": () => {
        reads += 1;
        if (reads === 1) return task;
        if (!remoteRead) {
          remoteRead = true;
          return remote;
        }
        return new Promise(() => {});
      },
      "PATCH /api/v1/tasks/:id": async (call) => {
        await gate.promise;
        return {
          ...task,
          ...(call.body as Partial<Task>),
          status: STATUSES[1],
          updatedAt: "2026-10-16T12:01:00.000Z",
        };
      },
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } });
    await triggerLiveReload();
    await waitFor(() => expect(remoteRead).toBe(true));
    await act(async () => gate.resolve());
    await act(async () => {});
    expect(screen.getByText("editada por outro")).toBeInTheDocument();
  });

  test("a refused tick goes back, says so, and the task is read again", async () => {
    const task = makeTask({ description: "- [ ] ligar" });
    const { api } = await open(task, {
      "POST /api/v1/tasks/:id/description/checkbox": () =>
        reply(409, {
          error:
            "That checklist item changed since you saw it; nothing was saved",
          current: task,
        }),
    });
    const reads = () =>
      api.calls.filter(
        (call) => call.method === "GET" && call.path === "/api/v1/tasks/1",
      ).length;
    const before = reads();
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    expect(
      await screen.findByText(/checklist item changed/),
    ).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "ligar" })).not.toBeChecked();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  test("while a pasted image is still uploading, the description and a new comment cannot be submitted", async () => {
    const begin = deferred<unknown>();
    const { api } = await open(makeTask(), {
      "GET /api/v1/attachments/limits": () => ({
        configured: true,
        maxBytes: 25 * 1024 * 1024,
        inlineMaxBytes: 5 * 1024 * 1024,
        urlTtlSeconds: 300,
      }),
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
      "GET /api/v1/tasks/:id/comments": () => ({ data: [] }),
      "POST /api/v1/tasks/:id/attachments": () => begin.promise,
    });
    const paste = (target: HTMLElement) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          files: [new File(["x"], "tela.png", { type: "image/png" })],
          getData: () => "",
          types: ["Files"],
        },
      });
      target.dispatchEvent(event);
    };
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Add a description|Adicionar/,
      }),
    );
    const description = screen.getByRole("textbox", {
      name: /Description|Descrição/,
    });
    fireEvent.change(description, { target: { value: "texto" } });
    const comment = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(comment, { target: { value: "olha" } });
    await waitFor(() =>
      expect(
        api.calls.some((c) => c.path === "/api/v1/attachments/limits"),
      ).toBe(true),
    );
    await act(async () => {
      paste(description);
      paste(comment);
    });
    const save = screen.getByRole("button", { name: /^(Save|Salvar)$/ });
    const post = screen.getByRole("button", { name: /^(Comment|Comentar)$/ });
    await waitFor(() => expect(save).toBeDisabled());
    expect(post).toBeDisabled();
    fireEvent.click(save);
    fireEvent.click(post);
    fireEvent.keyDown(description, { key: "Enter", metaKey: true });
    fireEvent.keyDown(comment, { key: "Enter", ctrlKey: true });
    expect(
      api
        .writes()
        .filter((c) => c.method === "PATCH" || /comments/.test(c.path)),
    ).toHaveLength(0);
    // NOTE: once the uploads settle (here, refused), both can be submitted again.
    await act(async () => {
      begin.resolve(reply(413, { error: "too large" }));
    });
    await waitFor(() => expect(save).not.toBeDisabled());
    expect(post).not.toBeDisabled();
  });

  // NOTE: fazer-ai/projects#210. Any file pasted into or dropped on the description becomes an
  // attachment of the task (begin, the presigned PUT, complete); an image goes in embedded and any
  // other file as a link.
  for (const [how, name, type, markdown] of [
    [
      "drop",
      "tela.png",
      "image/png",
      "![tela.png](/api/v1/attachments/9/content)",
    ],
    [
      "paste",
      "tela.png",
      "image/png",
      "![tela.png](/api/v1/attachments/9/content)",
    ],
    [
      "drop",
      "nota.pdf",
      "application/pdf",
      "[nota.pdf](/api/v1/attachments/9/content)",
    ],
    [
      "paste",
      "nota.pdf",
      "application/pdf",
      "[nota.pdf](/api/v1/attachments/9/content)",
    ],
  ] as const) {
    test(`${name} ${how === "drop" ? "dropped on" : "pasted into"} the description becomes an attachment of the task and lands in the text`, async () => {
      // NOTE: the bucket's side of the upload, a presigned PUT that answers 200.
      const puts: string[] = [];
      class FakeXhr {
        status = 0;
        upload = { onprogress: null };
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        open(_method: string, url: string) {
          puts.push(url);
        }
        setRequestHeader() {}
        send() {
          queueMicrotask(() => {
            this.status = 200;
            this.onload?.();
          });
        }
        abort() {}
      }
      const realXhr = globalThis.XMLHttpRequest;
      globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
      try {
        const ready = {
          id: "9",
          taskId: "1",
          commentId: null,
          fileName: name,
          contentType: type,
          size: 1,
          sha256: null,
          status: "READY",
          uploadedBy: {
            id: "1",
            handle: "gabriel",
            name: "Gabriel",
            kind: "HUMAN",
          },
          url: "/api/v1/attachments/9/content",
          preview: type === "image/png",
          createdAt: "2026-10-08T12:00:00.000Z",
        };
        const { api } = await open(makeTask(), {
          "GET /api/v1/attachments/limits": () => ({
            configured: true,
            maxBytes: 25 * 1024 * 1024,
            inlineMaxBytes: 5 * 1024 * 1024,
            urlTtlSeconds: 300,
          }),
          "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
          "GET /api/v1/tasks/:id/comments": () => ({ data: [] }),
          "POST /api/v1/tasks/:id/attachments": () =>
            reply(201, {
              attachment: { ...ready, status: "PENDING" },
              upload: {
                method: "PUT",
                url: "https://bucket.example/attachments/k?X-Amz-Signature=s",
                headers: { "content-type": type },
                expiresAt: "2026-10-08T12:05:00.000Z",
              },
            }),
          "POST /api/v1/attachments/:id/complete": () => ({
            attachment: ready,
          }),
        });
        fireEvent.click(
          await screen.findByRole("button", {
            name: /Add a description|Adicionar/,
          }),
        );
        const description = screen.getByRole("textbox", {
          name: /Description|Descrição/,
        }) as HTMLTextAreaElement;
        fireEvent.change(description, { target: { value: "veja " } });
        description.focus();
        description.setSelectionRange(5, 5);
        await waitFor(() =>
          expect(
            api.calls.some((c) => c.path === "/api/v1/attachments/limits"),
          ).toBe(true),
        );
        const file = new File(["x"], name, { type });
        const event = new Event(how, { bubbles: true, cancelable: true });
        Object.defineProperty(
          event,
          how === "drop" ? "dataTransfer" : "clipboardData",
          {
            value: {
              files: [file],
              items: [{ kind: "file", type }],
              types: ["Files"],
              getData: () => "",
            },
          },
        );
        await act(async () => {
          description.dispatchEvent(event);
        });
        expect(event.defaultPrevented).toBe(true);
        await waitFor(() => expect(description.value).toBe(`veja ${markdown}`));
        expect(
          api.calls.find(
            (c) =>
              c.method === "POST" && c.path === "/api/v1/tasks/1/attachments",
          )?.body,
        ).toMatchObject({ fileName: name, contentType: type });
        expect(puts).toEqual([
          "https://bucket.example/attachments/k?X-Amz-Signature=s",
        ]);
        expect(
          api.calls.some((c) => c.path === "/api/v1/attachments/9/complete"),
        ).toBe(true);
      } finally {
        globalThis.XMLHttpRequest = realXhr;
      }
    });
  }

  test("cells copied from a spreadsheet (a PNG beside text/html and text/plain) paste as text, with no upload", async () => {
    const { api } = await open(makeTask(), {
      "GET /api/v1/attachments/limits": () => ({
        configured: true,
        maxBytes: 25 * 1024 * 1024,
        inlineMaxBytes: 5 * 1024 * 1024,
        urlTtlSeconds: 300,
      }),
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
      "GET /api/v1/tasks/:id/comments": () => ({ data: [] }),
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Add a description|Adicionar/,
      }),
    );
    const description = screen.getByRole("textbox", {
      name: /Description|Descrição/,
    }) as HTMLTextAreaElement;
    fireEvent.change(description, { target: { value: "veja " } });
    await waitFor(() =>
      expect(
        api.calls.some((c) => c.path === "/api/v1/attachments/limits"),
      ).toBe(true),
    );
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        files: [new File(["x"], "image.png", { type: "image/png" })],
        getData: (type: string) =>
          type === "text/plain" ? "a\tb" : "<table><tr><td>a</td></tr></table>",
        types: ["text/plain", "text/html", "Files"],
      },
    });
    await act(async () => {
      description.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(description.value).toBe("veja ");
    expect(
      api.calls.some((c) => c.method === "POST" && /attachments/.test(c.path)),
    ).toBe(false);
  });

  test("a file over the section's limit is refused by name with no request, and leaves no placeholder", async () => {
    const { api } = await open(makeTask(), {
      "GET /api/v1/attachments/limits": () => ({
        configured: true,
        maxBytes: 2,
        inlineMaxBytes: 2,
        urlTtlSeconds: 300,
      }),
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
      "GET /api/v1/tasks/:id/comments": () => ({ data: [] }),
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: /Add a description|Adicionar/,
      }),
    );
    const description = screen.getByRole("textbox", {
      name: /Description|Descrição/,
    }) as HTMLTextAreaElement;
    fireEvent.change(description, { target: { value: "veja " } });
    await waitFor(() =>
      expect(
        api.calls.some((c) => c.path === "/api/v1/attachments/limits"),
      ).toBe(true),
    );
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        files: [new File(["abc"], "grande.pdf", { type: "application/pdf" })],
        getData: () => "",
        types: ["Files"],
      },
    });
    await act(async () => {
      description.dispatchEvent(event);
    });
    expect(
      await screen.findByText(/grande\.pdf (is over|passa do)/),
    ).toBeInTheDocument();
    await waitFor(() => expect(description.value).toBe("veja "));
    expect(
      api.calls.some((c) => c.method === "POST" && /attachments/.test(c.path)),
    ).toBe(false);
  });

  test("delete asks first, then sends DELETE and closes the panel", async () => {
    const { api, onClose } = await open(makeTask(), {
      "DELETE /api/v1/tasks/:id": () => ({ id: "1" }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Delete|Excluir)$/ }),
    );
    const dialog = await screen
      .findByRole("alertdialog")
      .catch(() => screen.findAllByRole("dialog"));
    const confirmScope = Array.isArray(dialog)
      ? dialog[dialog.length - 1]
      : dialog;
    expect(api.writes()).toHaveLength(0);
    fireEvent.click(
      within(confirmScope as HTMLElement).getByRole("button", {
        name: /^(Delete|Excluir)$/,
      }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.method).toBe("DELETE");
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  // NOTE: fazer-ai/projects#479. The delete toast names the task it deleted, so its Undo is not
  // mistaken for another one on screen.
  test("the delete toast names the task", async () => {
    const { onClose } = await open(makeTask({ title: "Renovar o alvará" }), {
      "DELETE /api/v1/tasks/:id": () => ({ success: true }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Delete|Excluir)$/ }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: /Delete this task|Excluir esta tarefa/,
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: /^(Delete|Excluir)$/ }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(
      await screen.findByText(
        /^(Deleted #1 “Renovar o alvará”|#1 “Renovar o alvará” excluída)$/,
      ),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#387. The delete toast offers Undo, which brings the task back from the
  // trash.
  test("Undo on the delete toast restores the task", async () => {
    const { api, onClose } = await open(makeTask(), {
      "DELETE /api/v1/tasks/:id": () => ({ success: true }),
      "POST /api/v1/tasks/:id/restore": () => makeTask(),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Delete|Excluir)$/ }),
    );
    const confirm = await screen.findByRole("dialog", {
      name: /Delete this task|Excluir esta tarefa/,
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: /^(Delete|Excluir)$/ }),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Undo|Desfazer)$/ }),
    );
    await waitFor(() =>
      expect(api.writes().map((call) => `${call.method} ${call.path}`)).toEqual(
        ["DELETE /api/v1/tasks/1", "POST /api/v1/tasks/1/restore"],
      ),
    );
    // NOTE: a hang ceiling, not a budget: under the whole suite the toast lands past the default
    // second.
    expect(
      await screen.findByText(
        /Task restored|Tarefa restaurada/,
        {},
        { timeout: 10_000 },
      ),
    ).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#314. Both dialogs are opened by code from the panel's own buttons, so
  // closing them used to drop focus on <body> and the next Escape no longer started in the panel.
  test("closing Move returns focus to its button in the panel, which stays open", async () => {
    await open(makeTask(), {
      "GET /api/v1/projects/tree": () => ({ data: [] }),
    });
    const button = await screen.findByRole("button", {
      name: /Move to|Mover para/,
    });
    button.focus();
    fireEvent.click(button);
    const move = await screen.findByRole("dialog", {
      name: /Move task|Mover tarefa/,
    });
    fireEvent.keyDown(move, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: /Move task|Mover tarefa/ }),
      ).toBeNull(),
    );
    await act(async () => new Promise((r) => setTimeout(r, 5)));
    expect(screen.getByRole("dialog", { name: "Task" })).toBeTruthy();
    expect(document.activeElement).toBe(button);
  });

  test("cancelling the delete confirmation returns focus to Delete in the panel", async () => {
    const { api } = await open(makeTask());
    const button = await screen.findByRole("button", {
      name: /^(Delete|Excluir)$/,
    });
    button.focus();
    fireEvent.click(button);
    const confirm = await screen.findByRole("dialog", {
      name: /Delete this task|Excluir esta tarefa/,
    });
    fireEvent.click(
      within(confirm).getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", {
          name: /Delete this task|Excluir esta tarefa/,
        }),
      ).toBeNull(),
    );
    await act(async () => new Promise((r) => setTimeout(r, 5)));
    expect(api.writes()).toHaveLength(0);
    expect(document.activeElement).toBe(button);
  });

  test("the project name links to that project's page", async () => {
    await open(
      makeTask({
        project: { id: "10", title: "Financeiro", kind: "STANDARD" },
      }),
    );
    expect(
      await screen.findByRole("link", { name: "Financeiro" }),
    ).toHaveAttribute("href", "/p/10");
  });

  test("the personal project reads in the reader's language from the task's own `kind`, with no project tree around the panel", async () => {
    await open(
      makeTask({
        project: { id: "1", title: "Pessoal", kind: "PERSONAL" },
      }),
    );
    expect(
      await screen.findByRole("link", { name: "Personal" }),
    ).toHaveAttribute("href", "/p/1");
    expect(screen.queryByRole("link", { name: "Pessoal" })).toBeNull();
  });

  // NOTE: fazer-ai/projects#248. An assignee's chip (avatar and name) is the button that opens the
  // person card; the chip's own remove button stays what it was.
  test("an assignee's chip opens the person card, with the link to that person's tasks", async () => {
    await open(
      makeTask({
        assignees: [
          {
            id: "3",
            handle: "lucia",
            name: "Lúcia Andrade",
            kind: "HUMAN",
            avatarUrl: null,
          },
        ],
      } as Partial<Task>),
      {
        "GET /api/v1/people/:handle": () => ({
          id: "3",
          handle: "lucia",
          name: "Lúcia Andrade",
          kind: "HUMAN",
          timezone: "America/Sao_Paulo",
          avatarUrl: null,
          owner: null,
        }),
      },
    );
    const chip = await screen.findByRole("button", {
      name: /^Lúcia Andrade: (open card|abrir cartão)$/,
    });
    expect(chip).toHaveTextContent("Lúcia Andrade");
    expect(
      screen.getByRole("button", { name: /^(Remove|Remover) Lúcia Andrade$/ }),
    ).toBeInTheDocument();

    fireEvent.click(chip);
    const card = await screen.findByRole("dialog", {
      name: /^(Lúcia Andrade's card|Cartão de Lúcia Andrade)$/,
    });
    expect(within(card).getByText("@lucia")).toBeInTheDocument();
    expect(
      await within(card).findByText(/^Sao Paulo \(GMT/),
    ).toBeInTheDocument();
    expect(
      within(card).getByRole("link", { name: /^(View tasks|Ver tarefas)$/ }),
    ).toHaveAttribute("href", "/pessoas/lucia");
  });

  // NOTE: fazer-ai/projects#289. A bare address in the description or in a comment is a link.
  test("a bare address in the description and in a comment is a link", async () => {
    await open(
      makeTask({
        description: "Contrato em https://fazer.ai/contrato.",
        commentsCount: 1,
      }),
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: [
            {
              id: "70",
              taskId: "1",
              authorId: null,
              author: null,
              body: "PR: www.github.com/fazer-ai/projects/pull/2",
              mentionUserIds: [],
              mentionedHandles: [],
              reactions: [],
              createdAt: "2026-09-27T12:00:00.000Z",
              updatedAt: "2026-09-27T12:00:00.000Z",
              editedAt: null,
            },
          ],
          total: 1,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
      },
    );
    expect(
      await screen.findByRole("link", { name: "https://fazer.ai/contrato" }),
    ).toHaveAttribute("href", "https://fazer.ai/contrato");
    expect(
      await screen.findByRole("link", {
        name: "www.github.com/fazer-ai/projects/pull/2",
      }),
    ).toHaveAttribute(
      "href",
      "https://www.github.com/fazer-ai/projects/pull/2",
    );
  });

  // NOTE: fazer-ai/projects#328. On the task's own page (`/t/1`), a relative image or link in the
  // description or a comment resolved against that page and became a link to `/t/...`. It is shown as
  // written and is no link; an absolute one and an attachment are untouched.
  test("a relative image or link in the description and in a comment is shown as written, with no link", async () => {
    const happyDOM = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    const before = window.location.href;
    happyDOM.setURL("http://localhost:3000/t/1");
    try {
      await open(
        makeTask({
          description:
            "![](inexistente.png) [doc](docs/a.md) [site](https://example.com/a.md)",
          commentsCount: 1,
        }),
        {
          "GET /api/v1/tasks/:id/comments": () => ({
            data: [
              {
                id: "70",
                taskId: "1",
                authorId: null,
                author: null,
                body: "![print](tela.png) [spec](../spec.md) ![arquivo](/api/v1/attachments/9/content)",
                mentionUserIds: [],
                mentionedHandles: [],
                reactions: [],
                createdAt: "2026-09-27T12:00:00.000Z",
                updatedAt: "2026-09-27T12:00:00.000Z",
                editedAt: null,
              },
            ],
            total: 1,
            limit: 200,
            offset: 0,
          }),
          "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
        },
      );
      expect(await screen.findByRole("link", { name: "site" })).toHaveAttribute(
        "href",
        "https://example.com/a.md",
      );
      await screen.findByText("spec");
      expect(screen.getByText("inexistente.png")).toBeInTheDocument();
      expect(screen.getByText("doc").closest("a")).toBeNull();
      expect(screen.getByText("spec").closest("a")).toBeNull();
      expect(screen.getByText("print").closest("a")).toBeNull();
      expect(
        [...document.querySelectorAll("a[href]")].filter((a) =>
          /^\/t\/(inexistente|docs|tela|spec)/.test(
            a.getAttribute("href") ?? "",
          ),
        ),
      ).toEqual([]);
      expect(
        document.querySelector('img[src="/api/v1/attachments/9/content"]'),
      ).not.toBeNull();
    } finally {
      happyDOM.setURL(before);
    }
  });

  test("the new-comment draft survives switching to another tab and back", async () => {
    await open(makeTask(), {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(composer, { target: { value: "Rascunho em andamento" } });

    fireEvent.click(screen.getByRole("tab", { name: /Links/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Comments|Comentários/ }));

    expect(
      await screen.findByRole("textbox", {
        name: /New comment|Novo comentário/,
      }),
    ).toHaveValue("Rascunho em andamento");
  });

  test("a comment draft still guards the panel's close after switching away from Comments", async () => {
    // NOTE: <TaskComments> unmounts on every tab switch, taking its own `useUnsavedChanges` call
    // with it; the draft's dirty report has to come from the lifted state in TaskDetail instead, or
    // closing the panel from another tab silently drops it with no confirmation (round 2 review).
    await open(makeTask(), {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(composer, { target: { value: "Rascunho em andamento" } });

    fireEvent.click(screen.getByRole("tab", { name: /Links/ }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
  });

  // NOTE: Codex r2 on #488 (fazer-ai/projects#458).
  test("a reply being written under a root written offline still guards the close after the root takes its server id", async () => {
    const { resolveTemporaryCommentIdForTests } = await import(
      "@/client/lib/offlineQueue"
    );
    const { replacePostedComment } = await import(
      "@/client/lib/postedComments"
    );
    const rootOf = (id: string) => ({
      id,
      entityType: "TASK",
      entityId: "1",
      authorId: "1",
      author: null,
      authorVia: "WEB",
      body: "a raiz",
      parentId: null,
      mentionUserIds: [],
      mentionedHandles: [],
      reactions: [],
      editedAt: null,
      editedBy: null,
      createdAt: "2026-09-23T20:00:00.000Z",
      updatedAt: "2026-09-23T20:00:00.000Z",
    });
    await open(makeTask({ commentsCount: 1 }), {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [
          {
            ...rootOf("offline-kr"),
            replies: [],
            repliesCount: 0,
            deleted: false,
          },
        ],
        total: 1,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
    });
    await screen.findByText("a raiz");
    fireEvent.click(
      screen.getByRole("button", { name: /^(Reply|Responder)$/ }),
    );
    fireEvent.change(
      await screen.findByRole("textbox", { name: /^(Reply|Resposta)$/ }),
      { target: { value: "meio escrito" } },
    );
    resolveTemporaryCommentIdForTests("offline-kr", "50");
    act(() => replacePostedComment("offline-kr", rootOf("50") as never));
    await waitFor(() =>
      expect(document.querySelector("[data-comment-id='50']")).not.toBeNull(),
    );
    fireEvent.click(screen.getByRole("tab", { name: /Links/ }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
  });

  test("the comment composer is disabled while posting, so nothing typed then is lost", async () => {
    const gate = deferred();
    const { api } = await open(makeTask(), {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": async (call) => {
        await gate.promise;
        return {
          id: "9",
          entityType: "TASK",
          entityId: "1",
          authorId: "1",
          author: null,
          authorVia: "WEB",
          body: (call.body as { body: string }).body,
          mentionUserIds: [],
          mentionedHandles: [],
          reactions: [],
          editedAt: null,
          createdAt: "2026-09-23T20:00:00.000Z",
          updatedAt: "2026-09-23T20:00:00.000Z",
        };
      },
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(composer, { target: { value: "primeiro" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    // NOTE: disabled while the request is in flight, so nothing typed now can be silently dropped
    // when the response clears the draft.
    expect(composer).toBeDisabled();
    await act(async () => gate.resolve());
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(composer).not.toBeDisabled();
    expect(composer).toHaveValue("");
  });

  test("the composer's posting lock survives switching tabs, so a submission cannot be posted twice", async () => {
    // NOTE: `posting` is lifted here (round 5 review) for the same reason `draft` already was:
    // <TaskComments> unmounts on a tab switch, and a purely local `posting` would come back as
    // `false` on the remount while the lifted `draft` still shows the SAME submitted text, letting
    // the enabled-looking composer post it again, under a fresh idempotency key, once the user
    // switched back before the first response even landed.
    const gate = deferred();
    const { api } = await open(makeTask(), {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
      "POST /api/v1/tasks/:id/comments": async (call) => {
        await gate.promise;
        return {
          id: "9",
          entityType: "TASK",
          entityId: "1",
          authorId: "1",
          author: null,
          authorVia: "WEB",
          body: (call.body as { body: string }).body,
          mentionUserIds: [],
          mentionedHandles: [],
          reactions: [],
          editedAt: null,
          createdAt: "2026-09-23T20:00:00.000Z",
          updatedAt: "2026-09-23T20:00:00.000Z",
        };
      },
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(composer, { target: { value: "primeiro" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    expect(composer).toBeDisabled();

    fireEvent.click(screen.getByRole("tab", { name: /Links/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Comments|Comentários/ }));
    const remounted = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    // The lifted `posting` survives the remount, so the composer (and its Comment button) stay
    // disabled: nothing can post "primeiro" a second time before the first response lands.
    expect(remounted).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    ).toBeDisabled();

    await act(async () => gate.resolve());
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(
      await screen.findByRole("textbox", {
        name: /New comment|Novo comentário/,
      }),
    ).toHaveValue("");
  });

  test("complete from the panel posts the completion", async () => {
    const task = makeTask({ dueAt: zonedIso("2026-09-23", "12:00", TZ) });
    const { api } = await open(task, {
      "POST /api/v1/tasks/:id/complete": () => ({
        task: { ...task, doneAt: new Date().toISOString() },
        rolled: null,
      }),
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Complete|Concluir)$/ }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.path).toBe("/api/v1/tasks/1/complete");
  });

  test("a second click on the panel's own Complete button, whose reread never lands, sends a second completion, which the server treats as a no-op", async () => {
    // NOTE: `actions.complete()`'s reread is fire-and-forget (`invalidate()`), and this panel's own
    // GET /api/v1/tasks/:id (the `open()` fixture's default) never reflects the completion here, on
    // purpose: nothing in this test ever updates `current`, so the button re-enables against the
    // SAME, still-stale `task` prop once the first write settles. Rounds 15-31 locked the button
    // against exactly this; round 35 (team decision, see decisions[]) deleted that lock, because
    // whether a second completion of the SAME occurrence does anything is the SERVER's decision now
    // (its own `rollSeq` dedupe, docs/recurrence.md) -- this fake, unlike the real server, always
    // answers with a fresh roll, so it stands in for "the client sends it, whatever happens next is
    // not this component's problem"; taskMutations.test.ts's "complete duplo" is what actually pins
    // the server-shaped no-op.
    const task = makeTask({
      dueAt: zonedIso("2026-09-23", "12:00", TZ),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    const { api } = await open(task, {
      "POST /api/v1/tasks/:id/complete": () => ({
        task: {
          ...task,
          dueAt: zonedIso("2026-09-24", "12:00", TZ),
          updatedAt: new Date().toISOString(),
        },
        rolled: {
          previousDueAt: task.dueAt,
          nextDueAt: zonedIso("2026-09-24", "12:00", TZ),
        },
      }),
    });
    const button = await screen.findByRole("button", {
      name: /^(Complete|Concluir)$/,
    });
    fireEvent.click(button);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await waitFor(() => expect(button).not.toBeDisabled());
    fireEvent.click(button);
    await waitFor(() => expect(api.writes()).toHaveLength(2));
  });

  test("a completion the panel's own button sends that the API refuses does not lock the button", async () => {
    // NOTE: `actions.complete()` catches its own failure into a toast and never rethrows, so
    // latching the lock unconditionally on "the write settled" locked this button forever over a
    // task that never actually completed (round 15 review, same bug as TaskRow's checkbox).
    const task = makeTask({ dueAt: zonedIso("2026-09-23", "12:00", TZ) });
    await open(task, {
      "POST /api/v1/tasks/:id/complete": () =>
        reply(422, { error: "Tarefa já concluída" }),
    });
    const button = await screen.findByRole("button", {
      name: /^(Complete|Concluir)$/,
    });
    fireEvent.click(button);
    expect(await screen.findByText("Tarefa já concluída")).toBeInTheDocument();
    expect(button).not.toBeDisabled();
  });
});

// The single per-task write queue (round 25 review, replacing rounds 19-24's per-field queues and
// busy-lock patchwork): title, description, status, priority, dates, assignees, labels, complete
// and reopen all chain onto ONE promise (`enqueue` in `TaskPanelBody`), so the server never sees
// two requests for this task in flight at once, and each response is merged over whatever the
// client's state has become by the time its OWN turn comes (`mergeKeys`, scoped by `FIELD_KEYS` so
// a live WebSocket reread of an unrelated field between two of this task's own writes survives).
// `TaskLinks` and `TaskRecurrence` are not repeated here: both disable their own control for the
// whole round trip (rounds 15/17), so a second write of theirs cannot even START while the first is
// still in flight, which this family's race requires.
describe("the single write queue invariant (family 1)", () => {
  test("priority vs priority: two writes of the SAME field are sent to the server one at a time, never overlapping", async () => {
    // NOTE: the priority select has no `disabled={saving}` of its own, so a second write of the
    // SAME field could always start before the first one's response landed. `mergeKeys` alone only
    // protects the client's own state from a stale RESPONSE; it does nothing about the two PATCH
    // *requests* themselves reaching the server out of order, which the server has no way to tell
    // apart from two independent, intentional edits. The task's single write queue closes that: the
    // second PATCH is not even SENT until the first one has settled.
    const first = deferred<Task>();
    const second = deferred<Task>();
    const calls: string[] = [];
    const task = makeTask({ priority: 0 });
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "PATCH /api/v1/tasks/:id": (call) => {
        const body = call.body as Partial<Task>;
        calls.push(String(body.priority));
        return body.priority === 3 ? first.promise : second.promise;
      },
    });
    const priority = await screen.findByRole("combobox", { name: /Priority/ });
    fireEvent.change(priority, { target: { value: "3" } }); // issued first, held open by `first`
    fireEvent.change(priority, { target: { value: "1" } }); // issued second, right after

    // The second PATCH must not reach the server while the first is still in flight.
    await act(async () => {});
    expect(calls).toEqual(["3"]);

    await act(async () => {
      first.resolve({ ...task, priority: 3 });
    });
    // Only once the first settles does the second's own PATCH actually go out.
    await waitFor(() => expect(calls).toEqual(["3", "1"]));

    await act(async () => {
      second.resolve({ ...task, priority: 1 });
    });
    expect(priority).toHaveValue("1");
  });

  test("title vs status: a slower write is not even SENT until a faster, more recently issued one settles", async () => {
    // NOTE: before round 25, title and status each had their OWN field queue, so both PATCHes could
    // be in flight at once and only `fieldSeqRef`'s per-key ownership decided which response won.
    // With one queue per TASK, the second write (status) cannot reach the server until the first
    // (title) has settled, so there is no "slower response" to guard against anymore; this pins
    // that ordering, and that each response is still merged only over the keys it actually owns.
    const titlePatch = deferred<Task>();
    const statusPatch = deferred<Task>();
    const calls: string[] = [];
    const task = makeTask({ title: "Original", statusId: "2" });
    const { setServerTask } = await open(task, {
      "PATCH /api/v1/tasks/:id": (call) => {
        const body = call.body as Partial<Task>;
        calls.push("title" in body ? "title" : "status");
        return "title" in body ? titlePatch.promise : statusPatch.promise;
      },
    });
    const title = await screen.findByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "Renomeada" } });
    fireEvent.blur(title); // issues the title PATCH first, held open by `titlePatch`

    const status = await screen.findByRole("combobox", { name: /Status/ });
    // NOTE: not waiting for `status` to be enabled first: it is already disabled by `busy` (the
    // title write is in flight), same as the priority select's own back-to-back edits above, and
    // the point of this test is that firing it anyway still queues the write rather than losing it.
    fireEvent.change(status, { target: { value: "4" } }); // queued behind the title write

    await act(async () => {});
    expect(calls).toEqual(["title"]);

    await act(async () => {
      setServerTask({ ...task, title: "Renomeada" });
      titlePatch.resolve({ ...task, title: "Renomeada" });
    });
    expect(title).toHaveValue("Renomeada");
    // Only once the title write settles does the status PATCH actually go out.
    await waitFor(() => expect(calls).toEqual(["title", "status"]));

    await act(async () => {
      setServerTask({ ...task, title: "Renomeada", statusId: "4" });
      statusPatch.resolve({ ...task, title: "Renomeada", statusId: "4" });
    });
    expect(title).toHaveValue("Renomeada");
    expect(status).toHaveValue("4");
  });

  test("a second status change queues behind the first, applied over whatever state its own turn finds", async () => {
    // NOTE: round 23 gave status its own `busy`-based exclusivity with the Complete button, refusing
    // a second status change outright while the first was in flight. Round 25 replaced that with the
    // single task-wide queue: a second status change is no longer refused, it QUEUES, exactly like
    // any other field now (see the priority test above). The Select stays disabled only until React
    // re-renders with `busy`, so both changes fired in the same tick still both reach the queue.
    const first = deferred<Task>();
    const second = deferred<Task>();
    const calls: string[] = [];
    const task = makeTask({ statusId: "2" });
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "PATCH /api/v1/tasks/:id": (call) => {
        const body = call.body as Partial<Task>;
        calls.push(String(body.statusId));
        return body.statusId === "4" ? first.promise : second.promise;
      },
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } }); // issued first, held open by `first`
    fireEvent.change(status, { target: { value: "2" } }); // issued second, right after

    await act(async () => {});
    expect(calls).toEqual(["4"]);

    await act(async () => {
      first.resolve({ ...task, statusId: "4" });
    });
    await waitFor(() => expect(calls).toEqual(["4", "2"]));

    await act(async () => {
      second.resolve({ ...task, statusId: "2" });
    });
    await waitFor(() => expect(status).not.toBeDisabled());
    expect(status).toHaveValue("2");
  });

  test("dates queued behind a reopen: the reopen's own response cannot reinstate a date the dates write already set", async () => {
    // NOTE: `status`/`completion` share their whole key set (`COMPLETION_KEYS`), and
    // `dates`/`completion` already overlap (`startAt`/`dueAt`/`allDay`). Before round 25 this pair
    // could be genuinely concurrent (two separate field queues), and only `fieldSeqRef`'s per-key
    // ownership decided which response won a shared key. With one queue per task, the dates PATCH
    // cannot even be SENT until the reopen has settled, so it is always the dates write's own
    // response that is the more recent one for `dueAt`, by construction.
    const reopenPatch = deferred<Task>();
    const datesPatch = deferred<Task>();
    const calls: string[] = [];
    const task = makeTask({
      doneAt: "2026-09-20T12:00:00-03:00",
      dueAt: "2026-09-20T12:00:00-03:00",
    });
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "POST /api/v1/tasks/:id/reopen": () => {
        calls.push("reopen");
        return reopenPatch.promise;
      },
      "PATCH /api/v1/tasks/:id": () => {
        calls.push("dates");
        return datesPatch.promise;
      },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Reopen|Reabrir)$/ }),
    ); // "completion", issued first, held open by `reopenPatch`

    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due); // "dates", queued behind the reopen

    await act(async () => {});
    expect(calls).toEqual(["reopen"]);

    await act(async () => {
      reopenPatch.resolve({ ...task, doneAt: null });
    });
    // Only once the reopen settles does the dates PATCH actually go out.
    await waitFor(() => expect(calls).toEqual(["reopen", "dates"]));

    await act(async () => {
      datesPatch.resolve({
        ...task,
        doneAt: null,
        dueAt: "2026-10-15T12:00:00-03:00",
      });
    });
    expect(due).toHaveValue("2026-10-15");
  });

  test("editing the due date locks the Complete button for the whole time its own PATCH is in flight", async () => {
    // NOTE: `dueAt`/`startAt`/`allDay` are already in `COMPLETION_KEYS` (a completion roll can
    // move them). What no client-side response-merge can undo is a server-side side effect a stale
    // REQUEST already caused: if this dates PATCH is still in flight when Complete is clicked, and
    // the completion reaches the server FIRST, it rolls the recurring task using the dates as they
    // were BEFORE this edit, and the delayed dates PATCH then lands against the ALREADY ROLLED next
    // occurrence, overwriting ITS dates with values meant for the one just completed (round 24
    // review). The single write queue's shared `busy` count, which the Complete button's `loading`
    // reads, closes that window for every field now, not only dates.
    const datesPatch = deferred<Task>();
    const task = makeTask({ dueAt: "2026-09-20T12:00:00-03:00" });
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "PATCH /api/v1/tasks/:id": () => datesPatch.promise,
    });
    const completeButton = () =>
      screen.getByRole("button", { name: /^(Complete|Concluir)$/ });
    expect(completeButton()).not.toBeDisabled();

    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due); // "dates", held open by `datesPatch`

    // The Complete button must not be clickable while this dates write is in flight: clicking it
    // now would race a recurring roll against dates meant for the occurrence being completed.
    await act(async () => {});
    expect(completeButton()).toBeDisabled();

    await act(async () => {
      datesPatch.resolve({ ...task, dueAt: "2026-10-15T12:00:00-03:00" });
    });
    await waitFor(() => expect(completeButton()).not.toBeDisabled());
  });

  test("a status change into DONE merges the completion fields its own response carries, not just statusId", async () => {
    // NOTE: a `statusId` PATCH that moves a task into or out of DONE goes through the SAME
    // completion service path `complete()`/`reopen()` do (docs/recurrence.md), so its response
    // carries the same completion fields a roll can move: `doneAt`, `recurrence`, the rolled
    // `dueAt`. `status` and `completion` share their whole key list (`COMPLETION_KEYS`, round 20
    // review) so this response is trusted for all of them, not discarded down to just
    // `statusId`/`status` (which would leave the panel offering "Complete" on an already-done task,
    // or showing a recurring task's OLD due date after the server already rolled it).
    const statusPatch = deferred<Task>();
    const task = makeTask({
      statusId: "2",
      dueAt: "2026-09-20T12:00:00-03:00",
    });
    let gets = 0;
    await open(task, {
      // The reread `invalidate()` fires after the write is NOT field-scoped (it wholesale replaces
      // `resource.data` with whatever GET answers), so it would mask a bug in the write's own
      // per-field merge by independently supplying the correct final state; hang it after the
      // panel's own initial load to see the merge's actual behavior.
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "PATCH /api/v1/tasks/:id": () => statusPatch.promise,
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } });
    await act(async () => {
      statusPatch.resolve({
        ...task,
        statusId: "4",
        doneAt: "2026-09-23T12:00:00-03:00",
        dueAt: "2026-10-20T12:00:00-03:00",
      });
    });
    expect(
      screen.getByRole("button", { name: /^(Reopen|Reabrir)$/ }),
    ).toBeInTheDocument();
    expect(await screen.findByLabelText(/^(Due|Vencimento)$/)).toHaveValue(
      "2026-10-20",
    );
  });

  // NOTE: Codex r22 on #392. Canceling an approved task undoes the completion the approval made, and
  // the status response says so (`lastApproval: null`): the block goes with it, not on the next read.
  test("a status change out of DONE takes the approval its own response no longer carries", async () => {
    const statusPatch = deferred<Task>();
    const task = makeTask({
      statusId: "9",
      status: {
        id: "9",
        workflowId: "1",
        name: "Feito",
        category: "DONE",
        color: null,
      },
      doneAt: "2026-10-12T15:00:00.000Z",
      isOpen: false,
      lastApproval: {
        by: {
          id: "2",
          handle: "lucas",
          name: "Lucas Moreira",
          kind: "HUMAN",
          avatarUrl: null,
          owner: null,
        },
        approvedAt: "2026-10-12T15:00:00.000Z",
      },
    });
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "GET /api/v1/statuses": () => ({
        data: [
          ...STATUSES,
          { ...STATUSES[0], id: "9", name: "Feito", category: "DONE" },
          { ...STATUSES[0], id: "8", name: "Cancelado", category: "CANCELED" },
        ],
      }),
      "PATCH /api/v1/tasks/:id": () => statusPatch.promise,
    });
    expect(
      await screen.findByText(/^(Approved|Aprovada)$/),
    ).toBeInTheDocument();
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "8" } });
    await act(async () => {
      statusPatch.resolve({
        ...task,
        statusId: "8",
        status: {
          id: "8",
          workflowId: "1",
          name: "Cancelado",
          category: "CANCELED",
          color: null,
        },
        doneAt: null,
        lastApproval: null,
      });
    });
    expect(screen.queryByText(/^(Approved|Aprovada)$/)).toBeNull();
  });

  test("a status change into DONE locks the Complete button for the whole time its own PATCH is in flight", async () => {
    // NOTE: a `statusId` PATCH moving the task into DONE rolls a recurring task through the SAME
    // completion service path `complete()` does, but it used to reach the server through the
    // ordinary `save()` chokepoint with none of `completionLockRef`'s guard: the Complete button
    // stayed clickable for the whole window between issuing this PATCH and its response landing,
    // so a click there could complete the SAME task a second time, each write with its own
    // idempotency key so the per-key dedup can't catch it (round 22 review). `busy` is now shared
    // across the whole write queue, so the button is locked for exactly as long as this write is
    // in flight.
    const statusPatch = deferred<Task>();
    const task = makeTask({ statusId: "2" });
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "GET /api/v1/statuses": () => ({
        data: [...STATUSES, { ...STATUSES[0], id: "9", category: "DONE" }],
      }),
      "PATCH /api/v1/tasks/:id": () => statusPatch.promise,
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    const completeButton = () =>
      screen.getByRole("button", { name: /^(Complete|Concluir)$/ });
    expect(completeButton()).not.toBeDisabled();

    fireEvent.change(status, { target: { value: "9" } }); // entering DONE, held open by `statusPatch`

    // The Complete button must not be clickable while this status-into-DONE write is in flight:
    // clicking it now would race the same occurrence through two independent completion PATCHes.
    await act(async () => {});
    expect(completeButton()).toBeDisabled();

    await act(async () => {
      statusPatch.resolve({
        ...task,
        statusId: "9",
        doneAt: "2026-09-23T12:00:00-03:00",
      });
    });
    expect(
      screen.getByRole("button", { name: /^(Reopen|Reabrir)$/ }),
    ).not.toBeDisabled();
  });

  test("a status change into a NON-done status also locks the Complete button while its own PATCH is in flight", async () => {
    // NOTE: round 22 only shared `busy` with the Complete button for a status change entering
    // DONE. An ordinary status change (say, into IN_PROGRESS) reached the server through the SAME
    // `save()` chokepoint but left the button clickable for the whole time IT was in flight too: if
    // the user then clicked Complete and its own write reached the server FIRST, the delayed,
    // now-stale status PATCH landed after and reopened the just-completed task (round 23 review).
    // `busy` is shared for EVERY write on the task's queue now, not only ones entering DONE.
    const statusPatch = deferred<Task>();
    const task = makeTask({ statusId: "2" });
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "PATCH /api/v1/tasks/:id": () => statusPatch.promise,
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    const completeButton = () =>
      screen.getByRole("button", { name: /^(Complete|Concluir)$/ });
    expect(completeButton()).not.toBeDisabled();

    fireEvent.change(status, { target: { value: "4" } }); // NOT entering DONE, held open

    await act(async () => {});
    expect(completeButton()).toBeDisabled();

    await act(async () => {
      statusPatch.resolve({ ...task, statusId: "4" });
    });
    expect(completeButton()).not.toBeDisabled();
  });

  test("a retried status change into DONE (its response lost) mints a fresh key and rereads the task on the failed attempt", async () => {
    // NOTE: round 38 review, team decision (see decisions[]): rounds 23/36 gave a `statusId` PATCH
    // entering DONE a retained retry key, reasoning it rolls a recurring task through the same
    // completion path `complete()` does, so a lost response's retry had to replay the SAME key or
    // risk rolling the NEXT occurrence too. Rounds 37-38 found this retained-key mechanism kept
    // producing new bugs of its own; the team decision deleted it rather than patching it again: no
    // key survives a failure, and `changeStatus`'s own catch rereads the task from the server
    // instead, so a completion that actually committed despite the lost response shows up as its
    // real state rather than inviting a blind, same-key retry.
    let fail = true;
    const task = makeTask({ statusId: "2" });
    let current = task;
    let gets = 0;
    const { api } = await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return current;
      },
      "GET /api/v1/statuses": () => ({
        data: [...STATUSES, { ...STATUSES[0], id: "9", category: "DONE" }],
      }),
      "PATCH /api/v1/tasks/:id": () => {
        if (fail) return reply(503, { error: "Erro de rede" });
        current = {
          ...current,
          statusId: "9",
          doneAt: "2026-09-23T12:00:00-03:00",
        };
        return current;
      },
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    const getsAfterOpen = gets;

    fireEvent.change(status, { target: { value: "9" } });
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    // NOTE: the failed attempt's own catch calls `invalidate()`, which reruns every registered read
    // -- this panel's own `resource.reload` included -- rereading the task from the server.
    await waitFor(() => expect(gets).toBeGreaterThan(getsAfterOpen));
    await waitFor(() => expect(status).not.toBeDisabled());
    fail = false;
    fireEvent.change(status, { target: { value: "9" } });
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^(Reopen|Reabrir)$/ }),
      ).toBeInTheDocument(),
    );
    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).not.toBe(
      first?.headers["idempotency-key"],
    );
    // NOTE: round 39 review, renamed round 40 (team decision, see decisions[]): `changeStatus`
    // sends the task's OWN occurrence identity (its dueAt, or its startAt when it has none) as
    // `occurrence` on every attempt, the SAME guard `useTaskActions.complete`'s own checkbox path
    // sends -- a `statusId` PATCH into DONE rolls a recurring task through the exact same server
    // path, so a sequential retry against an already-rolled row needs the exact same protection
    // against rolling the NEXT occurrence too.
    expect((first?.body as { occurrence?: unknown })?.occurrence).toBe(
      task.dueAt,
    );
    expect((second?.body as { occurrence?: unknown })?.occurrence).toBe(
      task.dueAt,
    );
  });

  test("assignees vs labels: queued one after the other, each field's own response never touches the other's", async () => {
    // NOTE: before round 25 these were two independent field queues, genuinely concurrent. With one
    // queue per task, the label write cannot reach the server until the assignee write settles; this
    // still pins that `mergeKeys` only ever applies the keys a given write's OWN response carries,
    // never clobbering a field a live reread already updated in between.
    const assigneePatch = deferred<Task>();
    const labelPatch = deferred<Task>();
    const calls: string[] = [];
    const task = makeTask({
      assignees: [
        {
          id: "3",
          handle: "lucia",
          name: "Lúcia Andrade",
          kind: "HUMAN",
          avatarUrl: null,
        },
      ],
    });
    const { setServerTask } = await open(task, {
      "PATCH /api/v1/tasks/:id": (call) => {
        const body = call.body as Partial<Task>;
        if ("removeAssigneeIds" in body) {
          calls.push("assignee");
          return assigneePatch.promise;
        }
        calls.push("label");
        return labelPatch.promise;
      },
    });
    fireEvent.click(screen.getByRole("button", { name: /Remove|Remover/ })); // assignee, issued first
    fireEvent.click(
      await screen.findByRole("button", { name: /Label|Rótulo/ }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "fiscal" })); // label, queued behind

    await act(async () => {});
    expect(calls).toEqual(["assignee"]);

    // The assignee removal settles first; its own response must not carry a stale, pre-label
    // `labels: []` over whatever the label write (not sent yet) will later apply.
    await act(async () => {
      setServerTask({ ...task, assignees: [] });
      assigneePatch.resolve({ ...task, assignees: [], labels: [] });
    });
    expect(screen.queryByText("Lúcia Andrade")).toBeNull();

    // Only once the assignee write settles does the label PATCH actually go out.
    await waitFor(() => expect(calls).toEqual(["assignee", "label"]));
    await act(async () => {
      setServerTask({
        ...task,
        assignees: [],
        labels: [{ id: "5", title: "fiscal", color: null }],
      });
      labelPatch.resolve({
        ...task,
        assignees: [],
        labels: [{ id: "5", title: "fiscal", color: null }],
      });
    });
    // NOTE: `getByText` alone is ambiguous here: the labels picker stays open after a pick (it has
    // no "apply" step, see `PickerPopover`'s own NOTE), so "fiscal" is on screen twice, once as the
    // still-open option and once as the new pill. The pill's own rounded-full shape narrows it down
    // from the still-open picker's `option` rows (`rounded-md`).
    const labelPill = () =>
      Array.from(document.querySelectorAll(".rounded-full.bg-bg-hover")).find(
        (el) => el.textContent?.includes("fiscal"),
      );
    await waitFor(() => expect(labelPill()).toBeTruthy());
  });

  test("dates: clearing a due date before its own earlier set resolves still sends the clear, and the earlier response cannot reinstate it", async () => {
    // NOTE: the exact round 19 finding. `commit()` used to compare the CLEAR against the stale,
    // still-dateless `saved` (the earlier PATCH hadn't resolved yet, so `task.dueAt` hadn't
    // followed), silently treated it as no change, and never sent it; the earlier PATCH's late
    // response then reinstated the date the user had already cleared.
    const setPatch = deferred<Task>();
    const task = makeTask({ dueAt: null });
    let clearCalls = 0;
    await open(task, {
      "PATCH /api/v1/tasks/:id": (call) => {
        const body = call.body as Partial<Task>;
        if (body.dueAt) return setPatch.promise;
        clearCalls += 1;
        return { ...task, dueAt: null };
      },
    });
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due); // issues the SET, held open by `setPatch`
    await waitFor(() => expect(due).toHaveValue("2026-10-15"));

    // NOTE: not `getByRole("button", { name: /Clear Due.../ })`: that button's accessible name is
    // built with `t()`'s interpolation (`"Clear {{field}}"`). `due`'s own wrapping row is
    // unambiguous instead: there is exactly one button (the clear "X") inside it once a date is set.
    fireEvent.click(
      within(due.closest("div") as HTMLElement).getByRole("button"),
    );
    // The draft clears right away (`onClear` sets local state synchronously), but the CLEAR's own
    // PATCH is queued behind the SET's still-open one: the task's single write queue serializes
    // every write, same field or not, so the clear is not actually SENT until the set settles.
    expect(due).toHaveValue("");
    expect(clearCalls).toBe(0);

    // Resolving the SET is what unblocks the queue and lets the clear's own PATCH finally go out.
    await act(async () => {
      setPatch.resolve({ ...task, dueAt: "2026-10-15T12:00:00-03:00" });
    });
    await waitFor(() => expect(clearCalls).toBe(1));

    // The SET's own (stale, still saying "2026-10-15") response, applied above, must not have
    // reinstated the date the user already cleared before the clear's own PATCH ever reached the
    // server.
    expect(due).toHaveValue("");
  });

  test("dates: a later pick survives an earlier pick's own late response", async () => {
    // NOTE: the exact round 47 finding. `commit()` clears `touchedRef` SYNCHRONOUSLY at call time,
    // well before its own write resolves, so committing October 20 while October 15's PATCH is still
    // open already reads `touchedRef.current === false` by the time October 15's own (now stale)
    // response lands and moves `saved` -- the sync effect resynced `draft` from that stale value,
    // overwriting the October 20 draft still queued behind it.
    const firstPatch = deferred<Task>();
    const secondPatch = deferred<Task>();
    const task = makeTask({ dueAt: null });
    let secondCalls = 0;
    const { setServerTask } = await open(task, {
      "PATCH /api/v1/tasks/:id": (call) => {
        const body = call.body as Partial<Task>;
        if (body.dueAt?.startsWith("2026-10-15")) return firstPatch.promise;
        secondCalls += 1;
        return secondPatch.promise;
      },
    });
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due); // issues the FIRST commit, held open by firstPatch
    await waitFor(() => expect(due).toHaveValue("2026-10-15"));

    fireEvent.change(due, { target: { value: "2026-10-20" } });
    fireEvent.blur(due); // issues the SECOND commit; queued behind the first, not sent yet
    expect(due).toHaveValue("2026-10-20");
    expect(secondCalls).toBe(0);

    // The FIRST commit's own (now stale) response lands while the second is still pending. It must
    // not resync the field back to the date it named: October 20 is the more recent, still
    // outstanding draft.
    // NOTE: the server reads back what it saved, as the reread behind each save asks it.
    setServerTask({ ...task, dueAt: "2026-10-15T09:00:00-03:00" });
    await act(async () => {
      firstPatch.resolve({ ...task, dueAt: "2026-10-15T09:00:00-03:00" });
    });
    expect(due).toHaveValue("2026-10-20");

    // Resolving the first is what unblocks the queue and lets the second's own PATCH finally go out.
    await waitFor(() => expect(secondCalls).toBe(1));
    setServerTask({ ...task, dueAt: "2026-10-20T09:00:00-03:00" });
    await act(async () => {
      secondPatch.resolve({ ...task, dueAt: "2026-10-20T09:00:00-03:00" });
    });
    expect(due).toHaveValue("2026-10-20");
  });
});

// Round 25's actual fix, table-driven: EVERY pair of (write A already in flight, write B the user
// issues next) across completion, status and dates must serialize, in EITHER order, plus the "other
// tab" case where a live update arrives while a write of this task is in flight. Each row proves the
// task's single write queue delays B's own PATCH until A settles, and that A's response never
// clobbers whatever B's write (or a live reread) has since made true. The concurrency itself (never
// two requests for this task in flight at once) is pinned once by "priority vs priority" and "title
// vs status" above; this table's job is to prove every FIELD PAIR reaches that same queue, since a
// pair sharing no key (e.g. title/dates) could otherwise look "safe" to leave unserialized and still
// hit the request-ordering defect round 25 named (a stale REQUEST reaching the server after a
// completion's roll, which no client-side response-merge can undo).
describe("round 25: every write pair on the same task serializes (table-driven)", () => {
  // NOTE: `dueAt`/`allDay` on the DONE status change and the reopen exercise the completion path;
  // `statusId` moving OUT of TODO (never into/out of DONE) exercises an ordinary status write that
  // shares no completion side effect, so both "status" rows below are genuinely distinct from
  // "completion".
  const DONE_STATUS = { ...STATUSES[0], id: "9", category: "DONE" };

  async function openPairTask(overrides: Partial<Task> = {}) {
    const task = makeTask({
      statusId: "2",
      dueAt: "2026-09-20T12:00:00-03:00",
      ...overrides,
    });
    const patches: {
      body: unknown;
      gate: ReturnType<typeof deferred<Task>>;
    }[] = [];
    let gets = 0;
    const reopenGate = deferred<Task>();
    const completeGate = deferred<{ task: Task; rolled: null }>();
    const { setServerTask, api } = await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? task : new Promise<never>(() => {});
      },
      "GET /api/v1/statuses": () => ({ data: [...STATUSES, DONE_STATUS] }),
      "POST /api/v1/tasks/:id/reopen": () => reopenGate.promise,
      "POST /api/v1/tasks/:id/complete": () => completeGate.promise,
      "PATCH /api/v1/tasks/:id": (call) => {
        const gate = deferred<Task>();
        patches.push({ body: call.body, gate });
        return gate.promise;
      },
    });
    return { task, setServerTask, api, patches, reopenGate, completeGate };
  }

  test("completion (reopen) then status: status is not sent until the reopen settles", async () => {
    const { patches, reopenGate } = await openPairTask({
      doneAt: "2026-09-20T12:00:00-03:00",
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Reopen|Reabrir)$/ }),
    ); // A: completion
    const status = await screen.findByRole("combobox", { name: /Status/ });
    fireEvent.change(status, { target: { value: "4" } }); // B: status, queued

    await act(async () => {});
    expect(patches).toHaveLength(0);
    await act(async () => {
      reopenGate.resolve({ ...makeTask({ statusId: "2" }), doneAt: null });
    });
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]?.body).toEqual({ statusId: "4" });
  });

  test("status then completion (reopen): reopen is not sent until the status write settles", async () => {
    const { task, patches } = await openPairTask({
      doneAt: "2026-09-20T12:00:00-03:00",
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } }); // A: status
    await act(async () => {});
    const reopenButton = () =>
      screen.getByRole("button", { name: /^(Reopen|Reabrir)$/ });
    expect(reopenButton()).toBeDisabled(); // B: completion, cannot even be clicked yet

    await act(async () => {
      patches[0]?.gate.resolve({ ...task, statusId: "4" }); // still doneAt: an ordinary status change
    });
    await waitFor(() => expect(reopenButton()).not.toBeDisabled());
  });

  test("completion (complete) then dates: dates is not sent until the completion settles", async () => {
    // NOTE: unlike the status Select, `TaskDatesField`'s own inputs are NOT disabled by `busy`
    // (round 24 NOTE: the field is meant to keep accepting edits while an earlier write of its own
    // is in flight), so editing due here is possible even while the completion is still pending;
    // what must still hold is that its PATCH is not actually SENT until the completion settles.
    const { task, patches, completeGate } = await openPairTask({
      dueAt: "2026-09-20T12:00:00-03:00",
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Complete|Concluir)$/ }),
    ); // A: completion
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due); // B: dates, queued behind the completion

    await act(async () => {});
    expect(patches).toHaveLength(0);

    await act(async () => {
      completeGate.resolve({
        task: { ...task, doneAt: "2026-09-23T12:00:00-03:00" },
        rolled: null,
      });
    });
    await waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]?.body).toEqual({ dueAt: "2026-10-15" });
  });

  test("dates then completion (complete): complete is not sent until the dates write settles", async () => {
    const { task, patches } = await openPairTask();
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due); // A: dates
    await act(async () => {});
    const completeButton = () =>
      screen.getByRole("button", { name: /^(Complete|Concluir)$/ });
    expect(completeButton()).toBeDisabled(); // B: completion, locked while dates is in flight

    await act(async () => {
      patches[0]?.gate.resolve({ ...task, dueAt: "2026-10-15T12:00:00-03:00" });
    });
    await waitFor(() => expect(completeButton()).not.toBeDisabled());
  });

  test("status then status: the second queues and applies over the state its own turn finds", async () => {
    const { patches } = await openPairTask();
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } }); // A
    fireEvent.change(status, { target: { value: "2" } }); // B, queued

    await act(async () => {});
    expect(patches).toHaveLength(1);
    await act(async () => {
      patches[0]?.gate.resolve({ ...makeTask(), statusId: "4" });
    });
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]?.body).toEqual({ statusId: "2" });
  });

  test("dates then dates: the second (a clear) queues and is not swallowed by the first's stale response", async () => {
    const { task, patches } = await openPairTask({ dueAt: null });
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due); // A: set
    fireEvent.click(
      within(due.closest("div") as HTMLElement).getByRole("button"),
    ); // B: clear, queued
    // NOTE: this flush is what lets the SET's own PATCH actually reach the mock (populating
    // `patches[0]`) before its gate is resolved below; without it, the resolve below would run
    // before the SET's deferred `.then(action)` has had a turn on the microtask queue, silently
    // resolving nothing and wedging the queue forever.
    await act(async () => {});
    expect(due).toHaveValue("");

    await act(async () => {
      patches[0]?.gate.resolve({ ...task, dueAt: "2026-10-15T12:00:00-03:00" });
    });
    await waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]?.body).toEqual({ dueAt: null });

    // Only once the CLEAR's own response lands too does `saved` (and the field's own resync effect
    // for an untouched field) settle on the truth; until then the SET's response merging `dueAt`
    // back onto the task is the state the field would otherwise resync to, which is why `commit()`
    // resetting `touchedRef` up front (round 1) matters: only the actually queued clear response,
    // not a live reread, is trusted to have the last word here.
    await act(async () => {
      patches[1]?.gate.resolve({ ...task, dueAt: null });
    });
    expect(due).toHaveValue("");
  });

  test("the other tab: a live update arriving mid-write is not clobbered by that write's own response", async () => {
    // NOTE: a live reread can land WHILE a write of this task's own is still in flight (it is not
    // gated by the queue, only the task's OWN writes are). The in-flight write's response must only
    // ever overwrite the keys it actually owns, never the whole object, or it would revert whatever
    // the live update just set on an unrelated field. Two real GETs are let through (the panel's own
    // initial load, then the live reload under test, each reading `server` at the time it fires); a
    // THIRD one is `save()`'s own `invalidate()` reread after the status write resolves, which is
    // hung: letting it through would independently supply the correct final title itself, masking a
    // broken `mergeKeys` that clobbers it (the same "hang GET after first load" technique the sibling
    // tests in this file use). `open()`'s own `setServerTask` is not used here since it only feeds
    // the DEFAULT GET handler, which this test overrides to control exactly which reads land.
    const statusPatch = deferred<Task>();
    const task = makeTask({ statusId: "2", title: "Original" });
    let server = task;
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets <= 2 ? server : new Promise<never>(() => {});
      },
      "PATCH /api/v1/tasks/:id": () => statusPatch.promise,
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } }); // this task's own write, in flight

    // Another tab renames the task while the status write is still in flight.
    server = { ...task, title: "Outra aba" };
    await triggerLiveReload();
    expect(
      await screen.findByRole("textbox", { name: /Title|Título/ }),
    ).toHaveValue("Outra aba");

    // The status write's own (stale, pre-rename) response lands after: it owns `statusId` and the
    // rest of `COMPLETION_KEYS`, never `title`, so it must not revert the other tab's rename.
    await act(async () => {
      statusPatch.resolve({ ...task, statusId: "4", title: "Original" });
    });
    expect(
      await screen.findByRole("textbox", { name: /Title|Título/ }),
    ).toHaveValue("Outra aba");
    expect(status).toHaveValue("4");
  });
});

// NOTE: fazer-ai/projects#297. Opening a panel costs what it shows, read once: the task, and the
// comments, files and completions only when the task counts some. What the task counts later (a
// live reread) reads them; nothing the panel shows goes stale.
describe("what opening a panel reads (fazer-ai/projects#297)", () => {
  // NOTE: fazer-ai/projects#390. Opening a panel here chains a few reads (the task, then its
  // comments, files or history), each one answer later on a loaded runner, and a live round adds the
  // debounce before its own. The library's default 1 s ceiling on `findBy`/`waitFor` was a budget
  // for that chain, which a slow runner spent; these waits keep a ceiling only on a hang, under the
  // test's own timeout. `FAKE_API_DELAY_MS=300` reproduces the slow runner.
  raiseWaitCeiling();
  const comment = (id: string, body: string) => ({
    id,
    entityType: "TASK",
    entityId: "1",
    authorId: "2",
    author: {
      id: "2",
      handle: "lucas",
      name: "Lucas Moreira",
      kind: "HUMAN",
      avatarUrl: null,
    },
    authorVia: "WEB",
    body,
    mentionUserIds: [],
    mentionedHandles: [],
    reactions: [],
    editedAt: null,
    createdAt: "2026-09-02T12:00:00.000Z",
    updatedAt: "2026-09-02T12:00:00.000Z",
  });
  const reads = (api: { calls: FakeCall[] }, pattern: RegExp) =>
    api.calls.filter((c) => c.method === "GET" && pattern.test(c.path)).length;

  test("a task with no comments, files or completions opens with one read of the task", async () => {
    const { api } = await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/attachments/limits": () => ({
        configured: true,
        maxBytes: 1000,
        inlineMaxBytes: 100,
        urlTtlSeconds: 300,
      }),
    });
    await screen.findByDisplayValue("Pagar o DAS");
    await act(async () => {});
    expect(reads(api, /^\/api\/v1\/tasks\/1$/)).toBe(1);
    expect(reads(api, /\/comments$/)).toBe(0);
    expect(reads(api, /\/attachments$/)).toBe(0);
    expect(reads(api, /\/completions$/)).toBe(0);
  });

  test("a comment made elsewhere shows once the task's reread counts it", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    const { api, setServerTask } = await open(
      makeTask({ id: "1", title: "Pagar o DAS" }),
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        }),
      },
    );
    await screen.findByDisplayValue("Pagar o DAS");
    expect(reads(api, /\/comments$/)).toBe(0);
    comments = [comment("9", "Feito pelo Lucas")];
    setServerTask(
      makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
    );
    await triggerLiveReload();
    expect(await screen.findByText("Feito pelo Lucas")).toBeInTheDocument();
  });

  test("a task that counts comments reads them on opening", async () => {
    const { api } = await open(
      makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: [comment("9", "Já tinha comentário")],
          total: 1,
          limit: 200,
          offset: 0,
        }),
      },
    );
    expect(await screen.findByText("Já tinha comentário")).toBeInTheDocument();
    expect(reads(api, /\/comments$/)).toBe(1);
  });

  test("the last comment deleted elsewhere leaves the open panel on the next live round", async () => {
    let comments = [comment("9", "Vai ser apagado")];
    const { setServerTask } = await open(
      makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        }),
      },
    );
    expect(await screen.findByText("Vai ser apagado")).toBeInTheDocument();
    comments = [];
    setServerTask(
      makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 0 }),
    );
    await triggerLiveReload();
    await waitFor(() =>
      expect(screen.queryByText("Vai ser apagado")).toBeNull(),
    );
  });

  test("a comment posted here on a task that counted none shows at once, before the task is reread", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    let holdTask = false;
    const { api } = await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      // NOTE: once the comment is sent the task's reread never answers, so what shows the comment
      // is the panel's own read of the list, not a count read back.
      "GET /api/v1/tasks/:id": async () => {
        if (holdTask) await new Promise(() => {});
        return makeTask({ id: "1", title: "Pagar o DAS" });
      },
      "GET /api/v1/tasks/:id/comments": () => ({
        data: comments,
        total: comments.length,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": (call) => {
        const made = comment("10", (call.body as { body: string }).body);
        comments = [made];
        return made;
      },
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    holdTask = true;
    fireEvent.change(composer, { target: { value: "Meu comentário" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    await waitFor(() =>
      expect(reads(api, /\/comments$/)).toBeGreaterThanOrEqual(1),
    );
    expect(await screen.findByText("Meu comentário")).toBeInTheDocument();
    // NOTE: a live round before the task's count is read back keeps the comment on screen.
    await triggerLiveReload();
    expect(screen.getByText("Meu comentário")).toBeInTheDocument();
  });

  // NOTE: #400. The comment the post answers with is on the list as the draft clears: with the
  // list's reread still out, the screen had neither (the draft gone, the comment not read yet), a
  // whole round trip on a slow connection. The reread brings it again, and it shows once.
  test("a comment posted here is on the list as soon as the post answers, before the list's reread", async () => {
    // NOTE: answers come late here on every machine: this is the case being tested.
    slowAnswers = answerLater(150);
    let comments: ReturnType<typeof comment>[] = [];
    const reread = deferred();
    let posted = false;
    await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id/comments": async () => {
        if (posted) await reread.promise;
        return {
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        };
      },
      "POST /api/v1/tasks/:id/comments": (call) => {
        const made = comment("10", (call.body as { body: string }).body);
        comments = [made];
        posted = true;
        return made;
      },
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(composer, { target: { value: "Na hora" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    await waitFor(() => expect(composer).toHaveValue(""));
    const list = () => document.querySelector('[role="tabpanel"] ul');
    expect(list()).not.toBeNull();
    expect(
      within(list() as HTMLElement).getByText("Na hora"),
    ).toBeInTheDocument();
    await act(async () => reread.resolve());
    await waitFor(() =>
      expect(
        within(list() as HTMLElement).getAllByText("Na hora"),
      ).toHaveLength(1),
    );
  });

  // NOTE: #400. The list read the comment before the post answered (a live round got there first):
  // the answer does not add it a second time.
  test("a posted comment the list already read is not added again when the post answers", async () => {
    // NOTE: answers come late here on every machine: this is the case being tested.
    slowAnswers = answerLater(150);
    let comments: ReturnType<typeof comment>[] = [];
    const answer = deferred();
    const sockets = fakeSockets();
    await open(
      makeTask({ id: "1", title: "Pagar o DAS" }),
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        }),
        "POST /api/v1/tasks/:id/comments": async (call) => {
          const made = comment("10", (call.body as { body: string }).body);
          comments = [made];
          await answer.promise;
          return made;
        },
      },
      "1",
      null,
      sockets.factory,
    );
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    act(() => sockets.opened[0]?.open());
    fireEvent.change(composer, { target: { value: "Uma vez só" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    const list = () => document.querySelector('[role="tabpanel"] ul');
    await waitFor(() =>
      expect(
        within(list() as HTMLElement).getByText("Uma vez só"),
      ).toBeInTheDocument(),
    );
    await act(async () => answer.resolve());
    await waitFor(() => expect(composer).toHaveValue(""));
    expect(
      within(list() as HTMLElement).getAllByText("Uma vez só"),
    ).toHaveLength(1);
  });

  // NOTE: #400. Posting and switching tabs before the answer: the thread mounted again shows the
  // comment, and frees the composer, as soon as the post answers, with every reread still out.
  test("a thread mounted again after a tab switch shows the comment as soon as the post answers", async () => {
    // NOTE: answers come late here on every machine: this is the case being tested.
    slowAnswers = answerLater(150);
    let comments: ReturnType<typeof comment>[] = [];
    const answer = deferred();
    const rereads = deferred();
    let held = false;
    await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id/comments": async () => {
        if (held) await rereads.promise;
        return {
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        };
      },
      "POST /api/v1/tasks/:id/comments": async (call) => {
        const made = comment("10", (call.body as { body: string }).body);
        await answer.promise;
        comments = [made];
        held = true;
        return made;
      },
      "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(composer, { target: { value: "Depois da aba" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Comments|Comentários/ }));
    // NOTE: the thread mounted again has read its list (empty: the post has not answered yet).
    await waitFor(() =>
      expect(screen.queryByText(/^(Loading...|Carregando...)$/)).toBeNull(),
    );
    await waitFor(() => expect(fakeCallsInFlight()).toBe(1));
    await act(async () => answer.resolve());
    await waitFor(() =>
      expect(
        within(
          document.querySelector('[role="tabpanel"] ul') ??
            document.createElement("ul"),
        ).getByText("Depois da aba"),
      ).toBeInTheDocument(),
    );
    const again = screen.getByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    expect(again).toHaveValue("");
    // NOTE: the next comment can be sent while the reread is still out.
    fireEvent.change(again, { target: { value: "Mais um" } });
    expect(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    ).not.toBeDisabled();
    expect(fakeCallsInFlight()).toBeGreaterThan(0);
    await act(async () => rereads.resolve());
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    expect(
      within(
        document.querySelector('[role="tabpanel"] ul') as HTMLElement,
      ).getAllByText("Depois da aba"),
    ).toHaveLength(1);
  });

  // NOTE: fazer-ai/projects#313. With the task's panel open, the panel's own reread of the task is
  // the one read of it a comment written elsewhere causes: it brings the count to the panel's tab and
  // to every row of the task.
  test("a comment made elsewhere reaches the panel's tab and the task's row through the panel's one reread of the task", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    const sockets = fakeSockets();
    const { api } = await open(
      makeTask({ id: "1", title: "Pagar o DAS" }),
      {
        "GET /api/v1/tasks/:id": () =>
          makeTask({
            id: "1",
            title: "Pagar o DAS",
            commentsCount: comments.length,
          }),
        "GET /api/v1/tasks/:id/comments": () => ({
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        }),
      },
      "1",
      <ul>
        <TaskRow task={makeTask({ id: "1", title: "Linha do DAS" })} />
      </ul>,
      sockets.factory,
    );
    await screen.findByDisplayValue("Pagar o DAS");
    act(() => sockets.opened[0]?.open());
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    const tasks = reads(api, /^\/api\/v1\/tasks\/1$/);
    comments = [comment("9", "Feito pelo Lucas")];
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    expect(await screen.findByText("Feito pelo Lucas")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        document.querySelector('[data-task-id="1"] [data-comments]'),
      ).toHaveTextContent("1"),
    );
    expect(
      screen.getByRole("tab", { name: /(Comments|Comentários)\s*1/ }),
    ).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, LIVE_DEBOUNCE_MS * 3));
    });
    expect(reads(api, /^\/api\/v1\/tasks\/1$/)).toBe(tasks + 1);
  });

  // NOTE: fazer-ai/projects#313. This tab's own comment rereads what shows the task's comments and
  // the task itself (whose count the rows take), never every view and the counters.
  test("a comment posted here rereads the task's comments and the task, not the counters", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    const { api } = await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id": () =>
        makeTask({
          id: "1",
          title: "Pagar o DAS",
          commentsCount: comments.length,
        }),
      "GET /api/v1/tasks/:id/comments": () => ({
        data: comments,
        total: comments.length,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": (call) => {
        const made = comment("10", (call.body as { body: string }).body);
        comments = [made];
        return made;
      },
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    const counts = reads(api, /\/views\/counts$/);
    const tasks = reads(api, /^\/api\/v1\/tasks\/1$/);
    fireEvent.change(composer, { target: { value: "Meu comentário" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    expect(await screen.findByText("Meu comentário")).toBeInTheDocument();
    await waitFor(() =>
      expect(reads(api, /^\/api\/v1\/tasks\/1$/)).toBe(tasks + 1),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, LIVE_DEBOUNCE_MS * 3));
    });
    expect(reads(api, /\/views\/counts$/)).toBe(counts);
  });

  test("a recurring task's history is read once a completion is counted on the task, and shown", async () => {
    const recurring = (completionsCount: number) =>
      makeTask({
        id: "1",
        title: "Fechar o caixa",
        dueAt: zonedIso("2026-09-02", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
        } as Task["recurrence"],
        completionsCount,
      });
    const { api, setServerTask } = await open(recurring(0), {
      "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      "GET /api/v1/tasks/:id/completions": () => ({
        data: [
          {
            id: "3",
            occurrenceDueAt: zonedIso("2026-09-02", "12:00", TZ),
            nextDueAt: zonedIso("2026-09-03", "12:00", TZ),
            completedAt: "2026-09-02T15:00:00.000Z",
            completedBy: { id: "2", handle: "lucas", kind: "HUMAN" },
            via: "WEB",
            note: null,
          },
        ],
        total: 1,
        limit: 20,
        offset: 0,
      }),
    });
    await screen.findByDisplayValue("Fechar o caixa");
    expect(reads(api, /\/completions$/)).toBe(0);
    setServerTask(recurring(1));
    await triggerLiveReload();
    expect(
      await screen.findByText(/History \(1\)|Histórico \(1\)/),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#384. When it was done reads like every event's time, and the sentence around
  // it reads with a relative time as well as with a date ("done on 3 hours ago" did not).
  test("a recurring task's history says when each completion was done like every other event", async () => {
    const completedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    await open(
      makeTask({
        id: "1",
        title: "Fechar o caixa",
        dueAt: zonedIso("2026-09-02", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
        } as Task["recurrence"],
        completionsCount: 1,
      }),
      {
        "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [
            {
              id: "3",
              occurrenceDueAt: zonedIso("2026-09-02", "12:00", TZ),
              nextDueAt: zonedIso("2026-09-03", "12:00", TZ),
              completedAt,
              completedBy: { id: "2", handle: "lucas", kind: "HUMAN" },
              via: "WEB",
              note: null,
            },
          ],
          total: 1,
          limit: 20,
          offset: 0,
        }),
      },
    );
    const time = await waitFor(() => {
      const node = document.querySelector(
        `[data-event-time] time[datetime="${completedAt}"]`,
      );
      if (!node) throw new Error("no completion time yet");
      return node;
    });
    expect(time.textContent).toMatch(/^(3 hours ago|há 3 horas)$/);
    const line = time.closest("li")?.textContent ?? "";
    expect(line).toMatch(/ (done|concluída) (3 hours ago|há 3 horas)/);
    expect(line).not.toMatch(/ (on|em) (3 hours ago|há 3 horas)/);
  });

  // NOTE: fazer-ai/projects#362: the section said the rule as stored ("Repeats: weekly:seg").
  test("the recurrence section says the rule in words", async () => {
    await open(
      makeTask({
        id: "1",
        title: "Reunião semanal",
        dueAt: zonedIso("2026-09-07", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=WEEKLY;BYDAY=MO",
          shorthand: "weekly:seg",
          mode: "CALENDAR",
          offsetDays: 0,
        } as Task["recurrence"],
      }),
      { "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }) },
    );
    expect(
      await screen.findByText(
        /^(Repeats: every Monday|Repete: toda segunda-feira)$/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/weekly:seg/)).toBeNull();
  });

  test("a task whose rule was removed still shows the history it counts", async () => {
    const { api } = await open(
      makeTask({ id: "1", title: "Antiga recorrente", completionsCount: 2 }),
      {
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [],
          total: 2,
          limit: 20,
          offset: 0,
        }),
      },
    );
    expect(
      await screen.findByText(/History \(2\)|Histórico \(2\)/),
    ).toBeInTheDocument();
    expect(reads(api, /\/completions$/)).toBe(1);
  });

  // NOTE: Codex r1 on #312. A zero is trusted only when the read of the task that counted it started
  // after the last change to that part this tab made or heard of.
  test("a comment posted here stays after switching tabs and back, while the task still counts none", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    let holdTask = false;
    await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id": async () => {
        if (holdTask) await new Promise(() => {});
        return makeTask({ id: "1", title: "Pagar o DAS" });
      },
      "GET /api/v1/tasks/:id/comments": () => ({
        data: comments,
        total: comments.length,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": (call) => {
        const made = comment("10", (call.body as { body: string }).body);
        comments = [made];
        return made;
      },
      "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    holdTask = true;
    fireEvent.change(composer, { target: { value: "Fica na volta" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    // NOTE: #400. On the list, not anywhere: the draft in the composer carries the same words
    // until the post answers, and matched them with the list still empty.
    const onList = () =>
      within(
        document.querySelector('[role="tabpanel"] ul') ??
          document.createElement("ul"),
      ).queryByText("Fica na volta");
    await waitFor(() => expect(onList()).not.toBeNull());
    fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Comments|Comentários/ }));
    await waitFor(() => expect(onList()).not.toBeNull());
    await triggerLiveReload();
    expect(onList()).not.toBeNull();
  });

  test("a file added while the task was still being read shows, though that read counted none", async () => {
    let files: unknown[] = [];
    const taskRead = deferred<Task>();
    let changeFiles: (taskId: string) => void = () => {};
    function Uploader() {
      changeFiles = useTasksLive().invalidateAttachments;
      return null;
    }
    await open(
      null,
      {
        "GET /api/v1/tasks/:id": () => taskRead.promise,
        "GET /api/v1/attachments/limits": () => ({
          configured: true,
          maxBytes: 1000,
          inlineMaxBytes: 100,
          urlTtlSeconds: 300,
        }),
        "GET /api/v1/tasks/:id/attachments": () => ({ data: files }),
      },
      "1",
      <Uploader />,
    );
    // NOTE: the upload's change lands and is debounced before the panel has a files section.
    files = [
      {
        id: "7",
        taskId: "1",
        fileName: "proposta.pdf",
        contentType: "application/pdf",
        size: 10,
        status: "READY",
        url: "/api/v1/attachments/7/content",
        previewKind: "pdf",
        uploadedBy: null,
        createdAt: "2026-09-02T12:00:00.000Z",
        deletedAt: null,
      },
    ];
    act(() => changeFiles("1"));
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    await act(async () =>
      taskRead.resolve(makeTask({ id: "1", title: "Pagar o DAS" })),
    );
    expect(await screen.findByText(/proposta/)).toBeInTheDocument();
  });

  test("a status change that records the first completion shows the history, though the reread after it fails", async () => {
    const recurring = (extra: Partial<Task> = {}) =>
      makeTask({
        id: "1",
        title: "Fechar o caixa",
        statusId: "2",
        dueAt: zonedIso("2026-09-02", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
        } as Task["recurrence"],
        ...extra,
      });
    let gets = 0;
    await open(recurring(), {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1
          ? recurring()
          : reply(500, { error: "Internal Server Error" });
      },
      "GET /api/v1/statuses": () => ({
        data: [
          ...STATUSES,
          { ...STATUSES[0], id: "9", name: "Feito", category: "DONE" },
        ],
      }),
      "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      "PATCH /api/v1/tasks/:id": () =>
        recurring({
          dueAt: zonedIso("2026-09-03", "12:00", TZ),
          completionsCount: 1,
        }),
      "GET /api/v1/tasks/:id/completions": () => ({
        data: [
          {
            id: "3",
            occurrenceDueAt: zonedIso("2026-09-02", "12:00", TZ),
            nextDueAt: zonedIso("2026-09-03", "12:00", TZ),
            completedAt: "2026-09-02T15:00:00.000Z",
            completedBy: { id: "1", handle: "gabriel", kind: "HUMAN" },
            via: "WEB",
            note: null,
          },
        ],
        total: 1,
        limit: 20,
        offset: 0,
      }),
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "9" } });
    expect(
      await screen.findByText(/History \(1\)|Histórico \(1\)/),
    ).toBeInTheDocument();
  });

  test.each(["rolled", "completed"] as const)(
    "a completion recorded elsewhere (%s) shows its history, though the task's reread after it fails",
    async (action) => {
      const recurring = makeTask({
        id: "1",
        title: "Fechar o caixa",
        dueAt: zonedIso("2026-09-02", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
        } as Task["recurrence"],
      });
      let gets = 0;
      // NOTE: the completion is recorded elsewhere only once the event below is sent.
      let recorded = 0;
      const sockets = fakeSockets();
      await open(
        recurring,
        {
          "GET /api/v1/tasks/:id": () => {
            gets += 1;
            return gets === 1
              ? recurring
              : reply(500, { error: "Internal Server Error" });
          },
          "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
          "GET /api/v1/tasks/:id/completions": () => ({
            data: [],
            total: recorded,
            limit: 20,
            offset: 0,
          }),
        },
        "1",
        null,
        sockets.factory,
      );
      await screen.findByDisplayValue("Fechar o caixa");
      act(() => sockets.opened[0]?.open());
      await act(async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
        );
      });
      expect(screen.queryByText(/History|Histórico/)).toBeNull();
      recorded = 1;
      act(() =>
        sockets.opened[0]?.message({
          type: "tasks.changed",
          taskId: "1",
          projectId: "1",
          action,
          origin: "another-tab-1",
        }),
      );
      expect(
        await screen.findByText(/History \(1\)|Histórico \(1\)/),
      ).toBeInTheDocument();
    },
  );

  // NOTE: fazer-ai/projects#313. A comment written elsewhere (another tab, a teammate, an agent over
  // MCP) is announced as `comments`: the round it causes reads the list, whatever the task's reread
  // brings and whenever it lands. Here that reread never answers, so only the event's own mark on
  // the comments shows the comment; before it, nothing did until some unrelated round.
  test("a comment made elsewhere shows in the round its `comments` event causes, though the task's reread is still out", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    let gets = 0;
    const never = deferred<Task>();
    const sockets = fakeSockets();
    const { api } = await open(
      makeTask({ id: "1", title: "Pagar o DAS" }),
      {
        "GET /api/v1/tasks/:id": () => {
          gets += 1;
          return gets === 1
            ? makeTask({ id: "1", title: "Pagar o DAS" })
            : never.promise;
        },
        "GET /api/v1/tasks/:id/comments": () => ({
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        }),
      },
      "1",
      null,
      sockets.factory,
    );
    await screen.findByDisplayValue("Pagar o DAS");
    act(() => sockets.opened[0]?.open());
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    expect(reads(api, /\/comments$/)).toBe(0);
    comments = [comment("9", "Feito pelo Lucas")];
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    expect(await screen.findByText("Feito pelo Lucas")).toBeInTheDocument();
    // NOTE: #400. One read when answers come at once. With slow ones (FAKE_API_DELAY_MS=300) the
    // read of the doubted zero and the event's own round overlap and the list is read twice: one
    // extra GET, kept because that read is also what finds a post of this tab whose answer was lost.
    expect(reads(api, /\/comments$/)).toBeGreaterThanOrEqual(1);
    expect(reads(api, /\/comments$/)).toBeLessThanOrEqual(
      fakeApiDelayMs() > 0 ? 2 : 1,
    );
  });

  // NOTE: Codex r2 on #312. The read a save's answer discards still counted as the one on screen, so
  // the count it never put there (0, from before the comment) looked newer than the comment.
  test("a comment posted here stays after a rename discards the task's reread and the next one fails", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    let gets = 0;
    const held = deferred<Task>();
    const { api } = await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        if (gets === 1) return makeTask({ id: "1", title: "Pagar o DAS" });
        if (gets === 2) return held.promise;
        return reply(500, { error: "Internal Server Error" });
      },
      "GET /api/v1/tasks/:id/comments": () => ({
        data: comments,
        total: comments.length,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": (call) => {
        const made = comment("10", (call.body as { body: string }).body);
        comments = [made];
        return made;
      },
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...makeTask({ id: "1", title: "Pagar o DAS" }),
        ...(call.body as Partial<Task>),
      }),
      "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
    });
    const composer = await screen.findByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    fireEvent.change(composer, { target: { value: "Fica depois do nome" } });
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    expect(await screen.findByText("Fica depois do nome")).toBeInTheDocument();
    await waitFor(() => expect(gets).toBe(2));
    const title = screen.getByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "Pagar o DAS hoje" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    await act(async () =>
      held.resolve(
        makeTask({ id: "1", title: "Pagar o DAS hoje", commentsCount: 1 }),
      ),
    );
    await waitFor(() => expect(gets).toBeGreaterThanOrEqual(3));
    await act(async () => {});
    fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Comments|Comentários/ }));
    expect(await screen.findByText("Fica depois do nome")).toBeInTheDocument();
  });

  // NOTE: Codex r2 on #312. The panel's own Complete recorded a completion and nothing in this tab
  // knew: only the live events marked the history changed, and here the socket is down.
  test("completing here records the first completion in the history, though the reread after it fails", async () => {
    const recurring = (extra: Partial<Task> = {}) =>
      makeTask({
        id: "1",
        title: "Fechar o caixa",
        dueAt: zonedIso("2026-09-02", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
        } as Task["recurrence"],
        ...extra,
      });
    let gets = 0;
    let recorded = 0;
    const { api } = await open(recurring(), {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1
          ? recurring()
          : reply(500, { error: "Internal Server Error" });
      },
      "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      "POST /api/v1/tasks/:id/complete": () => {
        recorded = 1;
        return {
          task: recurring({
            dueAt: zonedIso("2026-09-03", "12:00", TZ),
            completionsCount: 1,
          }),
          rolled: { nextDueAt: zonedIso("2026-09-03", "12:00", TZ) },
        };
      },
      "GET /api/v1/tasks/:id/completions": () => ({
        data: [],
        total: recorded,
        limit: 20,
        offset: 0,
      }),
    });
    await screen.findByDisplayValue("Fechar o caixa");
    fireEvent.click(
      screen.getByRole("button", { name: /^(Complete|Concluir)$/ }),
    );
    await waitFor(() =>
      expect(api.calls.some((c) => c.path === "/api/v1/tasks/1/complete")).toBe(
        true,
      ),
    );
    expect(
      await screen.findByText(/History \(1\)|Histórico \(1\)/),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r4 on #312. A comment or a completion made elsewhere stamps nothing in this tab, and
  // a comment publishes no event: the task's reread is what brings its count. When that reread
  // fails, the zero it was to confirm is not trusted, and the part is read as before #312.
  test("a comment made elsewhere shows on the next live round, though the task's reread fails", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    let gets = 0;
    await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1
          ? makeTask({ id: "1", title: "Pagar o DAS" })
          : reply(500, { error: "Internal Server Error" });
      },
      "GET /api/v1/tasks/:id/comments": () => ({
        data: comments,
        total: comments.length,
        limit: 200,
        offset: 0,
      }),
    });
    await screen.findByDisplayValue("Pagar o DAS");
    await act(async () => {});
    comments = [comment("9", "Feito pelo Lucas")];
    await triggerLiveReload();
    expect(await screen.findByText("Feito pelo Lucas")).toBeInTheDocument();
  });

  test("a completion recorded elsewhere with no event shows its history, though the task's reread fails", async () => {
    const recurring = makeTask({
      id: "1",
      title: "Fechar o caixa",
      dueAt: zonedIso("2026-09-02", "12:00", TZ),
      allDay: true,
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    let gets = 0;
    let recorded = 0;
    await open(recurring, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1
          ? recurring
          : reply(500, { error: "Internal Server Error" });
      },
      "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      "GET /api/v1/tasks/:id/completions": () => ({
        data: [],
        total: recorded,
        limit: 20,
        offset: 0,
      }),
    });
    await screen.findByDisplayValue("Fechar o caixa");
    await act(async () => {});
    recorded = 1;
    await triggerLiveReload();
    expect(
      await screen.findByText(/History \(1\)|Histórico \(1\)/),
    ).toBeInTheDocument();
  });

  test("a list read empty and then passed over on a live round is read once a failed reread leaves its zero unconfirmed", async () => {
    let comments = [comment("9", "Feito pelo Lucas")];
    let task = makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 });
    let failing = false;
    await open(task, {
      "GET /api/v1/tasks/:id": () =>
        failing ? reply(500, { error: "Internal Server Error" }) : task,
      "GET /api/v1/tasks/:id/comments": () => ({
        data: comments,
        total: comments.length,
        limit: 200,
        offset: 0,
      }),
    });
    expect(await screen.findByText("Feito pelo Lucas")).toBeInTheDocument();
    // NOTE: deleted elsewhere: the round reads the list empty and the task's reread counts none.
    comments = [];
    task = makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 0 });
    await triggerLiveReload();
    await waitFor(() =>
      expect(screen.queryByText("Feito pelo Lucas")).toBeNull(),
    );
    // NOTE: a round on the confirmed zero passes over the list.
    await triggerLiveReload();
    comments = [comment("10", "De volta pelo Lucas")];
    failing = true;
    await triggerLiveReload();
    expect(await screen.findByText("De volta pelo Lucas")).toBeInTheDocument();
  });

  test("a zero from before a reread a save discarded is not trusted while the next reread is still out", async () => {
    let comments: ReturnType<typeof comment>[] = [];
    let gets = 0;
    const discarded = deferred<Task>();
    const { api } = await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        if (gets === 1) return makeTask({ id: "1", title: "Pagar o DAS" });
        if (gets === 2) return discarded.promise;
        return new Promise(() => {});
      },
      "GET /api/v1/tasks/:id/comments": () => ({
        data: comments,
        total: comments.length,
        limit: 200,
        offset: 0,
      }),
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...makeTask({ id: "1", title: "Pagar o DAS" }),
        ...(call.body as Partial<Task>),
      }),
      "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
    });
    await screen.findByDisplayValue("Pagar o DAS");
    // NOTE: a comment made elsewhere; the round's reread that counts it is discarded by a rename.
    comments = [comment("9", "Feito pelo Lucas")];
    await triggerLiveReload();
    await waitFor(() => expect(gets).toBe(2));
    const title = screen.getByRole("textbox", { name: /Title|Título/ });
    fireEvent.change(title, { target: { value: "Pagar o DAS hoje" } });
    fireEvent.keyDown(title, { key: "Enter" });
    fireEvent.blur(title);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await act(async () =>
      discarded.resolve(
        makeTask({ id: "1", title: "Pagar o DAS hoje", commentsCount: 1 }),
      ),
    );
    fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Comments|Comentários/ }));
    expect(await screen.findByText("Feito pelo Lucas")).toBeInTheDocument();
  });

  // NOTE: Codex r5 on #312. A reread answered 429 holds every reread until the limiter's window
  // resets. The parts its failure leaves unconfirmed are read then, once, not during the hold.
  test("a reread answered 429 reads the parts it left unconfirmed once the hold is over, not during it", async () => {
    const recurring = makeTask({
      id: "1",
      title: "Fechar o caixa",
      dueAt: zonedIso("2026-09-02", "12:00", TZ),
      allDay: true,
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    let gets = 0;
    const { api } = await open(recurring, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1
          ? recurring
          : reply(429, { error: "Too Many Requests" });
      },
      "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/tasks/:id/completions": () => ({
        data: [],
        total: 0,
        limit: 20,
        offset: 0,
      }),
    });
    await screen.findByDisplayValue("Fechar o caixa");
    await act(async () => {});
    const partReads = () => ({
      comments: reads(api, /\/comments$/),
      completions: reads(api, /\/completions$/),
    });
    expect(partReads()).toEqual({ comments: 0, completions: 0 });
    await triggerLiveReload();
    await waitFor(() => expect(gets).toBe(2));
    // NOTE: UNPACED holds a 429 that names no reset for `rateLimitedMs` (1 s).
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(partReads()).toEqual({ comments: 0, completions: 0 });
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, 400 + LIVE_DEBOUNCE_MS + 300),
      );
    });
    expect(partReads()).toEqual({ comments: 1, completions: 1 });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(partReads()).toEqual({ comments: 1, completions: 1 });
  });

  test("a count that goes up during a 429's hold reads its part once the hold is over, not during it", async () => {
    const recurring = (extra: Partial<Task> = {}) =>
      makeTask({
        id: "1",
        title: "Fechar o caixa",
        dueAt: zonedIso("2026-09-02", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
        } as Task["recurrence"],
        ...extra,
      });
    let gets = 0;
    const reread = deferred<Task>();
    const { api } = await open(recurring(), {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1 ? recurring() : reread.promise;
      },
      "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [comment("9", "Feito pelo Lucas")],
        total: 1,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/tasks/:id/completions": () => ({
        data: [],
        total: 1,
        limit: 20,
        offset: 0,
      }),
    });
    await screen.findByDisplayValue("Fechar o caixa");
    await act(async () => {});
    const partReads = () => ({
      comments: reads(api, /\/comments$/),
      completions: reads(api, /\/completions$/),
    });
    await triggerLiveReload();
    await waitFor(() => expect(gets).toBe(2));
    // NOTE: another request of the tab is answered 429 while the task's reread is out.
    act(() => {
      window.dispatchEvent(
        new CustomEvent("api:rate-limited", { detail: null }),
      );
    });
    await act(async () =>
      reread.resolve(recurring({ commentsCount: 1, completionsCount: 1 })),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(partReads()).toEqual({ comments: 0, completions: 0 });
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, 500 + LIVE_DEBOUNCE_MS + 300),
      );
    });
    expect(partReads()).toEqual({ comments: 1, completions: 1 });
    expect(await screen.findByText("Feito pelo Lucas")).toBeInTheDocument();
  });

  describe("a part read once after a 429's hold", () => {
    const recurring = (extra: Partial<Task> = {}) =>
      makeTask({
        id: "1",
        title: "Fechar o caixa",
        dueAt: zonedIso("2026-09-02", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
        } as Task["recurrence"],
        ...extra,
      });
    const wait = (ms: number) =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      });
    const routes = (task: () => unknown) => ({
      "GET /api/v1/tasks/:id": task,
      "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "GET /api/v1/tasks/:id/completions": () => ({
        data: [],
        total: 0,
        limit: 20,
        offset: 0,
      }),
    });

    test("a round the hold kept goes first, and the part is read by it alone", async () => {
      let gets = 0;
      const { api } = await open(
        recurring(),
        routes(() => {
          gets += 1;
          if (gets === 1) return recurring();
          return gets === 2
            ? reply(429, { error: "Too Many Requests" })
            : reply(500, { error: "Internal Server Error" });
        }),
      );
      await screen.findByDisplayValue("Fechar o caixa");
      await triggerLiveReload();
      await waitFor(() => expect(gets).toBe(2));
      // NOTE: a reread asked for during the hold runs once it is over.
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await wait(1000 + LIVE_DEBOUNCE_MS * 3);
      expect(gets).toBe(3);
      expect(reads(api, /\/comments$/)).toBe(1);
      expect(reads(api, /\/completions$/)).toBe(1);
    });

    test("a hold that grows before it ends keeps the read until the later end", async () => {
      let gets = 0;
      const { api } = await open(
        recurring(),
        routes(() => {
          gets += 1;
          return gets === 1
            ? recurring()
            : reply(429, { error: "Too Many Requests" });
        }),
      );
      await screen.findByDisplayValue("Fechar o caixa");
      await triggerLiveReload();
      await waitFor(() => expect(gets).toBe(2));
      await wait(800);
      act(() => {
        window.dispatchEvent(
          new CustomEvent("api:rate-limited", { detail: null }),
        );
      });
      await wait(200 + LIVE_DEBOUNCE_MS + 200);
      expect(reads(api, /\/comments$/)).toBe(0);
      expect(reads(api, /\/completions$/)).toBe(0);
      await wait(1000);
      expect(reads(api, /\/comments$/)).toBe(1);
      expect(reads(api, /\/completions$/)).toBe(1);
    });
  });

  // NOTE: Codex r6 on #312. A read waiting out a 429's hold belongs to the section that asked for it:
  // a panel closed (or a section left for another tab) during the hold sends nothing when it ends.
  test.each(["the panel closes", "the Comments tab is left"] as const)(
    "a part read waiting out a 429's hold is dropped when %s",
    async (how) => {
      const recurring = makeTask({
        id: "1",
        title: "Fechar o caixa",
        dueAt: zonedIso("2026-09-02", "12:00", TZ),
        allDay: true,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
        } as Task["recurrence"],
      });
      let gets = 0;
      const { api } = await open(recurring, {
        "GET /api/v1/tasks/:id": () => {
          gets += 1;
          return gets === 1
            ? recurring
            : reply(429, { error: "Too Many Requests" });
        },
        "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
        "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
        "GET /api/v1/attachments/limits": () => ({
          configured: true,
          maxBytes: 1000,
          inlineMaxBytes: 100,
          urlTtlSeconds: 300,
        }),
        "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
        "GET /api/v1/tasks/:id/comments": () => ({
          data: [],
          total: 0,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [],
          total: 0,
          limit: 20,
          offset: 0,
        }),
      });
      await screen.findByDisplayValue("Fechar o caixa");
      await triggerLiveReload();
      await waitFor(() => expect(gets).toBe(2));
      await act(async () => {});
      expect(reads(api, /\/comments$/)).toBe(0);
      if (how === "the panel closes") {
        act(() => closePanel());
      } else {
        fireEvent.click(screen.getByRole("tab", { name: /Links|Vínculos/ }));
      }
      await act(async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, 1000 + LIVE_DEBOUNCE_MS * 3),
        );
      });
      expect(reads(api, /\/comments$/)).toBe(0);
      expect(reads(api, /\/completions$/)).toBe(
        how === "the panel closes" ? 0 : 1,
      );
      expect(reads(api, /\/attachments$/)).toBe(
        how === "the panel closes" ? 0 : 1,
      );
    },
  );

  // NOTE: the verifier on #312 (s2). Every status change marked the history changed, and the panel read
  // it after each one, though the task counts no completion and the change's answer says so.
  test("a status change answered with no completion counted reads no history", async () => {
    const { api } = await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id/completions": () => ({
        data: [],
        total: 0,
        limit: 20,
        offset: 0,
      }),
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } });
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await triggerLiveReload();
    expect(reads(api, /\/completions$/)).toBe(0);
  });

  // NOTE: the verifier on #312 (s5). On a deep link the panel read the task with the shell, and the
  // socket's open, a moment later, read it again.
  test("on a deep link the task is read once, after the socket opens", async () => {
    const sockets = fakeSockets();
    const { api } = await open(
      makeTask({ id: "1", title: "Pagar o DAS" }),
      {},
      "1",
      null,
      sockets.factory,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    act(() => sockets.opened[0]?.open());
    await screen.findByDisplayValue("Pagar o DAS");
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 200),
      );
    });
    expect(reads(api, /^\/api\/v1\/tasks\/1$/)).toBe(1);
  });

  describe("the files of a task that counts none, on live rounds (the verifier on #312)", () => {
    const file = {
      id: "7",
      taskId: "1",
      fileName: "proposta.pdf",
      contentType: "application/pdf",
      size: 10,
      status: "READY",
      url: "/api/v1/attachments/7/content",
      previewKind: "pdf",
      uploadedBy: null,
      createdAt: "2026-09-02T12:00:00.000Z",
      deletedAt: null,
    };
    const limits = () => ({
      configured: true,
      maxBytes: 1000,
      inlineMaxBytes: 100,
      urlTtlSeconds: 300,
    });

    test("a round passes over them while the task still counts none", async () => {
      // NOTE: answers come late on every machine (#400): two rounds then overlap unless the test
      // waits for the first one's reads.
      slowAnswers = answerLater(150);
      const { api } = await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
        "GET /api/v1/attachments/limits": limits,
        "GET /api/v1/tasks/:id/attachments": () => ({ data: [] }),
      });
      await screen.findByDisplayValue("Pagar o DAS");
      await liveRoundSettled();
      await liveRoundSettled();
      expect(reads(api, /\/attachments$/)).toBe(0);
    });

    test("a file added elsewhere is read once the task's reread counts it", async () => {
      let files: unknown[] = [];
      let task = makeTask({ id: "1", title: "Pagar o DAS" });
      await open(task, {
        "GET /api/v1/tasks/:id": () => task,
        "GET /api/v1/attachments/limits": limits,
        "GET /api/v1/tasks/:id/attachments": () => ({ data: files }),
      });
      await screen.findByDisplayValue("Pagar o DAS");
      files = [file];
      task = makeTask({ id: "1", title: "Pagar o DAS", attachmentsCount: 1 });
      await triggerLiveReload();
      expect(await screen.findByText(/proposta/)).toBeInTheDocument();
    });

    test("a list read empty and then passed over on a round is read once a failed reread leaves its zero unconfirmed", async () => {
      let files: unknown[] = [file];
      let task = makeTask({
        id: "1",
        title: "Pagar o DAS",
        attachmentsCount: 1,
      });
      let failing = false;
      await open(task, {
        "GET /api/v1/tasks/:id": () =>
          failing ? reply(500, { error: "Internal Server Error" }) : task,
        "GET /api/v1/attachments/limits": limits,
        "GET /api/v1/tasks/:id/attachments": () => ({ data: files }),
      });
      expect(await screen.findByText(/proposta/)).toBeInTheDocument();
      // NOTE: removed elsewhere: the round reads the list empty and the task's reread counts none.
      files = [];
      task = makeTask({ id: "1", title: "Pagar o DAS", attachmentsCount: 0 });
      await triggerLiveReload();
      await waitFor(() => expect(screen.queryByText(/proposta/)).toBeNull());
      await triggerLiveReload();
      files = [{ ...file, id: "8", fileName: "contrato.pdf" }];
      failing = true;
      await triggerLiveReload();
      expect(await screen.findByText(/contrato/)).toBeInTheDocument();
    });

    test("a file added elsewhere is read when the task's reread fails", async () => {
      let files: unknown[] = [];
      let gets = 0;
      await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
        "GET /api/v1/tasks/:id": () => {
          gets += 1;
          return gets === 1
            ? makeTask({ id: "1", title: "Pagar o DAS" })
            : reply(500, { error: "Internal Server Error" });
        },
        "GET /api/v1/attachments/limits": limits,
        "GET /api/v1/tasks/:id/attachments": () => ({ data: files }),
      });
      await screen.findByDisplayValue("Pagar o DAS");
      await act(async () => {});
      files = [file];
      await triggerLiveReload();
      expect(await screen.findByText(/proposta/)).toBeInTheDocument();
    });
  });
});

// NOTE: fazer-ai/projects#337. An agent's avatar carries its owner's badge from `sm` up, so the
// panel's assignee chips (`sm`) and a comment's author (`md`) say whose agent it is.
describe("an agent's avatar in the panel names whose agent it is", () => {
  const OWNER_URL = "https://lh3.googleusercontent.com/a/ana=s96-c";
  const owner = { id: "2", handle: "ana", name: "Ana", avatarUrl: OWNER_URL };
  const agent = {
    id: "7",
    handle: "ana-agente",
    name: "Agente de Ana",
    kind: "AGENT" as const,
    avatarUrl: null,
    owner,
  };

  test("an assigned agent's chip and a comment by it show the owner's picture in the badge", async () => {
    await open(
      makeTask({
        id: "1",
        title: "Pagar o DAS",
        commentsCount: 1,
        assignees: [agent],
      }),
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: [
            {
              id: "9",
              entityType: "TASK",
              entityId: "1",
              authorId: "7",
              author: agent,
              authorVia: "MCP",
              body: "Feito pelo agente",
              mentionUserIds: [],
              mentionedHandles: [],
              reactions: [],
              editedAt: null,
              createdAt: "2026-09-02T12:00:00.000Z",
              updatedAt: "2026-09-02T12:00:00.000Z",
            },
          ],
          total: 1,
          limit: 200,
          offset: 0,
        }),
      },
    );
    await screen.findByText("Feito pelo agente");
    const comment = document.querySelector("[data-comment-id='9']");
    const badge = comment?.querySelector<HTMLElement>("[data-owner-badge]");
    expect(badge).toHaveAttribute("data-owner-badge", "ana");
    expect(badge?.querySelector("img")?.getAttribute("src")).toBe(OWNER_URL);
    // NOTE: the chip is the agent's card trigger outside the comments.
    const chip = [
      ...document.querySelectorAll('[data-person-card="ana-agente"]'),
    ]
      .find((el) => !el.closest("[data-comment-id]"))
      ?.querySelector<HTMLElement>("[data-owner-badge]");
    expect(chip).toHaveAttribute("data-owner-badge", "ana");
    // NOTE: the ring is the chip's own fill, not the panel's.
    const surface = chip?.closest(
      '[class~="[--avatar-ring:var(--color-bg-hover)]"]',
    );
    expect(surface).not.toBeNull();
    // NOTE: and the badge's disc a fill of its own, so it does not vanish into the chip.
    expect(surface).toHaveClass(
      "[--avatar-badge-fill:var(--color-bg-secondary)]",
    );
    expect(chip?.querySelector("img")?.getAttribute("src")).toBe(OWNER_URL);
  });

  test("the Activity tab draws who acted, an agent with its owner's badge", async () => {
    await open(makeTask({ id: "1", title: "Pagar o DAS" }), {
      "GET /api/v1/tasks/:id/activity": () => ({
        data: [
          {
            id: "30",
            at: "2026-09-02T12:00:00.000Z",
            actor: agent,
            via: "MCP",
            keyId: null,
            oauthClientId: null,
            action: "task.created",
            entityType: "TASK",
            entityId: "1",
            before: null,
            after: null,
            meta: null,
            redacted: false,
          },
          {
            id: "31",
            at: "2026-09-02T13:00:00.000Z",
            actor: null,
            via: "SYSTEM",
            keyId: null,
            oauthClientId: null,
            action: "task.updated",
            entityType: "TASK",
            entityId: "1",
            before: null,
            after: { title: "Pagar o DAS" },
            meta: null,
            redacted: false,
          },
        ],
        nextCursor: null,
      }),
    });
    await screen.findByDisplayValue("Pagar o DAS");
    fireEvent.click(screen.getByRole("tab", { name: /Activity|Atividade/ }));
    const byAgent = await waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        'li[data-action="task.created"]',
      );
      expect(row).not.toBeNull();
      return row as HTMLElement;
    });
    const badge = byAgent.querySelector("[data-owner-badge]");
    expect(badge).toHaveAttribute("data-owner-badge", "ana");
    // NOTE: named as in comments, and read out with whose agent it is, since the avatar is
    // decorative.
    expect(
      byAgent.querySelector("p > span > span[aria-hidden]"),
    ).toHaveTextContent("Agente de Ana");
    expect(byAgent.querySelector(".sr-only")?.textContent).toMatch(
      /^Agente de Ana \((Ana's agent|agente de Ana)\)$/,
    );
    expect(badge?.querySelector("img")?.getAttribute("src")).toBe(OWNER_URL);
    const bySystem = document.querySelector('li[data-action="task.updated"]');
    expect(bySystem?.querySelector("[data-kind]")).toBeNull();
    expect(bySystem?.querySelector("svg")).not.toBeNull();
  });
});

// NOTE: fazer-ai/projects#272. Moving an open task into a DONE status from the panel's status field
// is a completion on the server (docs/recurrence.md), and the panel follows it like the checkbox
// does: the same toast, an Undo bound to the completion the answer named, the same "changed" branch
// for an occurrence no longer on screen, and a reread either way.
describe("the status field completes like the checkbox", () => {
  const DONE = {
    id: "9",
    workflowId: "1",
    name: "Concluído",
    category: "DONE",
    color: "#22c55e",
    sortOrder: 3,
    isDefault: false,
    externalId: null,
  };
  const withDone = {
    "GET /api/v1/statuses": () => ({ data: [...STATUSES, DONE] }),
  };
  const recurring = () =>
    makeTask({
      statusId: "2",
      dueAt: zonedIso("2026-09-23", "12:00", TZ),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
  const pickDone = async () => {
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "9" } });
  };
  const undoButton = () =>
    // NOTE: `hidden`: the toast sits outside the panel's dialog, which hides the rest of the page
    // from the accessibility tree while it is open; the toast itself stays clickable.
    screen.queryByRole("button", { name: /^(Undo|Desfazer)$/, hidden: true });

  test("a plain task says it was completed, with an Undo that reopens it", async () => {
    const task = makeTask({ statusId: "2" });
    const { api } = await open(task, {
      ...withDone,
      "PATCH /api/v1/tasks/:id": () => ({
        ...task,
        statusId: "9",
        doneAt: "2026-09-23T12:00:00-03:00",
        rolled: null,
      }),
      "POST /api/v1/tasks/:id/reopen": () => ({ ...task }),
    });
    await pickDone();
    expect(
      await screen.findByText(/^(Completed #1 “.+”|#1 “.+” concluída)$/),
    ).toBeInTheDocument();
    const patch = api.writes().find((call) => call.method === "PATCH");
    expect(patch?.body).toEqual({ statusId: "9", occurrence: null });
    fireEvent.click(undoButton() as HTMLElement);
    await waitFor(() =>
      expect(api.writes().map((call) => call.path)).toContain(
        "/api/v1/tasks/1/reopen",
      ),
    );
  });

  test("a recurring task that rolled says when it is next, and its Undo names that completion", async () => {
    const task = recurring();
    const next = zonedIso("2026-09-24", "12:00", TZ);
    const { api } = await open(task, {
      ...withDone,
      "PATCH /api/v1/tasks/:id": () => ({
        ...task,
        dueAt: next,
        completionId: "77",
        rolled: { previousDueAt: task.dueAt, nextDueAt: next },
      }),
      "POST /api/v1/tasks/:id/reopen": () => ({ ...task }),
    });
    await pickDone();
    expect(await screen.findByText(/24\/09|09\/24/)).toBeInTheDocument();
    const patch = api.writes().find((call) => call.method === "PATCH");
    expect(patch?.body).toEqual({ statusId: "9", occurrence: task.dueAt });
    fireEvent.click(undoButton() as HTMLElement);
    await waitFor(() => {
      const reopen = api
        .writes()
        .find((call) => call.path === "/api/v1/tasks/1/reopen");
      expect(reopen?.body).toEqual({ undoCompletionId: "77" });
    });
  });

  test("an occurrence no longer on screen says the task changed, and offers no Undo", async () => {
    const task = recurring();
    await open(task, {
      ...withDone,
      "PATCH /api/v1/tasks/:id": () => ({
        ...task,
        dueAt: zonedIso("2026-09-24", "12:00", TZ),
        rolled: null,
      }),
    });
    await pickDone();
    expect(
      await findToast(
        /^(The task changed\. Complete it again to record it\.|A tarefa mudou\. Conclua de novo para registrar\.)$/,
      ),
    ).toBeInTheDocument();
    expect(undoButton()).toBeNull();
  });

  // NOTE: the reread after a write is held open here, so what the field shows can only come from
  // the answer the panel merged.
  test.each([
    ["into DONE", "9"],
    ["between open statuses", "4"],
  ])(
    "a change %s shows the status the server answered before any reread",
    async (_, statusId) => {
      const task = makeTask({ statusId: "2" });
      let gets = 0;
      await open(task, {
        ...withDone,
        "GET /api/v1/tasks/:id": () => {
          gets += 1;
          return gets === 1 ? task : new Promise<never>(() => {});
        },
        "PATCH /api/v1/tasks/:id": () => ({
          ...task,
          statusId,
          doneAt: statusId === "9" ? "2026-09-23T12:00:00-03:00" : null,
          rolled: null,
        }),
      });
      const status = await screen.findByRole("combobox", { name: /Status/ });
      await waitFor(() => expect(status).not.toBeDisabled());
      fireEvent.change(status, { target: { value: statusId } });
      await waitFor(() => expect(status).toHaveValue(statusId));
    },
  );

  // NOTE: Codex r1 on #382. The answer is merged before the completion's reread starts: merged
  // after, it superseded that reread, and a title another person changed stayed old.
  test("the reread after a completion shows what changed elsewhere, past the merged answer", async () => {
    const task = makeTask({ statusId: "2", title: "Antes" });
    let gets = 0;
    await open(task, {
      ...withDone,
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return gets === 1
          ? task
          : {
              ...task,
              title: "Renomeada por outra pessoa",
              statusId: "9",
              doneAt: "2026-09-23T12:00:00-03:00",
            };
      },
      "PATCH /api/v1/tasks/:id": () => ({
        ...task,
        statusId: "9",
        doneAt: "2026-09-23T12:00:00-03:00",
        rolled: null,
      }),
    });
    await pickDone();
    expect(
      await screen.findByText(/^(Completed #1 “.+”|#1 “.+” concluída)$/),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: /Title|Título/ })).toHaveValue(
        "Renomeada por outra pessoa",
      ),
    );
  });

  test("a failed completion says so, rereads the task, and offers no Undo", async () => {
    const task = makeTask({ statusId: "2" });
    let gets = 0;
    await open(task, {
      ...withDone,
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return task;
      },
      "PATCH /api/v1/tasks/:id": () => reply(500, { error: "boom" }),
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    const before = gets;
    fireEvent.change(status, { target: { value: "9" } });
    expect(
      await screen.findByText(
        /Something went wrong on the server|Algo deu errado no servidor/,
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(gets).toBeGreaterThan(before));
    expect(undoButton()).toBeNull();
    expect(
      screen.queryByText(/^(Completed #1 “.+”|#1 “.+” concluída)$/),
    ).toBeNull();
  });

  // NOTE: Codex r1 on #377. Still bound to the occurrence on screen: if the task was reopened
  // elsewhere onto a new date, this PATCH would otherwise complete that new occurrence unseen.
  test("a done task moved to another DONE status is an ordinary change bound to the occurrence on screen, with no completion toast", async () => {
    const task = makeTask({
      statusId: "8",
      doneAt: "2026-09-22T12:00:00-03:00",
      dueAt: "2026-09-22T12:00:00-03:00",
    });
    const { api } = await open(task, {
      "GET /api/v1/statuses": () => ({
        data: [...STATUSES, { ...DONE, id: "8", name: "Entregue" }, DONE],
      }),
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "9" } });
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({
      statusId: "9",
      occurrence: "2026-09-22T12:00:00-03:00",
    });
    expect(
      screen.queryByText(/^(Completed #1 “.+”|#1 “.+” concluída)$/),
    ).toBeNull();
  });

  test("a failed change between open statuses says so and rereads the task", async () => {
    const task = makeTask({ statusId: "2" });
    let gets = 0;
    await open(task, {
      "GET /api/v1/tasks/:id": () => {
        gets += 1;
        return task;
      },
      "PATCH /api/v1/tasks/:id": () => reply(500, { error: "boom" }),
    });
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    const before = gets;
    fireEvent.change(status, { target: { value: "4" } });
    expect(
      await screen.findByText(
        /Something went wrong on the server|Algo deu errado no servidor/,
      ),
    ).toBeInTheDocument();
    await waitFor(() => expect(gets).toBeGreaterThan(before));
  });

  test("a status between open statuses is an ordinary change, with no completion toast", async () => {
    const task = makeTask({ statusId: "2" });
    const { api } = await open(task);
    const status = await screen.findByRole("combobox", { name: /Status/ });
    await waitFor(() => expect(status).not.toBeDisabled());
    fireEvent.change(status, { target: { value: "4" } });
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({ statusId: "4" });
    expect(
      screen.queryByText(/^(Completed #1 “.+”|#1 “.+” concluída)$/),
    ).toBeNull();
  });
});

// NOTE: fazer-ai/projects#418. Who created the task and when, right under the title: the creator's
// handle opens their card, an agent carries the owner's badge, and the exact time opens on a click
// (which a tap is), not only on hover.
describe("the panel says who created the task", () => {
  const owner = { id: "2", handle: "ana", name: "Ana", avatarUrl: null };

  test("a person's task shows the creator's handle and the relative time under the title", async () => {
    const createdAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    await open(
      makeTask({
        id: "1",
        title: "Pagar o DAS",
        createdAt,
        createdBy: {
          id: "4",
          handle: "lucas",
          kind: "HUMAN",
          name: "Lucas",
          avatarUrl: null,
          owner: null,
        },
      }),
    );
    const line = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-task-created]");
      if (!found) throw new Error("no created line");
      return found;
    });
    expect(line.textContent).toContain("Created by @lucas");
    expect(line.textContent).toContain("3 days ago");
    expect(line.querySelector("[data-owner-badge]")).toBeNull();
    expect(line.querySelector("input, textarea, [contenteditable]")).toBeNull();
    const title = screen.getByRole("textbox", { name: "Title" });
    expect(
      title.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const complete = screen.getByRole("button", { name: "Complete" });
    expect(
      line.compareDocumentPosition(complete) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      within(line).getByRole("button", { name: "Lucas: open card" }),
    ).toHaveAttribute("data-person-card", "lucas");
  });

  test("an agent's task carries the owner's badge, and a click on the time shows the exact time", async () => {
    await open(
      makeTask({
        id: "1",
        title: "Pagar o DAS",
        createdAt: "2026-09-02T12:00:00.000Z",
        createdBy: {
          id: "7",
          handle: "ana-agente",
          kind: "AGENT",
          name: "Agente de Ana",
          avatarUrl: null,
          owner,
        },
      }),
    );
    const line = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-task-created]");
      if (!found) throw new Error("no created line");
      return found;
    });
    expect(line.textContent).toContain("@ana-agente");
    expect(line.querySelector("[data-owner-badge]")).toHaveAttribute(
      "data-owner-badge",
      "ana",
    );
    const time = line.querySelector("time");
    expect(time).toHaveAttribute("datetime", "2026-09-02T12:00:00.000Z");
    const trigger = time?.closest("button") as HTMLElement;
    await act(async () => {
      fireEvent.click(trigger);
    });
    const box = await screen.findByRole("dialog", { name: "Created at" });
    expect(box.textContent).toMatch(/2026/);
  });

  // NOTE: Codex r1 on #422. The exact time is in the account's zone, as the activity feed's, not the
  // browser's: with the machine on UTC and the account on São Paulo, noon UTC reads 9:00 AM.
  test("the exact time is in the account's zone, not the browser's", async () => {
    const machine = process.env.TZ;
    process.env.TZ = "UTC";
    try {
      await open(
        makeTask({
          id: "1",
          title: "Pagar o DAS",
          createdAt: "2026-09-02T12:00:00.000Z",
        }),
      );
      const line = await waitFor(() => {
        const found = document.querySelector<HTMLElement>(
          "[data-task-created]",
        );
        if (!found) throw new Error("no created line");
        return found;
      });
      await act(async () => {
        fireEvent.click(
          line.querySelector("time")?.closest("button") as HTMLElement,
        );
      });
      const box = await screen.findByRole("dialog", { name: "Created at" });
      expect(box.textContent).toContain("9:00");
      expect(box.textContent).not.toContain("12:00");
    } finally {
      if (machine === undefined) delete process.env.TZ;
      else process.env.TZ = machine;
    }
  });
});

// NOTE: fazer-ai/projects#447. Back, Esc and the X ask before dropping an edited title, and the
// discard dialog takes the focus when it opens. The title saved itself on that blur, so Discard
// discarded nothing: the PATCH had already gone. A blur INTO the discard dialog is not leaving the
// field; Keep editing gives the focus back, and leaving it after that still saves.
describe("an edited title the discard dialog asks about (#447)", () => {
  const patchesOf = (api: { calls: FakeCall[] }) =>
    api.calls.filter((call) => call.method === "PATCH").length;

  test("Discard leaves the title as it was saved, with no write", async () => {
    const { api } = await open(makeTask({ id: "1", title: "Fechar o caixa" }));
    const title = await screen.findByDisplayValue("Fechar o caixa");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Fechar o caixa a" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await screen.findByText("Discard changes?");
    await act(async () => {});
    expect(patchesOf(api)).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await act(async () => {});
    expect(patchesOf(api)).toBe(0);
  });

  // NOTE: the verifier on #449. A press on the X took the focus from the field before its click
  // opened the dialog, so the blur went to the X and saved. The press no longer moves the focus.
  test("a press on the X leaves the focus in the title, so Discard after it writes nothing", async () => {
    const { api } = await open(makeTask({ id: "1", title: "Fechar o caixa" }));
    const title = await screen.findByDisplayValue("Fechar o caixa");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Fechar o caixa b" } });
    const close = within(screen.getByRole("dialog")).getByRole("button", {
      name: "Close",
    });
    expect(fireEvent.mouseDown(close)).toBe(false);
    expect(document.activeElement).toBe(title);
    // NOTE: a press ends in a mouseup; without it React keeps its own "mouse is down" flag for the
    // rest of the process and no later test's textarea fires onSelect (#527's CI).
    fireEvent.mouseUp(close);
    fireEvent.click(close);
    await screen.findByText("Discard changes?");
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await act(async () => {});
    expect(patchesOf(api)).toBe(0);
  });

  // NOTE: Codex r2 on #449. Reaching the X by keyboard is leaving the field, which saves.
  test("tabbing from the title to the X saves it, as leaving it for anything else does", async () => {
    const { api } = await open(makeTask({ id: "1", title: "Fechar o caixa" }));
    const title = await screen.findByDisplayValue("Fechar o caixa");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Fechar o caixa c" } });
    const close = within(screen.getByRole("dialog")).getByRole("button", {
      name: "Close",
    });
    act(() => close.focus());
    await waitFor(() => expect(patchesOf(api)).toBe(1));
  });

  test("a date the discard dialog asks about is not saved by its blur either", async () => {
    const { api } = await open(
      makeTask({ dueAt: "2026-10-02T12:00:00-03:00" }),
    );
    const due = await screen.findByLabelText(/^(Due|Vencimento)$/);
    act(() => due.focus());
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await screen.findByText("Discard changes?");
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await act(async () => {});
    expect(patchesOf(api)).toBe(0);
  });

  test("Keep editing gives the field back, and leaving it then saves", async () => {
    const { api } = await open(makeTask({ id: "1", title: "Fechar o caixa" }));
    const title = await screen.findByDisplayValue("Fechar o caixa");
    act(() => title.focus());
    fireEvent.change(title, { target: { value: "Fechar o caixa hoje" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await screen.findByText("Discard changes?");
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard changes?")).toBeNull(),
    );
    expect(patchesOf(api)).toBe(0);
    expect(title).toHaveValue("Fechar o caixa hoje");
    fireEvent.keyDown(title, { key: "Enter" });
    await waitFor(() => expect(patchesOf(api)).toBe(1));
  });
});

// NOTE: fazer-ai/projects#1366. A field whose save failed says so under itself, with a way to try again,
// in place of a toast. What was typed stays; a pick goes back to the saved value.
describe("a field whose save failed", () => {
  const REFUSED = "O servidor não quis";
  const AGAIN = "Try again";
  const DONES = ["8", "9"].map((id) => ({
    ...STATUSES[0],
    id,
    name: `Pronto ${id}`,
    category: "DONE",
    sortOrder: Number(id),
    isDefault: false,
  }));
  const patches = (api: { calls: FakeCall[] }) =>
    api.calls.filter((c) => c.method === "PATCH").map((c) => c.body);
  // NOTE: refuses while `on`, then saves as the server does.
  async function openRefusing(
    over: Partial<Task> = {},
    before: (call: FakeCall) => unknown = () => {},
  ) {
    let task = makeTask(over);
    const refusing = { on: true };
    const opened = await open(task, {
      "GET /api/v1/tasks/:id": () => task,
      "GET /api/v1/statuses": () => ({ data: [...STATUSES, ...DONES] }),
      "PATCH /api/v1/tasks/:id": async (call) => {
        await before(call);
        if (refusing.on) return reply(422, { error: REFUSED });
        const { addAssigneeIds, removeAssigneeIds, ...rest } =
          call.body as Record<string, string[]>;
        task = { ...task, ...asServerDates(rest as Partial<Task>) };
        if (addAssigneeIds)
          task.assignees = [
            ...task.assignees,
            ...(PEOPLE.filter((p) => addAssigneeIds.includes(p.id)) as never[]),
          ];
        if (removeAssigneeIds)
          task.assignees = task.assignees.filter(
            (a) => !removeAssigneeIds.includes(a.id),
          );
        return task;
      },
    });
    return {
      ...opened,
      refusing,
      change: (next: Partial<Task>) => {
        task = { ...task, ...next };
      },
    };
  }
  const lines = () =>
    [
      ...document.querySelectorAll<HTMLElement>(
        "[data-toast-key][data-state=open]",
      ),
    ].filter((toast) => within(toast).queryByRole("button", { name: AGAIN }));
  const line = () => lines()[0] ?? null;
  const press = async (name: string, toast = lines()[0]) =>
    fireEvent.click(within(toast as HTMLElement).getByRole("button", { name }));
  const said = () => lines().map(toastText);
  const edit = async (field: HTMLElement, value: string) => {
    fireEvent.change(field, { target: { value } });
    fireEvent.blur(field);
    await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
  };
  const typed = [
    {
      name: "title",
      what: "Title not saved.",
      field: () => screen.findByRole("textbox", { name: /^Title$/ }),
      before: "Antes",
      after: "Depois",
      sent: { title: "Depois" },
    },
    {
      name: "start",
      what: "Start not saved.",
      field: () => screen.findByLabelText(/^Start$/),
      before: "2026-10-01",
      after: "2026-10-03",
      sent: { startAt: "2026-10-03" },
    },
    {
      name: "due",
      what: "Due not saved.",
      field: () => screen.findByLabelText(/^Due$/),
      before: "2026-10-10",
      after: "2026-10-15",
      sent: { dueAt: "2026-10-15" },
    },
  ];
  const DATED = {
    title: "Antes",
    startAt: "2026-10-01T12:00:00-03:00",
    dueAt: "2026-10-10T12:00:00-03:00",
    allDay: true,
  };

  for (const { name, what, field, before, after, sent } of typed)
    test(`${name}: what was typed stays, is not sent again by leaving it, and Try again saves it`, async () => {
      const { api, refusing } = await openRefusing(DATED);
      const input = await field();
      await edit(input, after);
      expect(input).toHaveValue(after);
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveClass("border-error");
      expect(input).not.toHaveClass("border-transparent");
      expect(said()).toEqual([expect.stringContaining(`${what} ${REFUSED}`)]);
      // NOTE: nothing of it inside the panel.
      expect(screen.getByRole("dialog")).not.toHaveTextContent(REFUSED);
      fireEvent.focus(input);
      fireEvent.blur(input);
      await act(async () => {});
      expect(patches(api)).toEqual([sent]);
      await triggerLiveReload();
      expect(input).toHaveValue(after);

      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Tab" });
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await screen.findByText("Discard changes?");
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

      refusing.on = false;
      await press(AGAIN);
      await waitFor(() => expect(line()).toBeNull());
      expect(patches(api)).toEqual([sent, sent]);
      expect(input).toHaveValue(after);
      expect(input).not.toHaveAttribute("aria-invalid");
      expect(input).not.toHaveClass("border-error");
      expect(before).not.toBe(after);
    });

  for (const { name, field, before, after, sent } of typed)
    test(`${name}: closing the toast keeps what was typed, and discarding on the way out takes the toast with it`, async () => {
      const { api, refusing, onClose } = await openRefusing(DATED);
      const input = await field();
      await edit(input, after);
      await press("Dismiss");
      expect(line()).toBeNull();
      expect(input).toHaveValue(after);
      fireEvent.focus(input);
      fireEvent.blur(input);
      await act(async () => {});
      expect(patches(api)).toEqual([sent]);
      // NOTE: another value is tried on leaving the field, and says so if it fails too.
      await edit(input, before === "Antes" ? "Outra" : "2026-10-07");
      expect(patches(api)).toHaveLength(2);
      expect(lines()).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await screen.findByText("Discard changes?");
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      await act(async () => closePanel());
      expect(line()).toBeNull();
      expect(refusing.on).toBe(true);
      expect(patches(api)).toHaveLength(2);
    });

  test("Try again sends what is in the field when it is pressed, once", async () => {
    let out: Promise<void> | null = null;
    const landed = deferred<void>();
    const { api, refusing } = await openRefusing(DATED, () => out);
    const title = await screen.findByRole("textbox", { name: /^Title$/ });
    await edit(title, "Depois");
    refusing.on = false;
    out = landed.promise;
    fireEvent.focus(title);
    fireEvent.change(title, { target: { value: "Agora" } });
    // NOTE: pressing the button leaves the field first.
    const again = within(line() as HTMLElement).getByRole("button", {
      name: AGAIN,
    });
    fireEvent.blur(title);
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    fireEvent.click(again);
    await act(async () => landed.resolve());
    await waitFor(() => expect(line()).toBeNull());
    await waitFor(() => expect(title).toBeEnabled());
    await act(async () => {});
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    expect(patches(api)).toEqual([{ title: "Depois" }, { title: "Agora" }]);
  });

  test("Try again pressed on a newer text that is refused too sends it once", async () => {
    let out: Promise<void> | null = null;
    const answered = deferred<void>();
    const { api } = await openRefusing(DATED, () => out);
    const title = await screen.findByRole("textbox", { name: /^Title$/ });
    await edit(title, "Depois");
    out = answered.promise;
    fireEvent.change(title, { target: { value: "Agora" } });
    const again = within(line() as HTMLElement).getByRole("button", {
      name: AGAIN,
    });
    fireEvent.blur(title);
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    fireEvent.click(again);
    await act(async () => answered.resolve());
    await waitFor(() => expect(title).toBeEnabled());
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(patches(api)).toEqual([{ title: "Depois" }, { title: "Agora" }]);
  });

  test("two fields that failed have a toast each, and one's Try again leaves the other's alone", async () => {
    const out = deferred<void>();
    const { api, refusing } = await openRefusing(DATED, () => out.promise);
    const title = await screen.findByRole("textbox", { name: /^Title$/ });
    const start = screen.getByLabelText(/^Start$/);
    const due = screen.getByLabelText(/^Due$/);
    fireEvent.change(title, { target: { value: "Depois" } });
    fireEvent.blur(title);
    fireEvent.change(start, { target: { value: "2026-10-03" } });
    fireEvent.blur(start);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due);
    await act(async () => out.resolve());
    await waitFor(() => expect(lines()).toHaveLength(3));
    expect(said()).toEqual([
      expect.stringContaining("Title not saved."),
      expect.stringContaining("Start not saved."),
      expect.stringContaining("Due not saved."),
    ]);
    expect(
      [title, start, due].map((f) => (f as HTMLInputElement).value),
    ).toEqual(["Depois", "2026-10-03", "2026-10-15"]);
    refusing.on = false;
    await press(AGAIN, lines()[1]);
    await waitFor(() => expect(patches(api)).toHaveLength(4));
    await waitFor(() => expect(start).not.toHaveAttribute("aria-invalid"));
    expect(patches(api)[3]).toEqual({ startAt: "2026-10-03" });
    expect(said()).toEqual([
      expect.stringContaining("Title not saved."),
      expect.stringContaining("Due not saved."),
    ]);
    expect(due).toHaveValue("2026-10-15");
    expect(due).toHaveAttribute("aria-invalid", "true");
  });

  for (const [first, second] of [
    ["Start", "Due"],
    ["Due", "Start"],
  ] as const)
    test(`dates: only ${first} fails, with ${second} changed before the answer: it alone is told and sent again`, async () => {
      const keys = { Start: "startAt", Due: "dueAt" } as const;
      const out = deferred<void>();
      let refuse = true;
      const { api, refusing } = await openRefusing(DATED, async (call) => {
        const own = keys[first] in (call.body as object);
        if (own && refuse) await out.promise;
        refusing.on = own && refuse;
      });
      const [a, b] = [
        await screen.findByLabelText(new RegExp(`^${first}$`)),
        screen.getByLabelText(new RegExp(`^${second}$`)),
      ];
      fireEvent.change(a, { target: { value: "2026-10-05" } });
      fireEvent.blur(a);
      fireEvent.change(b, { target: { value: "2026-10-06" } });
      fireEvent.blur(b);
      await act(async () => out.resolve());
      await waitFor(() => expect(patches(api)).toHaveLength(2));
      await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
      expect(said()).toEqual([expect.stringContaining(`${first} not saved.`)]);
      expect(a).toHaveValue("2026-10-05");
      expect(b).toHaveValue("2026-10-06");
      // NOTE: changing the other again does not send this one along.
      refuse = false;
      fireEvent.change(b, { target: { value: "2026-10-07" } });
      fireEvent.blur(b);
      await waitFor(() => expect(patches(api)).toHaveLength(3));
      await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
      expect(lines()).toHaveLength(1);
      await press(AGAIN);
      await waitFor(() => expect(patches(api)).toHaveLength(4));
      expect(patches(api)).toEqual([
        { [keys[first]]: "2026-10-05" },
        { [keys[second]]: "2026-10-06" },
        { [keys[second]]: "2026-10-07" },
        { [keys[first]]: "2026-10-05" },
      ]);
      await waitFor(() => expect(a).not.toHaveAttribute("aria-invalid"));
    });

  test("dates: one typed back to the old value while its save is out stays, and is sent on leaving", async () => {
    const out = deferred<void>();
    const { api, refusing } = await openRefusing(DATED, () => out.promise);
    refusing.on = false;
    const due = await screen.findByLabelText(/^Due$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due);
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    fireEvent.change(due, { target: { value: "2026-10-10" } });
    await act(async () => out.resolve());
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    await triggerLiveReload();
    expect(due).toHaveValue("2026-10-10");
    fireEvent.blur(due);
    await waitFor(() =>
      expect(patches(api)).toEqual([
        { dueAt: "2026-10-15" },
        { dueAt: "2026-10-10" },
      ]),
    );
  });

  test("dates: a date whose save failed under a newer one is kept and said, and sent again alone", async () => {
    const first = deferred<void>();
    const again = deferred<void>();
    const { api, refusing } = await openRefusing(DATED, async (call) => {
      if (!("startAt" in (call.body as object))) refusing.on = false;
      else await (refusing.on ? first : again).promise;
    });
    const start = await screen.findByLabelText(/^Start$/);
    const due = screen.getByLabelText(/^Due$/);
    fireEvent.change(start, { target: { value: "2026-10-03" } });
    fireEvent.blur(start);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due);
    await act(async () => first.resolve());
    await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
    expect(start).toHaveValue("2026-10-03");
    expect(start).toHaveAttribute("aria-invalid", "true");
    expect(due).toHaveValue("2026-10-15");
    await press(AGAIN);
    // NOTE: a date typed while it goes is not said to have failed once it lands.
    fireEvent.change(due, { target: { value: "2026-10-16" } });
    await act(async () => again.resolve());
    await waitFor(() => expect(line()).toBeNull());
    expect(patches(api)).toEqual([
      { startAt: "2026-10-03" },
      { dueAt: "2026-10-15" },
      { startAt: "2026-10-03" },
    ]);
    expect(start).toHaveValue("2026-10-03");
    expect(due).toHaveValue("2026-10-16");
  });

  test("dates: a date corrected while its first save failed is not said to have failed", async () => {
    const first = deferred<void>();
    const { refusing } = await openRefusing(DATED, async (call) => {
      const { startAt } = call.body as Partial<Task>;
      if (startAt === "2026-10-03") await first.promise;
      else refusing.on = false;
    });
    const start = await screen.findByLabelText(/^Start$/);
    for (const value of ["2026-10-03", "2026-10-05"]) {
      fireEvent.change(start, { target: { value } });
      fireEvent.blur(start);
    }
    await act(async () => first.resolve());
    await act(async () => {});
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    fireEvent.change(screen.getByLabelText(/^Due$/), {
      target: { value: "2026-10-16" },
    });
    expect(line()).toBeNull();
    expect(start).toHaveValue("2026-10-05");
  });

  test("a failed text the server ends up with holds nothing unsaved, and follows the next change", async () => {
    const { change } = await openRefusing(DATED);
    const title = await screen.findByRole("textbox", { name: /^Title$/ });
    await edit(title, "Depois");
    change({ title: "Depois" });
    await triggerLiveReload();
    expect(line()).toBeNull();
    const due = screen.getByLabelText(/^Due$/);
    await edit(due, "2026-10-15");
    change({ title: "De outra pessoa", dueAt: "2026-10-15T12:00:00-03:00" });
    await triggerLiveReload();
    expect(title).toHaveValue("De outra pessoa");
    change({ dueAt: "2026-10-20T12:00:00-03:00" });
    await triggerLiveReload();
    expect(due).toHaveValue("2026-10-20");
    fireEvent.change(due, { target: { value: "2026-10-21" } });
    fireEvent.change(title, { target: { value: "Depois 2" } });
    expect(line()).toBeNull();
  });

  test("title: Escape drops it, and another text is sent on leaving", async () => {
    const { api } = await openRefusing(DATED);
    const title = await screen.findByRole("textbox", { name: /^Title$/ });
    await edit(title, "Depois");
    fireEvent.change(title, { target: { value: "Depois 2" } });
    fireEvent.blur(title);
    await waitFor(() =>
      expect(patches(api)).toEqual([
        { title: "Depois" },
        { title: "Depois 2" },
      ]),
    );
    await waitFor(() => expect(title).toBeEnabled());
    fireEvent.keyDown(title, { key: "Escape" });
    expect(title).toHaveValue("Antes");
    expect(line()).toBeNull();
  });

  test("dates: one changed by someone else while the save is out is followed, and Try again leaves it alone", async () => {
    const out = deferred<void>();
    const { api, refusing, change } = await openRefusing(DATED, () =>
      refusing.on ? out.promise : undefined,
    );
    const start = await screen.findByLabelText(/^Start$/);
    const due = screen.getByLabelText(/^Due$/);
    fireEvent.change(start, { target: { value: "2026-10-03" } });
    fireEvent.blur(start);
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    change({ dueAt: "2026-10-20T12:00:00-03:00" });
    await triggerLiveReload();
    expect(due).toHaveValue("2026-10-20");
    await act(async () => out.resolve());
    await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
    expect(start).toHaveValue("2026-10-03");
    expect(start).toHaveAttribute("aria-invalid", "true");
    expect(due).toHaveValue("2026-10-20");
    fireEvent.focus(start);
    fireEvent.blur(start);
    await act(async () => {});
    expect(patches(api)).toHaveLength(1);
    refusing.on = false;
    await press(AGAIN);
    await waitFor(() => expect(line()).toBeNull());
    expect(patches(api)).toEqual([
      { startAt: "2026-10-03" },
      { startAt: "2026-10-03" },
    ]);
  });

  test("dates: one that was saved follows again while the other still has not", async () => {
    const first = deferred<void>();
    const { api, refusing, change } = await openRefusing(
      DATED,
      async (call) => {
        if ("startAt" in (call.body as object)) await first.promise;
        else refusing.on = false;
      },
    );
    const start = await screen.findByLabelText(/^Start$/);
    const due = screen.getByLabelText(/^Due$/);
    fireEvent.change(start, { target: { value: "2026-10-03" } });
    fireEvent.blur(start);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due);
    await act(async () => first.resolve());
    await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
    change({ dueAt: "2026-10-20T12:00:00-03:00" });
    await triggerLiveReload();
    expect(due).toHaveValue("2026-10-20");
    expect(start).toHaveValue("2026-10-03");
    await press(AGAIN);
    await waitFor(() => expect(line()).toBeNull());
    expect(patches(api).at(-1)).toEqual({ startAt: "2026-10-03" });
  });

  test("dates: a whole-day switch that failed keeps to it, over dates someone else changed", async () => {
    const { api, refusing, change } = await openRefusing(DATED);
    const allDay = await screen.findByRole("switch", { name: /All day/ });
    fireEvent.click(allDay);
    await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
    change({ dueAt: "2026-10-20T12:00:00-03:00" });
    await triggerLiveReload();
    expect(allDay).toHaveAttribute("aria-checked", "false");
    expect(screen.getByLabelText(/^Due$/)).toHaveValue("2026-10-20");
    expect(screen.getByLabelText(/Time of Due/)).toHaveValue("09:00");
    refusing.on = false;
    await press(AGAIN);
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    expect((patches(api)[1] as Partial<Task>).dueAt).toBe(
      zonedIso("2026-10-20", "09:00", TZ),
    );
  });

  // NOTE: fazer-ai/projects#1381. "All day" takes both dates with it, and only the switch said it failed.
  const type = (field: HTMLElement, value: string) => {
    fireEvent.change(field, { target: { value } });
    fireEvent.blur(field);
  };
  const leave = async (label: RegExp) => {
    const input = screen.getByLabelText(label);
    fireEvent.focus(input);
    fireEvent.blur(input);
    await act(async () => {});
  };

  test("dates: a date picked with All day off on a task with none is what was not saved", async () => {
    const { api, refusing } = await openRefusing({
      ...DATED,
      startAt: null,
      dueAt: null,
      allDay: false,
    });
    const allDay = await screen.findByRole("switch", { name: /All day/ });
    fireEvent.click(allDay);
    const due = screen.getByLabelText(/^Due$/);
    await edit(due, "2026-10-15");
    expect(said()).toEqual([
      expect.stringContaining(`Due not saved. ${REFUSED}`),
    ]);
    for (const field of [due, screen.getByLabelText(/Time of Due/)]) {
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveClass("border-error");
    }
    expect(screen.getByLabelText(/^Start$/)).not.toHaveAttribute(
      "aria-invalid",
    );
    await leave(/^Due$/);
    await leave(/^Start$/);
    expect(patches(api)).toHaveLength(1);

    refusing.on = false;
    await press(AGAIN);
    await waitFor(() =>
      expect(screen.getByLabelText(/Time of Due/)).toHaveValue("09:00"),
    );
    expect(due).not.toHaveAttribute("aria-invalid");
    expect(line()).toBeNull();
    expect(patches(api)[1]).toEqual({
      startAt: null,
      dueAt: zonedIso("2026-10-15", "09:00", TZ),
    });
    await leave(/^Due$/);
    expect(patches(api)).toHaveLength(2);
  });

  test("dates: leaving a date untouched does not send again an All day that failed", async () => {
    const { api } = await openRefusing(DATED);
    const allDay = await screen.findByRole("switch", { name: /All day/ });
    fireEvent.click(allDay);
    await waitFor(() =>
      expect(said()).toEqual([
        expect.stringContaining(`“All day” not saved. ${REFUSED}`),
      ]),
    );
    expect(screen.getByLabelText(/^Due$/)).not.toHaveAttribute("aria-invalid");
    await press("Dismiss");
    await leave(/^Due$/);
    await leave(/^Start$/);
    await leave(/Time of Due/);
    expect(patches(api)).toHaveLength(1);
    expect(line()).toBeNull();

    await edit(screen.getByLabelText(/^Due$/), "2026-10-15");
    expect(patches(api)).toHaveLength(2);
    expect(said()).toEqual([
      expect.stringContaining("Due not saved."),
      expect.stringContaining("“All day” not saved."),
    ]);
  });

  test("dates: a date that failed goes in the new form when All day is switched, and back", async () => {
    const { api } = await openRefusing(DATED);
    await edit(await screen.findByLabelText(/^Due$/), "2026-10-15");
    const allDay = screen.getByRole("switch", { name: /All day/ });
    fireEvent.click(allDay);
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    await waitFor(() => expect(lines()).toHaveLength(2));
    fireEvent.click(allDay);
    await waitFor(() => expect(patches(api)).toHaveLength(3));
    expect(patches(api)[2]).toEqual({ dueAt: "2026-10-15" });
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(line()).toHaveTextContent("Due not saved.");
  });

  for (const [name, other, over] of [
    ["Start", "Due", { startAt: null }],
    ["Due", "Start", { dueAt: null }],
  ] as const)
    test(`dates: All day is still said when ${name} is picked on a task that has ${other}`, async () => {
      await openRefusing({ ...DATED, ...over });
      fireEvent.click(await screen.findByRole("switch", { name: /All day/ }));
      await waitFor(() => expect(lines()).toHaveLength(1));
      await edit(screen.getByLabelText(new RegExp(`^${name}$`)), "2026-10-05");
      await waitFor(() => expect(lines()).toHaveLength(2));
      expect(said().join()).toContain(`${name} not saved.`);
      expect(said().join()).toContain("“All day” not saved.");
    });

  test("dates: with no date picked, All day is what was not saved", async () => {
    await openRefusing({ startAt: null, dueAt: null, allDay: false });
    fireEvent.click(await screen.findByRole("switch", { name: /All day/ }));
    await leave(/^Due$/);
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(line()).toHaveTextContent("“All day” not saved.");
  });

  test("dates: a date on its way when All day is switched on is said too when both fail", async () => {
    const out = deferred<void>();
    await openRefusing(
      { ...DATED, dueAt: null, allDay: false },
      () => out.promise,
    );
    type(await screen.findByLabelText(/^Start$/), "2026-10-03");
    fireEvent.click(screen.getByRole("switch", { name: /All day/ }));
    await act(async () => out.resolve());
    await waitFor(() => expect(lines()).toHaveLength(2));
    expect(said().join()).toContain("Start not saved.");
    expect(screen.getByLabelText(/^Start$/)).toHaveAttribute(
      "aria-invalid",
      "true",
    );
  });

  test("dates: a date saved while All day was switched is not said when only the switch fails", async () => {
    const out = deferred<void>();
    const { api, refusing } = await openRefusing(DATED, (call) => {
      if (!("startAt" in (call.body as object))) return out.promise;
      refusing.on = true;
    });
    refusing.on = false;
    const due = await screen.findByLabelText(/^Due$/);
    type(due, "2026-10-15");
    fireEvent.click(screen.getByRole("switch", { name: /All day/ }));
    await act(async () => out.resolve());
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(line()).toHaveTextContent("“All day” not saved.");
    expect(due).toHaveValue("2026-10-15");
    expect(due).not.toHaveAttribute("aria-invalid");
    await leave(/^Due$/);
    expect(patches(api)).toHaveLength(2);
  });

  test("dates: a date being typed while All day is out was not tried yet when it fails", async () => {
    const out = deferred<void>();
    const { api } = await openRefusing(DATED, () => out.promise);
    fireEvent.click(await screen.findByRole("switch", { name: /All day/ }));
    const due = screen.getByLabelText(/^Due$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    await act(async () => out.resolve());
    await waitFor(() => expect(lines()).toHaveLength(1));
    expect(line()).toHaveTextContent("“All day” not saved.");
    expect(due).not.toHaveAttribute("aria-invalid");
    fireEvent.blur(due);
    await waitFor(() => expect(lines()).toHaveLength(2));
    expect(patches(api)).toHaveLength(2);
  });

  test("dates: a date refused and then saved is not said unsaved when the switch after it fails", async () => {
    const out = deferred<void>();
    let calls = 0;
    const { refusing } = await openRefusing(DATED, async () => {
      calls += 1;
      if (calls === 2) await out.promise;
      refusing.on = calls !== 2;
    });
    const due = await screen.findByLabelText(/^Due$/);
    await edit(due, "2026-10-15");
    type(due, "2026-10-16");
    fireEvent.click(screen.getByRole("switch", { name: /All day/ }));
    await act(async () => out.resolve());
    await waitFor(() => expect(calls).toBe(3));
    await waitFor(() =>
      expect(said()).toEqual([expect.stringContaining("“All day” not saved.")]),
    );
    expect(due).toHaveValue("2026-10-16");
    expect(due).not.toHaveAttribute("aria-invalid");
  });

  test("dates: a time typed stays in the field while All day goes on and off around it", async () => {
    const out = [deferred<void>(), deferred<void>(), deferred<void>()];
    let calls = 0;
    const { api, refusing } = await openRefusing(
      { ...DATED, startAt: null, allDay: false },
      () => out[calls++]?.promise,
    );
    refusing.on = false;
    type(await screen.findByLabelText(/Time of Due/), "14:30");
    const allDay = screen.getByRole("switch", { name: /All day/ });
    fireEvent.click(allDay);
    fireEvent.click(allDay);
    await act(async () => out[0]?.resolve());
    await act(async () => out[1]?.resolve());
    await waitFor(() => expect(calls).toBe(3));
    await act(async () => {});
    expect(screen.getByLabelText(/Time of Due/)).toHaveValue("14:30");
    refusing.on = true;
    await act(async () => out[2]?.resolve());
    await waitFor(() => expect(lines()).toHaveLength(2));
    expect(said().join()).toContain("Due not saved.");
    expect(screen.getByLabelText(/Time of Due/)).toHaveValue("14:30");
    refusing.on = false;
    await press(AGAIN);
    await waitFor(() => expect(patches(api)).toHaveLength(4));
    expect((patches(api)[3] as Partial<Task>).dueAt).toBe(
      zonedIso("2026-10-10", "14:30", TZ),
    );
  });

  test("dates: a date saved while All day was switched on is not said when only the switch fails", async () => {
    const out = deferred<void>();
    let calls = 0;
    const { refusing } = await openRefusing(
      { ...DATED, startAt: null, allDay: false },
      async () => {
        calls += 1;
        if (calls === 1) await out.promise;
        refusing.on = calls !== 1;
      },
    );
    const due = await screen.findByLabelText(/^Due$/);
    type(due, "2026-10-15");
    fireEvent.click(screen.getByRole("switch", { name: /All day/ }));
    await act(async () => out.resolve());
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() =>
      expect(said()).toEqual([expect.stringContaining("“All day” not saved.")]),
    );
    expect(due).not.toHaveAttribute("aria-invalid");
  });

  test("dates: the time a whole day would get, typed over another one, is a time like any other", async () => {
    await openRefusing({ ...DATED, startAt: null, allDay: false });
    const time = await screen.findByLabelText(/Time of Due/);
    expect(time).not.toHaveValue("09:00");
    await edit(time, "09:00");
    expect(line()).toHaveTextContent("Due not saved.");
    expect(time).toHaveValue("09:00");
  });

  test("dates: a time refused is said again after All day goes on and off over it", async () => {
    const { api } = await openRefusing({
      ...DATED,
      startAt: null,
      allDay: false,
    });
    await edit(await screen.findByLabelText(/Time of Due/), "10:00");
    const allDay = screen.getByRole("switch", { name: /All day/ });
    fireEvent.click(allDay);
    await waitFor(() =>
      expect(said()).toEqual([expect.stringContaining("“All day” not saved.")]),
    );
    fireEvent.click(allDay);
    await waitFor(() => expect(patches(api)).toHaveLength(3));
    await waitFor(() =>
      expect(said()).toEqual([expect.stringContaining("Due not saved.")]),
    );
    const time = screen.getByLabelText(/Time of Due/);
    expect(time).toHaveValue("10:00");
    expect(time).toHaveAttribute("aria-invalid", "true");
    await leave(/Time of Due/);
    expect(patches(api)).toHaveLength(3);
  });

  test("dates: a failure says nothing of a date already sent again", async () => {
    const out = [deferred<void>(), deferred<void>()];
    let calls = 0;
    const { api } = await openRefusing(DATED, () => out[calls++]?.promise);
    const due = await screen.findByLabelText(/^Due$/);
    type(due, "2026-10-15");
    type(due, "2026-10-16");
    await act(async () => out[0]?.resolve());
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    await act(async () => {});
    expect(line()).toBeNull();
    await act(async () => out[1]?.resolve());
    await waitFor(() => expect(line()).toHaveTextContent("Due not saved."));
  });

  test("dates: one saved before follows someone else's change while the next is out", async () => {
    const out = deferred<void>();
    const { api, refusing, change } = await openRefusing(DATED, (call) =>
      "dueAt" in (call.body as object) ? out.promise : undefined,
    );
    refusing.on = false;
    const start = await screen.findByLabelText(/^Start$/);
    const due = screen.getByLabelText(/^Due$/);
    fireEvent.change(start, { target: { value: "2026-10-03" } });
    fireEvent.blur(start);
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    refusing.on = true;
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    fireEvent.blur(due);
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    change({ startAt: "2026-10-05T12:00:00-03:00" });
    await triggerLiveReload();
    expect(start).toHaveValue("2026-10-05");
    await act(async () => out.resolve());
    await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
    expect(start).toHaveValue("2026-10-05");
    expect(due).toHaveAttribute("aria-invalid", "true");
  });

  test("dates: the whole-day switch follows someone else's change when it was not the one that failed", async () => {
    const { change } = await openRefusing(DATED);
    await edit(await screen.findByLabelText(/^Start$/), "2026-10-03");
    change({ allDay: false });
    await triggerLiveReload();
    expect(screen.getByRole("switch", { name: /All day/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  test("dates: a whole-day switch that was saved follows again while a date is being typed", async () => {
    const out = deferred<void>();
    const { api, refusing, change } = await openRefusing(
      DATED,
      () => out.promise,
    );
    refusing.on = false;
    const allDay = await screen.findByRole("switch", { name: /All day/ });
    fireEvent.click(allDay);
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    const due = screen.getByLabelText(/^Due$/);
    fireEvent.change(due, { target: { value: "2026-10-15" } });
    change({ allDay: false });
    await act(async () => out.resolve());
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    await triggerLiveReload();
    expect(allDay).toHaveAttribute("aria-checked", "false");
    change({ ...DATED });
    await triggerLiveReload();
    expect(allDay).toHaveAttribute("aria-checked", "true");
    expect(due).toHaveValue("2026-10-15");
  });

  for (const [name, key] of [
    ["Start", "startAt"],
    ["Due", "dueAt"],
  ] as const)
    test(`dates: ${name} cleared while the save that set it is out stays cleared when only the clear fails`, async () => {
      const set = deferred<void>();
      const { api, refusing } = await openRefusing(
        { ...DATED, [key]: null },
        async (call) => {
          const value = (call.body as Partial<Task>)[key];
          if (value !== null) await set.promise;
          refusing.on = value === null;
        },
      );
      const field = await screen.findByLabelText(new RegExp(`^${name}$`));
      fireEvent.change(field, { target: { value: "2026-10-05" } });
      fireEvent.blur(field);
      await waitFor(() => expect(patches(api)).toHaveLength(1));
      fireEvent.click(
        screen.getByRole("button", { name: new RegExp(`Clear ${name}`) }),
      );
      await act(async () => set.resolve());
      await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
      expect(field).toHaveValue("");
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(patches(api)).toEqual([{ [key]: "2026-10-05" }, { [key]: null }]);
    });

  for (const [name, key, other] of [
    ["Start", "startAt", "dueAt"],
    ["Due", "dueAt", "startAt"],
  ] as const)
    test(`dates: ${name} cleared stays cleared when someone else changes the other date while it goes and it fails`, async () => {
      const out = deferred<void>();
      const { api, change } = await openRefusing(DATED, () => out.promise);
      const field = await screen.findByLabelText(new RegExp(`^${name}$`));
      fireEvent.click(
        screen.getByRole("button", { name: new RegExp(`Clear ${name}`) }),
      );
      await waitFor(() => expect(patches(api)).toEqual([{ [key]: null }]));
      change({ [other]: "2026-10-07T12:00:00-03:00" });
      await triggerLiveReload();
      expect(field).toHaveValue("");
      await act(async () => out.resolve());
      await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
      expect(field).toHaveValue("");
    });

  test("dates: the date that failed, put back while a newer one is out, is sent", async () => {
    const newer = deferred<void>();
    const { api, refusing } = await openRefusing(DATED, async (call) => {
      if ((call.body as Partial<Task>).startAt === "2026-10-05")
        await newer.promise;
    });
    const start = await screen.findByLabelText(/^Start$/);
    await edit(start, "2026-10-03");
    refusing.on = false;
    for (const value of ["2026-10-05", "2026-10-03"]) {
      fireEvent.change(start, { target: { value } });
      fireEvent.blur(start);
    }
    await act(async () => newer.resolve());
    await waitFor(() =>
      expect(patches(api)).toEqual([
        { startAt: "2026-10-03" },
        { startAt: "2026-10-05" },
        { startAt: "2026-10-03" },
      ]),
    );
    expect(start).toHaveValue("2026-10-03");
  });

  for (const [name, doneAt] of [
    ["an open task", null],
    ["a task already done", "2026-10-01T10:00:00.000Z"],
  ] as const)
    test(`status: Try again on ${name} completes the occurrence it was picked on, not the one the task is on by then`, async () => {
      const { api, refusing, change } = await openRefusing({
        ...DATED,
        ...(doneAt && { doneAt, statusId: "8" }),
      });
      const select = await screen.findByRole("combobox", { name: /^Status$/ });
      await waitFor(() => expect(select).toBeEnabled());
      fireEvent.change(select, { target: { value: "9" } });
      await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
      change({ dueAt: "2026-10-11T12:00:00-03:00" });
      await triggerLiveReload();
      refusing.on = false;
      await press(AGAIN);
      await waitFor(() => expect(patches(api)).toHaveLength(2));
      const sent = { statusId: "9", occurrence: DATED.dueAt };
      expect(patches(api)).toEqual([sent, sent]);
    });

  test("dates: a retry sends the date that failed alone, and the other follows what someone else saved", async () => {
    const { api, refusing, change } = await openRefusing(DATED);
    const start = await screen.findByLabelText(/^Start$/);
    await edit(start, "2026-10-03");
    change({ dueAt: "2026-10-20T12:00:00-03:00" });
    await triggerLiveReload();
    expect(screen.getByLabelText(/^Due$/)).toHaveValue("2026-10-20");
    expect(start).toHaveValue("2026-10-03");
    fireEvent.focus(start);
    fireEvent.blur(start);
    await act(async () => {});
    expect(patches(api)).toHaveLength(1);
    refusing.on = false;
    await press(AGAIN);
    await waitFor(() => expect(line()).toBeNull());
    expect(patches(api).at(-1)).toEqual({ startAt: "2026-10-03" });
  });

  for (const { label, pick, back, said, sent } of [
    {
      label: /^Status$/,
      pick: "4",
      back: "2",
      said: `Status not saved: Em progresso. ${REFUSED}`,
      sent: { statusId: "4" },
    },
    {
      label: /^Priority$/,
      pick: "3",
      back: "0",
      said: REFUSED,
      sent: { priority: 3 },
    },
  ])
    test(`${label.source}: goes back to the saved value, says what was not saved, and Try again sends it`, async () => {
      const { api, refusing, onClose } = await openRefusing();
      const select = await screen.findByRole("combobox", { name: label });
      await waitFor(() => expect(select).toBeEnabled());
      fireEvent.change(select, { target: { value: pick } });
      await waitFor(() =>
        expect(lines().map(toastText)).toEqual([expect.stringContaining(said)]),
      );
      expect(select).toHaveValue(back);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await act(async () => {});
      expect(onClose).toHaveBeenCalled();

      refusing.on = false;
      await press(AGAIN);
      await waitFor(() => expect(line()).toBeNull());
      expect(patches(api)).toEqual([sent, sent]);
    });

  test("a pick someone else made meanwhile is no longer said to be unsaved, and another pick replaces the line", async () => {
    const { change } = await openRefusing();
    const priority = await screen.findByRole("combobox", {
      name: /^Priority$/,
    });
    fireEvent.change(priority, { target: { value: "3" } });
    await waitFor(() => expect(line()).toBeInTheDocument());
    fireEvent.change(priority, { target: { value: "4" } });
    await waitFor(() => expect(lines()).toHaveLength(1));
    change({ priority: 4 });
    await triggerLiveReload();
    expect(line()).toBeNull();
    // NOTE: settled for good: a later change does not bring the line back.
    change({ priority: 1 });
    await triggerLiveReload();
    expect(line()).toBeNull();
  });

  test("a status someone else set meanwhile is no longer said to be unsaved", async () => {
    const { change } = await openRefusing();
    const select = await screen.findByRole("combobox", { name: /^Status$/ });
    await waitFor(() => expect(select).toBeEnabled());
    fireEvent.change(select, { target: { value: "4" } });
    await waitFor(() => expect(line()).toBeInTheDocument());
    change({ statusId: "4" });
    await triggerLiveReload();
    expect(line()).toBeNull();
  });

  test("another pick that saves drops the line of the one that failed", async () => {
    const { refusing } = await openRefusing();
    const priority = await screen.findByRole("combobox", {
      name: /^Priority$/,
    });
    fireEvent.change(priority, { target: { value: "3" } });
    await waitFor(() => expect(line()).toBeInTheDocument());
    await waitFor(() => expect(priority).toBeEnabled());
    refusing.on = false;
    fireEvent.change(priority, { target: { value: "4" } });
    await waitFor(() => expect(priority).toHaveValue("4"));
    await waitFor(() => expect(line()).toBeNull());
  });

  test("people: the toast says who was not assigned, and Try again sends that one alone", async () => {
    const { api, refusing, change } = await openRefusing();
    fireEvent.click(await screen.findByRole("button", { name: /^Assign$/ }));
    fireEvent.click(await screen.findByRole("option", { name: /Lucas/ }));
    await waitFor(() =>
      expect(said()).toEqual([
        expect.stringContaining(`Lucas Moreira was not assigned. ${REFUSED}`),
      ]),
    );
    change({ assignees: [PEOPLE[1]] as never });
    await triggerLiveReload();
    refusing.on = false;
    await press(AGAIN);
    await waitFor(() => expect(line()).toBeNull());
    expect(patches(api)).toEqual([
      { addAssigneeIds: ["2"] },
      { addAssigneeIds: ["2"] },
    ]);
    expect(
      screen.getByRole("button", { name: "Remove Lúcia Andrade" }),
    ).toBeInTheDocument();
  });

  test("people: two that failed share the field's toast, are sent together, and a closed toast forgets them", async () => {
    const { api, refusing } = await openRefusing({
      assignees: [
        { ...PEOPLE[0], id: "7", handle: "bia", name: "Bia" },
      ] as never,
    });
    fireEvent.click(await screen.findByRole("button", { name: /^Assign$/ }));
    fireEvent.click(await screen.findByRole("option", { name: /Lucas/ }));
    await waitFor(() => expect(lines()).toHaveLength(1));
    fireEvent.click(await screen.findByRole("option", { name: /Lúcia/ }));
    const both = `Lucas Moreira was not assigned. Lúcia Andrade was not assigned. ${REFUSED}`;
    await waitFor(() =>
      expect(said()).toEqual([expect.stringContaining(both)]),
    );
    // NOTE: one that goes in on its own leaves the other to be sent.
    await press(AGAIN);
    await waitFor(() => expect(patches(api)).toHaveLength(3));
    await waitFor(() =>
      expect(said()).toEqual([expect.stringContaining(both)]),
    );
    refusing.on = false;
    fireEvent.click(await screen.findByRole("option", { name: /Lucas/ }));
    await waitFor(() =>
      expect(line()).not.toHaveTextContent("Lucas Moreira was not assigned."),
    );
    expect(line()).toHaveTextContent("Lúcia Andrade was not assigned.");
    await press("Dismiss");
    refusing.on = true;
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Bia", hidden: true }),
    );
    await waitFor(() => expect(line()).toHaveTextContent("was not removed."));
    expect(line()).not.toHaveTextContent("Lúcia Andrade was not assigned.");
    refusing.on = false;
    await press(AGAIN);
    await waitFor(() => expect(line()).toBeNull());
    expect(patches(api)).toEqual([
      { addAssigneeIds: ["2"] },
      { addAssigneeIds: ["3"] },
      { addAssigneeIds: ["2", "3"] },
      { addAssigneeIds: ["2"] },
      { removeAssigneeIds: ["7"] },
      { removeAssigneeIds: ["7"] },
    ]);
  });

  test("labels: a removal that failed keeps the label and says so", async () => {
    await openRefusing({
      labels: [{ id: "5", title: "fiscal", color: null }] as never,
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove fiscal" }),
    );
    await waitFor(() =>
      expect(said()).toEqual([
        expect.stringContaining(`Label “fiscal” was not removed. ${REFUSED}`),
      ]),
    );
    expect(
      screen.getByRole("button", { name: "Remove fiscal" }),
    ).toBeInTheDocument();
  });

  // NOTE: two tasks, each refusing until told otherwise, the first one's saves held.
  async function openTwo() {
    const tasks: Record<string, Task> = {
      "1": makeTask({ id: "1", title: "A primeira" }),
      "2": makeTask({ id: "2", title: "A segunda" }),
    };
    const refusing = { on: true };
    const held: Record<string, Promise<void> | undefined> = {};
    const idOf = (call: FakeCall) => call.path.split("/").at(-1) as string;
    const opened = await open(tasks["1"] as Task, {
      "GET /api/v1/tasks/:id": (call) => tasks[idOf(call)],
      "PATCH /api/v1/tasks/:id": async (call) => {
        const refused = refusing.on;
        await held[idOf(call)];
        if (refused) return reply(422, { error: REFUSED });
        const next = { ...tasks[idOf(call)], ...(call.body as object) } as Task;
        tasks[idOf(call)] = next;
        return next;
      },
    });
    const writes = () =>
      opened.api.calls
        .filter((c) => c.method === "PATCH")
        .map((c) => [idOf(c), c.body]);
    const priority = () =>
      screen.findByRole("combobox", { name: /^Priority$/ });
    return { ...opened, refusing, held, writes, priority };
  }

  for (const [where, leave] of [
    ["closed", async () => closePanel()],
    ["on another task", async () => showTask("2")],
  ] as const)
    test(`a pick that fails, or is tried again, with the panel ${where} is of the task it was made on`, async () => {
      const { refusing, held, writes, priority } = await openTwo();
      const gate = deferred<void>();
      held["1"] = gate.promise;
      fireEvent.change(await priority(), { target: { value: "3" } });
      await act(leave);
      await act(async () => gate.resolve());
      await waitFor(() => expect(line()).toHaveTextContent(REFUSED));
      expect(line()).toHaveTextContent("#1 · Priority not saved: High.");
      refusing.on = false;
      await press(AGAIN);
      await waitFor(() =>
        expect(writes()).toEqual([
          ["1", { priority: 3 }],
          ["1", { priority: 3 }],
        ]),
      );
      await act(async () => {});
      expect(line()).toBeNull();
      if (where === "on another task")
        expect(await priority()).toHaveValue("0");
    });

  test("a slow save of one task neither closes nor changes the toast of the same field on another", async () => {
    const { refusing, held, writes, priority } = await openTwo();
    const gate = deferred<void>();
    held["1"] = gate.promise;
    refusing.on = false;
    fireEvent.change(await priority(), { target: { value: "3" } });
    await waitFor(() => expect(writes()).toHaveLength(1));
    await act(async () => showTask("2"));
    await screen.findByDisplayValue("A segunda");
    refusing.on = true;
    fireEvent.change(await priority(), { target: { value: "4" } });
    await waitFor(() => expect(line()).toHaveTextContent("#2 · "));
    await act(async () => gate.resolve());
    await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    expect(said()).toEqual([expect.stringContaining("#2 · ")]);
  });

  for (const where of ["open", "closed"] as const)
    test(`signing out with the panel ${where} takes the toast along: it would act as whoever comes next`, async () => {
      const { priority } = await openTwo();
      fireEvent.change(await priority(), { target: { value: "3" } });
      await waitFor(() => expect(lines()).toHaveLength(1));
      if (where === "closed") {
        await act(async () => closePanel());
        expect(
          screen.queryByRole("combobox", { name: /^Priority$/ }),
        ).toBeNull();
        expect(lines()).toHaveLength(1);
      }
      try {
        await act(async () => setOfflineUser("9"));
        expect(line()).toBeNull();
      } finally {
        await setOfflineUser(null);
      }
    });

  test("a text dropped while its save was out, and refused after, is told with nothing to try again", async () => {
    const { refusing, held } = await openTwo();
    const gate = deferred<void>();
    held["1"] = gate.promise;
    const title = await screen.findByRole("textbox", { name: /^Title$/ });
    fireEvent.change(title, { target: { value: "Outro" } });
    fireEvent.blur(title);
    await act(async () => showTask("2"));
    await screen.findByDisplayValue("A segunda");
    // NOTE: back on the task: the field is another visit's.
    await act(async () => showTask("1"));
    await screen.findByDisplayValue("A primeira");
    await act(async () => gate.resolve());
    expect(await screen.findByText(REFUSED)).toBeInTheDocument();
    expect(line()).toBeNull();
    expect(refusing.on).toBe(true);
    expect(screen.getByDisplayValue("A primeira")).toBeInTheDocument();
  });
});

// NOTE: fazer-ai/projects#1366 (Codex r6 on #1359). Which id a failed read asked for goes with the error
// the screen took: the late answer of a task the panel left is not one of the task it shows.
test("a late 404 of the task the panel left does not bring back the one that was deleted", async () => {
  const late = deferred<ReturnType<typeof reply>>();
  let deleted = false;
  await open(makeTask({ id: "1" }), {
    "GET /api/v1/tasks/:id": (call) => {
      if (call.path.endsWith("/1")) return late.promise;
      return deleted
        ? reply(404, { error: "Task not found" })
        : makeTask({ id: "2", title: "A segunda" });
    },
  });
  await act(async () => showTask("2"));
  await screen.findByDisplayValue("A segunda");
  deleted = true;
  await triggerLiveReload();
  expect(await screen.findByText("Task not found")).toBeInTheDocument();
  await act(async () => late.resolve(reply(404, { error: "Task not found" })));
  await act(async () => redrawPanel());
  expect(screen.getByText("Task not found")).toBeInTheDocument();
  expect(screen.queryByDisplayValue("A segunda")).toBeNull();
});

// NOTE: fazer-ai/projects#738, Codex r8 on #827. The panel moved to another task shows that task's
// reminders, once: the section's key is its own, never the description's, which is also the task id.
test("moving the panel to another task leaves one Reminders section, the new task's", async () => {
  const reminderOf = (taskId: string, handle: string) => ({
    id: `r${taskId}`,
    taskId,
    user: { id: taskId, handle, name: handle },
    kind: "RELATIVE",
    remindAt: null,
    relativeTo: "DUE",
    relativeSeconds: -3600,
    nextFireAt: null,
    createdById: "1",
    createdAt: "2026-10-15T10:00:00.000Z",
  });
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({
      overdue: 0,
      today: 0,
      inProgress: 0,
      upcoming: 0,
    }),
    "GET /api/v1/tasks/:id/reminders": (call) =>
      call.path.includes("/tasks/2/")
        ? { data: [reminderOf("2", "bia")] }
        : { data: [reminderOf("1", "ana")] },
    "GET /api/v1/tasks/:id": (call) =>
      call.path.endsWith("/2")
        ? makeTask({ id: "2", title: "Tarefa B" })
        : makeTask({ id: "1", title: "Tarefa A" }),
    "GET /api/v1/statuses": () => ({ data: STATUSES }),
    "GET /api/v1/labels": () => ({ data: [] }),
    "GET /api/v1/people": () => ({ data: [], total: 0, limit: 8, offset: 0 }),
  });
  restore = api.restore;
  const controller: ModalController<void> = {
    isOpen: true,
    payload: undefined,
    open: () => {},
    close: () => {},
  };
  function Harness({ id }: { id: string }) {
    return (
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={null} pace={UNPACED}>
                <Modal modal={controller} variant="side" title="Task">
                  <TaskPanelBody taskId={id} />
                </Modal>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>
    );
  }
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  const { rerender } = render(<Harness id="1" />);
  expect(await screen.findByText(/Remind ana/)).toBeInTheDocument();
  rerender(<Harness id="2" />);
  expect(await screen.findByText(/Remind bia/)).toBeInTheDocument();
  await act(async () => {});
  expect(document.querySelectorAll("[data-reminders-section]")).toHaveLength(1);
  expect(screen.queryByText(/Remind ana/)).toBeNull();
  console.error = original;
  expect(errors.filter((e) => e.includes("same key"))).toEqual([]);
});

// NOTE: fazer-ai/projects#1337. The panel's column spaces its sections with a gap; the tabs and their
// panel are one section, or that gap lands between the tabs and what they show, on top of the
// panel's own padding.
test("the comment tabs and their panel are one block of the panel's column", async () => {
  await open(makeTask());
  const tablist = await screen.findByRole("tablist", {
    name: "Conversation and history",
  });
  const panel = screen.getByRole("tabpanel", { name: /Comments/ });
  const block = tablist.parentElement;
  expect(block).not.toBeNull();
  expect(panel.parentElement).toBe(block);
  const children = Array.from(block?.children ?? []);
  expect(children.length).toBe(2);
  expect(children[0] === tablist && children[1] === panel).toBe(true);
});
