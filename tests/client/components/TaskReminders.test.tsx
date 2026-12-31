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
import { MemoryRouter } from "react-router";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { useModalController } from "@/client/components/Modal";
import { ToastProvider } from "@/client/components/Toast";
import { TaskReminders } from "@/client/components/tasks/TaskReminders";
import { MeContext } from "@/client/contexts/MeContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import i18n from "@/client/lib/i18n";
import type { Reminder, Task } from "@/client/lib/tasks";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { makeTask } from "../utils/taskFixture";

// NOTE: fazer-ai/projects#738. The task panel lists a task's reminders in words, adds, changes in
// place and removes them, and words each rule the API refuses by its `code`.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const ME = {
  user: { id: "1", handle: "lucas", name: "Lucas" },
} as never;

function reminder(overrides: Partial<Reminder>): Reminder {
  return {
    id: "4",
    taskId: "12",
    user: { id: "1", handle: "lucas", name: "Lucas" },
    kind: "RELATIVE",
    remindAt: null,
    relativeTo: "DUE",
    relativeSeconds: -3600,
    nextFireAt: "2026-12-01T12:00:00.000Z",
    notFiringBecause: null,
    createdById: "1",
    createdAt: "2026-11-17T12:00:00.000Z",
    ...overrides,
  };
}

function Harness({ task }: { task: Task }) {
  const confirm = useModalController<ConfirmPayload>();
  return (
    <>
      <TaskReminders task={task} confirm={confirm} />
      <ConfirmDialog modal={confirm} />
    </>
  );
}

function mount(task: Task) {
  render(
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: ME, timezone: "UTC", refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={fakeSockets().factory}>
              <Harness task={task} />
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

function serve(
  list: Reminder[],
  writes: Partial<
    Record<"POST" | "PATCH" | "DELETE", (call: FakeCall) => unknown>
  > = {},
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/tasks/:id/reminders": () => ({ data: list }),
    "POST /api/v1/tasks/:id/reminders": (call) =>
      writes.POST ? writes.POST(call) : reply(201, reminder({ id: "9" })),
    "PATCH /api/v1/tasks/:id/reminders/:reminderId": (call) =>
      writes.PATCH ? writes.PATCH(call) : reminder({}),
    "DELETE /api/v1/tasks/:id/reminders/:reminderId": (call) =>
      writes.DELETE ? writes.DELETE(call) : { success: true },
    "GET /api/v1/people": (call) => ({
      data:
        call.query.get("kind") === "AGENT"
          ? []
          : [
              {
                id: "2",
                handle: "ana",
                name: "Ana",
                kind: "HUMAN",
                avatarUrl: null,
                owner: null,
              },
            ],
    }),
  });
  restore = api.restore;
  return api;
}

const TASK = makeTask({
  id: "12",
  dueAt: "2026-12-01T13:00:00.000Z",
  startAt: null,
});

describe("TaskReminders", () => {
  test("lists each reminder in words, with when it fires or why it will not", async () => {
    serve([
      reminder({}),
      reminder({
        id: "5",
        relativeTo: "START",
        relativeSeconds: 0,
        nextFireAt: null,
      }),
      reminder({
        id: "6",
        kind: "ABSOLUTE",
        remindAt: "2026-11-15T09:00:00.000Z",
        relativeTo: null,
        relativeSeconds: null,
        nextFireAt: null,
      }),
    ]);
    mount(TASK);
    expect(
      await screen.findByText("Remind Lucas 1 hour before the due date"),
    ).toBeInTheDocument();
    expect(screen.getByText(/^Fires /)).toBeInTheDocument();
    expect(screen.getByText("Remind Lucas at the start")).toBeInTheDocument();
    expect(
      screen.getByText("Will not fire: the task has no start date"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Will not fire: its moment has passed"),
    ).toBeInTheDocument();
  });

  test("a closed task says its reminders will not fire", async () => {
    serve([reminder({ nextFireAt: null })]);
    mount(makeTask({ ...TASK, doneAt: "2026-11-17T10:00:00.000Z" }));
    expect(
      await screen.findByText("Will not fire: the task is closed"),
    ).toBeInTheDocument();
  });

  // NOTE: #828. The panel said the moment had passed about a moment still ahead.
  test("a reminder moved to a later moment of a date already reminded says so", async () => {
    serve([
      reminder({
        relativeSeconds: 0,
        nextFireAt: null,
        notFiringBecause: "already_fired",
      }),
      reminder({ id: "5", nextFireAt: null, notFiringBecause: "past" }),
    ]);
    mount(TASK);
    expect(
      await screen.findByText(
        "Will not fire: this reminder already fired for this date",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText("Will not fire: its moment has passed"),
    ).toHaveLength(1);
  });

  // NOTE: fazer-ai/projects#1659.
  test("while the reminders load, a placeholder stands where the button comes", async () => {
    serve([]);
    mount(TASK);
    const section = screen
      .getByRole("heading", { name: "Reminders" })
      .closest("section") as HTMLElement;
    expect(within(section).getByRole("status")).toHaveTextContent("Loading...");
    const mark = section.querySelector(".animate-pulse");
    expect(mark?.parentElement).toContainElement(
      screen.getByRole("heading", { name: "Reminders" }),
    );
    expect(within(section).queryByRole("button")).toBeNull();
    await within(section).findByRole("button", { name: "Add reminder" });
    expect(section.querySelector(".animate-pulse")).toBeNull();
  });

  test("a task with no reminder is its title and its button, with nothing under them", async () => {
    serve([]);
    mount(TASK);
    const add = await screen.findByRole("button", { name: "Add reminder" });
    await waitFor(() => expect(add).toBeEnabled());
    expect(add.closest("section")?.textContent).toBe("RemindersAdd reminder");
  });

  test("adds a relative reminder from a preset, for the viewer, and the date the task lacks is off", async () => {
    const api = serve([]);
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", { name: /Add reminder/ }),
    );
    const form = screen.getByRole("form", { name: "New reminder" });
    expect(
      within(form).getByRole("radio", { name: /Start date/ }),
    ).toBeDisabled();
    expect(
      within(form).getByText("(set a start date first)"),
    ).toBeInTheDocument();
    fireEvent.click(
      within(form).getByRole("button", { name: "15 minutes before" }),
    );
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({
      relativeTo: "DUE",
      relativeSeconds: -900,
    });
  });

  test("a custom offset after the date is sent as positive seconds", async () => {
    const api = serve([]);
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", { name: /Add reminder/ }),
    );
    const form = screen.getByRole("form", { name: "New reminder" });
    fireEvent.click(within(form).getByRole("button", { name: "Other" }));
    fireEvent.change(within(form).getByLabelText("How long"), {
      target: { value: "2" },
    });
    fireEvent.change(within(form).getByLabelText("Unit"), {
      target: { value: "day" },
    });
    fireEvent.change(within(form).getByLabelText("Before or after"), {
      target: { value: "after" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({
      relativeTo: "DUE",
      relativeSeconds: 172_800,
    });
  });

  test("an absolute moment already past is refused in the form, before asking", async () => {
    const api = serve([]);
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", { name: /Add reminder/ }),
    );
    const form = screen.getByRole("form", { name: "New reminder" });
    fireEvent.click(
      within(form).getByRole("radio", { name: "At a date and time" }),
    );
    fireEvent.change(within(form).getByLabelText("Date"), {
      target: { value: "2020-01-01" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(
      await within(form).findByText("Pick a moment that is still ahead."),
    ).toBeInTheDocument();
    expect(api.writes()).toHaveLength(0);
  });

  test("editing sends only what changed, to the same reminder", async () => {
    const api = serve([reminder({})]);
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Change the reminder for Lucas",
      }),
    );
    const form = screen.getByRole("form", { name: "Change the reminder" });
    fireEvent.click(within(form).getByRole("button", { name: "1 day before" }));
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    const [write] = api.writes();
    expect(write?.method).toBe("PATCH");
    expect(write?.path).toBe("/api/v1/tasks/12/reminders/4");
    expect(write?.body).toEqual({ relativeSeconds: -86_400 });
  });

  test("changing only who is reminded sends only the person", async () => {
    const api = serve([reminder({})]);
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Change the reminder for Lucas",
      }),
    );
    const form = screen.getByRole("form", { name: "Change the reminder" });
    fireEvent.click(within(form).getByRole("button", { name: "Someone else" }));
    fireEvent.click(await screen.findByRole("option", { name: /Ana/ }));
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({ userId: "2" });
  });

  test("an edit of the person keeps a seconds-level offset and a moved list out of the body", async () => {
    let list = [reminder({ relativeSeconds: -3_725 })];
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/reminders": () => ({ data: list }),
      "PATCH /api/v1/tasks/:id/reminders/:reminderId": () => list[0],
      "GET /api/v1/people": (call) => ({
        data:
          call.query.get("kind") === "AGENT"
            ? []
            : [
                {
                  id: "2",
                  handle: "ana",
                  name: "Ana",
                  kind: "HUMAN",
                  avatarUrl: null,
                  owner: null,
                },
              ],
      }),
    });
    restore = api.restore;
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Change the reminder for Lucas",
      }),
    );
    // NOTE: another session moved the offset meanwhile; this edit only changes the person.
    list = [reminder({ relativeSeconds: -60 })];
    const form = screen.getByRole("form", { name: "Change the reminder" });
    fireEvent.click(within(form).getByRole("button", { name: "Someone else" }));
    fireEvent.click(await screen.findByRole("option", { name: /Ana/ }));
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({ userId: "2" });
  });

  test("a retry after an answer that never came goes out under the same key", async () => {
    let posts = 0;
    const api = serve([], {
      POST: () => {
        posts += 1;
        return posts === 1
          ? new Response("", { status: 502 })
          : reply(201, reminder({ id: "9" }));
      },
    });
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", { name: /Add reminder/ }),
    );
    const form = screen.getByRole("form", { name: "New reminder" });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await within(form).findByRole("alert");
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).toBe(
      first?.headers["idempotency-key"],
    );
  });

  test("the reminder being edited removed elsewhere closes the editor", async () => {
    let list = [reminder({}), reminder({ id: "5", relativeSeconds: -900 })];
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/reminders": () => ({ data: list }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME, timezone: "UTC", refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={sockets.factory}>
                <Harness task={TASK} />
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    const edits = await screen.findAllByRole("button", {
      name: "Change the reminder for Lucas",
    });
    fireEvent.click(edits[0] as HTMLElement);
    expect(
      screen.getByRole("form", { name: "Change the reminder" }),
    ).toBeInTheDocument();
    list = [reminder({ id: "5", relativeSeconds: -900 })];
    act(() => sockets.opened[0]?.open());
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "12",
        projectId: "1",
        action: "updated",
        origin: "another-tab-1",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("form")).toBeNull());
    expect(
      await screen.findByText("The reminder you were changing was removed"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add reminder/ })).toBeEnabled();
  });

  test("moving only the anchor leaves a seconds-level offset out of the body", async () => {
    const api = serve([reminder({ relativeSeconds: -3_725 })]);
    mount(makeTask({ ...TASK, startAt: "2026-11-28T13:00:00.000Z" }));
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Change the reminder for Lucas",
      }),
    );
    const form = screen.getByRole("form", { name: "Change the reminder" });
    fireEvent.click(within(form).getByRole("radio", { name: /Start date/ }));
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({ relativeTo: "START" });
  });

  test("a custom offset left empty is refused, not sent as the date itself", async () => {
    const api = serve([]);
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", { name: /Add reminder/ }),
    );
    const form = screen.getByRole("form", { name: "New reminder" });
    fireEvent.click(within(form).getByRole("button", { name: "Other" }));
    fireEvent.change(within(form).getByLabelText("How long"), {
      target: { value: "" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(
      await within(form).findByText(
        "Fill in the date and time, or choose how long before or after the date.",
      ),
    ).toBeInTheDocument();
    expect(api.writes()).toHaveLength(0);
  });

  test("a rule the API refuses is worded inline by its code", async () => {
    serve([], {
      POST: () =>
        reply(422, {
          error:
            "The person reminded must be an active person who can see the task",
          code: "reminder_recipient",
        }),
    });
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", { name: /Add reminder/ }),
    );
    const form = screen.getByRole("form", { name: "New reminder" });
    fireEvent.click(within(form).getByRole("button", { name: "Save" }));
    expect(
      await within(form).findByText(
        "This person cannot get the reminder: they must be active and see the task.",
      ),
    ).toBeInTheDocument();
  });

  test("removing asks first, then deletes", async () => {
    const api = serve([reminder({})]);
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Remove the reminder for Lucas",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(api.writes()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.method).toBe("DELETE");
  });

  test("a removal retried after a lost answer that finds the reminder gone counts as done", async () => {
    let list = [reminder({})];
    let deletes = 0;
    const live = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/reminders": () => ({ data: list }),
      "DELETE /api/v1/tasks/:id/reminders/:reminderId": () => {
        deletes += 1;
        if (deletes === 1) {
          list = [];
          return new Response("", { status: 502 });
        }
        return reply(404, { error: "Reminder not found" });
      },
    });
    restore = live.restore;
    mount(TASK);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Remove the reminder for Lucas",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(deletes).toBe(1));
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByText("Reminder removed")).toBeInTheDocument();
  });

  // NOTE: Gabriel's UX review of #827 ("8. corrige os detalhes"): the person reminded reads by
  // display name, as in the activity feed, and a fixed date does not say again when it fires.
  const DETAILS = [
    reminder({ user: { id: "2", handle: "ana", name: "Ana Alves" } }),
    reminder({
      id: "5",
      user: { id: "3", handle: "bruno", name: "  " },
      kind: "ABSOLUTE",
      remindAt: "2026-12-03T12:00:00.000Z",
      relativeTo: null,
      relativeSeconds: null,
      nextFireAt: "2026-12-03T12:00:00.000Z",
    }),
    reminder({
      id: "6",
      user: { id: "4", handle: "carla", name: null },
      kind: "ABSOLUTE",
      remindAt: "2026-11-15T09:00:00.000Z",
      relativeTo: null,
      relativeSeconds: null,
      nextFireAt: null,
    }),
  ];

  const lineOf = (id: string) => {
    const row = document.querySelector(`[data-reminder-id="${id}"]`);
    if (!(row instanceof HTMLElement)) throw new Error(`no row ${id}`);
    return row;
  };

  test("a reminder names its person by display name, and only a relative one says when it fires", async () => {
    serve(DETAILS);
    mount(TASK);
    expect(
      await screen.findByText("Remind Ana Alves 1 hour before the due date"),
    ).toBeInTheDocument();
    expect(within(lineOf("4")).getByText(/^Fires /)).toBeInTheDocument();
    expect(
      within(lineOf("5")).getByText(/^Remind @bruno /),
    ).toBeInTheDocument();
    expect(within(lineOf("5")).queryByText(/^Fires /)).toBeNull();
    expect(
      within(lineOf("6")).getByText(/^Remind @carla /),
    ).toBeInTheDocument();
    expect(
      within(lineOf("6")).getByText("Will not fire: its moment has passed"),
    ).toBeInTheDocument();
  });

  test("the same in Portuguese", async () => {
    const original = i18n.language;
    await i18n.changeLanguage("pt-BR");
    try {
      serve(DETAILS);
      mount(TASK);
      expect(
        await screen.findByText(/^Lembrar Ana Alves /),
      ).toBeInTheDocument();
      expect(within(lineOf("4")).getByText(/^Dispara /)).toBeInTheDocument();
      expect(
        within(lineOf("5")).getByText(/^Lembrar @bruno /),
      ).toBeInTheDocument();
      expect(within(lineOf("5")).queryByText(/^Dispara /)).toBeNull();
      expect(
        within(lineOf("6")).getByText(/^Não vai disparar/),
      ).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage(original);
    }
  });

  test("the list reads again once the moment it shows has passed", async () => {
    let reads = 0;
    const soon = new Date(Date.now() + 200).toISOString();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/reminders": () => {
        reads += 1;
        return {
          data: [reminder({ nextFireAt: reads === 1 ? soon : null })],
        };
      },
    });
    restore = api.restore;
    mount(TASK);
    expect(await screen.findByText(/^Fires /)).toBeInTheDocument();
    expect(
      await screen.findByText(
        "Will not fire: its moment has passed",
        {},
        { timeout: 3000 },
      ),
    ).toBeInTheDocument();
    expect(reads).toBe(2);
  });

  // NOTE: #828. The reread that found the same moment, or failed, was the last one.
  for (const [what, second] of [
    [
      "still holds the passed moment (the server's clock is behind)",
      (soon: string) => ({ data: [reminder({ nextFireAt: soon })] }),
    ],
    ["fails", () => reply(503, { error: "Service unavailable" })],
  ] as const) {
    test(`a reread that ${what} is followed by another one`, async () => {
      let reads = 0;
      const soon = new Date().toISOString();
      const api = installFakeApi({
        "GET /api/v1/views/counts": () => ({}),
        "GET /api/v1/tasks/:id/reminders": () => {
          reads += 1;
          if (reads === 2) return second(soon);
          return {
            data: [reminder({ nextFireAt: reads === 1 ? soon : null })],
          };
        },
      });
      restore = api.restore;
      mount(TASK);
      expect(await screen.findByText(/^Fires /)).toBeInTheDocument();
      expect(
        await screen.findByText(
          "Will not fire: its moment has passed",
          {},
          { timeout: 4000 },
        ),
      ).toBeInTheDocument();
      expect(reads).toBe(3);
    });
  }

  // NOTE: asked again inside the limiter's window, the server refuses again, and each refusal warns
  // the person and holds every other view for longer.
  test("a reread refused by the rate limit is asked again only after its window", async () => {
    const reads: number[] = [];
    const soon = new Date().toISOString();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/reminders": () => {
        reads.push(performance.now());
        if (reads.length === 2)
          return Response.json(
            { error: "Too many requests" },
            { status: 429, headers: { "RateLimit-Reset": "2" } },
          );
        return {
          data: [reminder({ nextFireAt: reads.length === 1 ? soon : null })],
        };
      },
    });
    restore = api.restore;
    mount(TASK);
    expect(
      await screen.findByText(
        "Will not fire: its moment has passed",
        {},
        { timeout: 4500 },
      ),
    ).toBeInTheDocument();
    expect(reads).toHaveLength(3);
    expect((reads[2] as number) - (reads[1] as number)).toBeGreaterThan(1900);
  });

  test("at 20 reminders the add is off, and says why", async () => {
    serve(
      Array.from({ length: 20 }, (_, i) => reminder({ id: String(i + 1) })),
    );
    mount(TASK);
    expect(
      await screen.findByText(
        "This task already has 20 reminders, the most it can have.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add reminder/ })).toBeDisabled();
  });
});
