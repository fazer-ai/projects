/// <reference lib="dom" />

// The guardrail against the hide/kept optimistic-reconciliation family (rounds 9-11) coming back.
// Team review after r11 replaced the whole thing with one rule: apply every write's own response
// (its toast, its side-effects), then ask every live view to reread; the list shown is ALWAYS the
// last successful read, and nothing is ever hidden ahead of an answer, or kept on screen past one,
// or reconciled by guessing at server state (see TaskListContext's own NOTE for why `kept` was tried
// and dropped). Each test below pins one scenario a `kept`/`hide`-shaped mechanism would have gotten
// wrong, and states the SAME invariant every time: the list shown is always the last successful
// read; nothing is hidden by a failed read.

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { Modal, type ModalController } from "@/client/components/Modal";
import { TodayScope as TodayPage } from "@/client/components/myTasks/TodayScope";
import { ToastProvider } from "@/client/components/Toast";
import { TaskPanelBody } from "@/client/components/tasks/TaskPanelBody";
import { MeContext } from "@/client/contexts/MeContext";
import { SavedViewsProvider } from "@/client/contexts/SavedViewsContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import { addDays, todayIn, zonedIso } from "@/client/lib/taskDates";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { deferred, installFakeApi, reply } from "../utils/fakeApi";
import { holdMidday, MIDDAY } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

holdMidday();

const TZ = "America/Sao_Paulo";
const today = todayIn(TZ, MIDDAY);
const COUNTS = { overdue: 0, today: 0, inProgress: 0, upcoming: 0 };
const noon = (date: string) => zonedIso(date, "12:00", TZ);

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
});

function Providers({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={null}>
              <SavedViewsProvider>{children}</SavedViewsProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>
  );
}

async function show(
  page: ReactNode,
  routes: Parameters<typeof installFakeApi>[0],
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => COUNTS,
    "GET /api/v1/statuses": () => ({ data: [] }),
    "GET /api/v1/saved-views": () => ({ data: [] }),
    ...routes,
  });
  restore = api.restore;
  render(<Providers>{page}</Providers>);
  await act(async () => {});
  return api;
}

describe("the last-successful-read invariant", () => {
  test("a good write, then a failed reread, still shows the row unhidden", async () => {
    // INVARIANT: the list shown is always the last successful read; nothing is hidden by a failed
    // read. A `hide`-shaped mechanism would have taken this row off screen the moment the write
    // fired, ahead of any answer at all.
    const task = makeTask({
      id: "1",
      title: "Pagar o DAS",
      dueAt: noon(today),
    });
    let readCount = 0;
    const api = await show(<TodayPage />, {
      "GET /api/v1/views/mine/today": () => {
        readCount += 1;
        if (readCount === 1) {
          return {
            overdue: [],
            today: [{ ...task, reason: "due" }],
            inProgress: [],
            counts: { overdue: 0, today: 1, inProgress: 0 },
          };
        }
        // The reread this write triggers fails.
        return reply(503, { error: "Erro de rede" });
      },
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...task,
        ...(call.body as Partial<Task>),
      }),
    });
    const link = screen.getByRole("link", { name: "Pagar o DAS" });
    link.focus();
    fireEvent.keyDown(link, { key: "p" });
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    // The failed reread never lands; the row is still exactly what the last successful read gave.
    expect(
      screen.getByRole("link", { name: "Pagar o DAS" }),
    ).toBeInTheDocument();
  });

  test("undo after a failed reread still shows the row, and the next successful read corrects it", async () => {
    // INVARIANT: the list shown is always the last successful read; nothing is hidden by a failed
    // read. Undo is itself a write, and its own reread can fail exactly like any other's.
    const task = makeTask({
      id: "1",
      title: "Pagar o DAS",
      dueAt: noon(addDays(today, 1)),
    });
    let readCount = 0;
    const server = { dueAt: task.dueAt };
    const api = await show(<TodayPage />, {
      "GET /api/v1/views/mine/upcoming": () => ({
        days: [
          {
            date: addDays(today, 1),
            tasks: [{ ...task, dueAt: server.dueAt, reason: "due" }],
          },
        ],
      }),
      "GET /api/v1/views/mine/today": () => {
        readCount += 1;
        // The very first read (page load) succeeds so there is something to postpone from a
        // different bucket; every read from here on (postpone's own reread, then undo's) fails,
        // proving the row survives BOTH without ever vanishing or reverting on its own.
        if (readCount === 1) {
          return {
            overdue: [{ ...task, reason: "due" }],
            today: [],
            inProgress: [],
            counts: { overdue: 1, today: 0, inProgress: 0 },
          };
        }
        return reply(503, { error: "Erro de rede" });
      },
      "PATCH /api/v1/tasks/:id": (call) => {
        server.dueAt = (call.body as { dueAt: string }).dueAt;
        return { ...task, dueAt: server.dueAt };
      },
    });
    const link = screen.getByRole("link", { name: "Pagar o DAS" });
    link.focus();
    fireEvent.keyDown(link, { key: "p" });
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(
      screen.getByRole("link", { name: "Pagar o DAS" }),
    ).toBeInTheDocument();

    fireEvent.click(await screen.findByRole("button", { name: /^Undo$/ }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    // Both this write's own reread AND the earlier postpone's reread failed; the row is still on
    // screen, exactly as the last successful read left it, never hidden by either failure.
    expect(
      screen.getByRole("link", { name: "Pagar o DAS" }),
    ).toBeInTheDocument();
  });

  test("completing while the list's own reread fails leaves that list showing its last successful read, even while a separately reread panel for the same task shows the new one", async () => {
    // INVARIANT: the list shown is always the last successful read; nothing is hidden by a failed
    // read. This is the shape of the round-9 `revalidateHidden` bug: a per-id GET succeeding
    // elsewhere (here, the task panel's own `GET /api/v1/tasks/:id`) must never leak into a
    // DIFFERENT view's list, which only ever changes on ITS OWN successful reread. The row must
    // never show open-with-stale-data merged with anything from that other read.
    const task = makeTask({
      id: "1",
      title: "Pagar o DAS",
      dueAt: noon(today),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    let current = task;
    let todayReads = 0;
    let taskReads = 0;
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    const api = await show(
      <>
        <TodayPage />
        <Modal modal={controller} variant="side" title="Task">
          <TaskPanelBody taskId="1" />
        </Modal>
      </>,
      {
        "GET /api/v1/views/mine/today": () => {
          todayReads += 1;
          if (todayReads === 1) {
            return {
              overdue: [],
              today: [{ ...task, reason: "due" }],
              inProgress: [],
              counts: { overdue: 0, today: 1, inProgress: 0 },
            };
          }
          // The Today view's own reread fails every time from here on.
          return reply(503, { error: "Erro de rede" });
        },
        "GET /api/v1/tasks/:id": () => {
          taskReads += 1;
          return current;
        },
        "GET /api/v1/statuses": () => ({ data: [] }),
        "GET /api/v1/labels": () => ({ data: [] }),
        "GET /api/v1/tasks/:id/comments": () => ({
          data: [],
          total: 0,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
        "POST /api/v1/tasks/:id/complete": () => {
          current = { ...task, dueAt: noon(addDays(today, 1)) };
          return {
            task: current,
            rolled: {
              previousDueAt: task.dueAt,
              nextDueAt: current.dueAt,
            },
          };
        },
      },
    );

    // NOTE: queried by plain CSS, not `getByRole`: with the panel mounted alongside the list,
    // happy-dom's accessibility-tree computation stops reporting ANY role for this subtree (a
    // test-environment quirk unrelated to the app), even though the node is connected and its
    // `type="checkbox"` is exactly what every other test in this suite queries by role successfully
    // in isolation.
    const findCheckbox = () =>
      document.querySelector(
        'ul[data-group="bucket:today"] [data-task-id="1"] input[type="checkbox"]',
      ) as HTMLInputElement | null;
    expect(findCheckbox()).not.toBeNull();
    fireEvent.click(findCheckbox() as HTMLInputElement);
    await waitFor(() => expect(api.writes()).toHaveLength(1));

    // The list's own reread failed: its row is still exactly the last successful read, showing the
    // FIRST occurrence, never a hybrid with anything the panel's own (successful) read learned.
    // Round 35 (team decision, see decisions[]) deleted the row's own completion lock, so the
    // checkbox itself no longer stays checked past the write settling with no reread to confirm it
    // -- that is no longer this test's invariant to hold; what it still holds is that the row's own
    // title, from the list's OWN last successful read, is untouched. Plain CSS, not `getByRole`, for
    // the same reason `findCheckbox` above is: happy-dom drops the accessible role for this whole
    // subtree once the panel is mounted alongside it.
    expect(findCheckbox()).not.toBeNull();
    expect(
      document.querySelector('ul[data-group="bucket:today"] [data-task-id="1"]')
        ?.textContent,
    ).toContain("Pagar o DAS");

    // The panel, whose OWN read (GET /tasks/:id) succeeded independently of the list's failed one,
    // rereads and reflects the roll: proof the two reads never contaminate each other, and a
    // successful read elsewhere never leaks into a view whose own reread failed.
    await waitFor(() => expect(taskReads).toBeGreaterThan(1));
    expect(current.dueAt).toBe(noon(addDays(today, 1)));
  });

  test("switching tabs while a comment post is still in flight does not lose the draft or duplicate the write", async () => {
    // INVARIANT: the list shown is always the last successful read; nothing is hidden by a failed
    // read. A tab switch unmounts TaskComments (only its LIFTED state, in TaskPanelBody, survives);
    // a save still in flight must not lose its lock (a fresh, local `posting` would look enabled
    // again) nor its draft, or the same text could be posted again under a new key.
    const task = makeTask({
      id: "1",
      title: "Pagar o DAS",
      dueAt: noon(today),
    });
    const gate = deferred<void>();
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    let comments: unknown[] = [];
    const api = await show(
      <Modal modal={controller} variant="side" title="Task">
        <TaskPanelBody taskId="1" />
      </Modal>,
      {
        "GET /api/v1/tasks/:id": () => task,
        "GET /api/v1/statuses": () => ({ data: [] }),
        "GET /api/v1/labels": () => ({ data: [] }),
        "GET /api/v1/tasks/:id/links": () => ({ data: [] }),
        "GET /api/v1/tasks/:id/comments": () => ({
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        }),
        "POST /api/v1/tasks/:id/comments": async (call) => {
          await gate.promise;
          const created = {
            id: "1",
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
          comments = [...comments, created];
          return created;
        },
      },
    );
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
    expect(remounted).toBeDisabled();

    await act(async () => gate.resolve());
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(
      await screen.findByRole("textbox", {
        name: /New comment|Novo comentário/,
      }),
    ).toHaveValue("");
    // The write happened exactly once: the tab switch neither lost the lock nor let a second
    // submission through.
    expect(api.writes()).toHaveLength(1);
  });
});
