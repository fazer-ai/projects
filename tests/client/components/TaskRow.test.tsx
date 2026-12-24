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
import { type ReactNode, useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { TaskListProvider } from "@/client/components/tasks/TaskListContext";
import { type RowTask, TaskRow } from "@/client/components/tasks/TaskRow";
import { useTaskActions } from "@/client/components/tasks/useTaskActions";
import { MeContext } from "@/client/contexts/MeContext";
import {
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import {
  resetOfflineQueueForTests,
  resolveTemporaryIdForTests,
} from "@/client/lib/offlineQueue";
import { addDays, todayIn, zonedIso } from "@/client/lib/taskDates";
import {
  patchFields,
  resetTaskMutationsForTests,
} from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { leakedAbsolutes } from "../utils/containment";
import { deferred, installFakeApi, reply } from "../utils/fakeApi";
import { holdMidday, MIDDAY } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

holdMidday();

const TZ = "America/Sao_Paulo";
const today = todayIn(TZ, MIDDAY);

function Providers({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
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

// NOTE: the smallest list the rows need, doing what the board's group list does with them: a
// `relative` list, so the rows' absolutely placed pieces (their `sr-only` labels) are clipped inside
// it (#108).
function RowList({
  tasks,
  label,
}: {
  tasks: readonly RowTask[];
  label: string;
}) {
  return (
    <ul
      aria-label={label}
      className="relative overflow-hidden rounded-xl border border-border bg-bg-secondary"
    >
      {tasks.map((task) => (
        <TaskRow key={task.id} task={task} showProject />
      ))}
    </ul>
  );
}

// NOTE: the list a view would show: what the fake server holds, reread whenever a write asks every
// live view to (the same `invalidate` the real pages answer).
function View({ server }: { server: { tasks: Task[] } }) {
  const [tasks, setTasks] = useState(server.tasks);
  useTasksLive(async () => setTasks([...server.tasks]));
  return <RowList tasks={tasks} label="Today" />;
}

const COUNTS = { overdue: 0, today: 0, inProgress: 0, upcoming: 0 };

async function setup(
  tasks: Task[],
  routes: Parameters<typeof installFakeApi>[0],
) {
  const server = { tasks };
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => COUNTS,
    ...routes,
  });
  render(
    <Providers>
      <View server={server} />
    </Providers>,
  );
  // NOTE: the counters' first read, settled inside act.
  await act(async () => {});
  return { server, api };
}

// NOTE: `useTaskActions` outside any `<TaskListProvider>` (the task panel, in the real app) falls
// back to the DETACHED list state (only `openMove` is a no-op there; `complete`/`reopen` never
// touched a list's own state to begin with). Used to reproduce the round 2 review finding without a
// full panel: a completion from here must still be reflected correctly by a list rendered in a
// SEPARATE `<TaskListProvider>`.
function DetachedComplete({ task }: { task: Task }) {
  const actions = useTaskActions();
  return (
    <button type="button" onClick={() => void actions.complete(task)}>
      Complete elsewhere
    </button>
  );
}

// NOTE: bypasses the SetDateButton popover (which closes itself on every pick, round 23 review
// only needs `useTaskActions.setDueDate`/`changeDates`'s own write ordering, not the popover's
// open/close mechanics) to drive two successive date picks directly, the same "outside the row"
// shape `DetachedComplete` above uses for `complete()`.
function DetachedSetDate({ task }: { task: Task }) {
  const actions = useTaskActions();
  return (
    <>
      <button
        type="button"
        onClick={() => void actions.setDueDate(task, "today", "hoje")}
      >
        set today
      </button>
      <button
        type="button"
        onClick={() => void actions.setDueDate(task, "tomorrow", "amanhã")}
      >
        set tomorrow
      </button>
    </>
  );
}

// NOTE: round 27 review: `complete` and `setDueDate`/`changeDates` are both issued from this SAME
// hook instance for a given task, but only date changes shared a queue with each OTHER before this
// round; `complete` reached the server on its own, with nothing stopping it from racing a pending
// date change the same way `TaskPanelBody`'s Complete button could before round 25.
function DetachedCompleteAndSetDate({ task }: { task: Task }) {
  const actions = useTaskActions();
  return (
    <>
      <button
        type="button"
        onClick={() => void actions.setDueDate(task, "today", "hoje")}
      >
        set today
      </button>
      <button type="button" onClick={() => void actions.complete(task)}>
        complete
      </button>
    </>
  );
}

// NOTE: round 29 review: `TaskRow`'s checkbox and the same task's open `TaskPanelBody`'s Complete
// button each hold their OWN `useTaskActions()` instance, exactly like a row and its open panel do
// in the real app (the row stays mounted behind the panel by design). Two separate hook instances
// here reproduce that shape without needing the whole panel.
function TwoCallersComplete({ task }: { task: Task }) {
  const row = useTaskActions();
  const panel = useTaskActions();
  return (
    <>
      <button type="button" onClick={() => void row.complete(task)}>
        row complete
      </button>
      <button type="button" onClick={() => void panel.complete(task)}>
        panel complete
      </button>
    </>
  );
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

function row(title: string): HTMLElement {
  const link = screen.getByRole("link", { name: title });
  const li = link.closest("li");
  if (!li) throw new Error(`no row for ${title}`);
  return li;
}

let restore: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
});

// NOTE: happy-dom lays nothing out, so a test that needs the metadata strip to overflow gives it a
// width and a need computed from what it currently draws.
function measureStrip(
  width: number | (() => number),
  need: (meta: HTMLElement) => number,
  rowWidth: () => number = () => 0,
) {
  const scroll = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollWidth",
  );
  const client = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute("data-row-meta") ? need(this) : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.tagName === "LI") return rowWidth();
      if (!this.hasAttribute("data-row-meta")) return 0;
      return typeof width === "number" ? width : width();
    },
  });
  return () => {
    // NOTE: happy-dom defines both on Element.prototype, so the override on HTMLElement is
    // simply removed when there was none there before.
    for (const [name, original] of [
      ["scrollWidth", scroll],
      ["clientWidth", client],
    ] as const) {
      if (original)
        Object.defineProperty(HTMLElement.prototype, name, original);
      else Reflect.deleteProperty(HTMLElement.prototype, name);
    }
  };
}

function drawnLabels(meta: HTMLElement): number {
  return meta.querySelectorAll("[data-label]").length;
}

function drawnComments(meta: HTMLElement): boolean {
  const comments = meta.querySelector("[data-comments]");
  return comments !== null && !comments.classList.contains("sr-only");
}

// NOTE: a model of a list row's strip at a given width, for the crowded-row tests: each piece
// takes a fixed width by what it currently draws, and the project link takes what is left, between
// its minimum (40) and its cap (200), never wider than its name (184 by default) plus 16 for its
// icon.
function measureCrowdedRow(width: number, nameWidth = 184, wraps = false) {
  const fixed = (meta: HTMLElement) =>
    (meta.querySelector("[data-tone]")
      ? meta.querySelector("[data-short]")
        ? 60
        : 150
      : 0) +
    (meta.querySelector("[data-priority]")
      ? meta.querySelector("[data-compact]")
        ? 20
        : 70
      : 0) +
    (meta.querySelector("[data-recurring]") ? 20 : 0) +
    100 * drawnLabels(meta) +
    (meta.querySelector("[data-more-labels]") ? 40 : 0) +
    (drawnComments(meta) ? 40 : 0);
  const project = (meta: HTMLElement) =>
    Math.min(200, nameWidth + 16, Math.max(40, width - fixed(meta)));
  const metaOf = (el: HTMLElement) =>
    el.closest("[data-row-meta]") as HTMLElement;
  const unmeasure = measureStrip(width, (meta) => fixed(meta) + project(meta));
  const scroll = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollWidth",
  );
  const client = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute("data-project-name")) return nameWidth;
      return scroll?.get?.call(this) ?? 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute("data-project-name"))
        return project(metaOf(this)) - 16;
      if (this.hasAttribute("data-row-project")) return project(metaOf(this));
      return client?.get?.call(this) ?? 0;
    },
  });
  const computed = window.getComputedStyle;
  window.getComputedStyle = ((el: Element) => {
    const style = computed(el);
    if ((el as HTMLElement).hasAttribute?.("data-row-meta"))
      return new Proxy(style, {
        get: (target, key) =>
          key === "flexWrap"
            ? wraps
              ? "wrap"
              : "nowrap"
            : Reflect.get(target, key),
      });
    if (!(el as HTMLElement).hasAttribute?.("data-row-project")) return style;
    return new Proxy(style, {
      get: (target, key) =>
        key === "maxWidth" ? "200px" : Reflect.get(target, key),
    });
  }) as typeof window.getComputedStyle;
  return () => {
    window.getComputedStyle = computed;
    unmeasure();
  };
}

// NOTE: the review finding's row: a long date, a recurrence, a priority, comments and a project
// with a long name, no labels.
function crowdedTask(overrides: Partial<Task> = {}) {
  return makeTask({
    id: "7",
    startAt: zonedIso(addDays(today, 1), "09:30", TZ),
    dueAt: zonedIso(addDays(today, 5), "17:45", TZ),
    priority: 4,
    commentsCount: 3,
    recurrence: {
      rrule: "FREQ=WEEKLY",
      shorthand: "weekly",
    } as Task["recurrence"],
    ...overrides,
  });
}

async function crowdedMeta(task: Task): Promise<HTMLElement> {
  const { api } = await setup([task], {});
  restore = api.restore;
  const meta = row("Pagar o DAS").querySelector(
    "[data-row-meta]",
  ) as HTMLElement;
  await new Promise((resolve) => setTimeout(resolve, 30));
  return meta;
}

// NOTE: a press outside an open popover or menu the way a browser runs it: pointerdown (which
// closes it), the browser's own focus move (onto what was pressed when it takes the focus, off to
// the body when it is an empty area), pointerup and click (which is where Radix dismisses a popover).
async function pressOutside(target: HTMLElement, takesFocus: boolean) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  fireEvent.pointerDown(target, { button: 0 });
  act(() => {
    if (takesFocus) target.focus();
    else (document.activeElement as HTMLElement | null)?.blur();
  });
  fireEvent.pointerUp(target, { button: 0 });
  fireEvent.click(target, { button: 0 });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

describe("TaskRow", () => {
  // NOTE: fazer-ai/projects#253, Codex r1 on #354. A delivered row stands for a completion that
  // already happened, while the task is open on its next date: nothing on it may write to the task,
  // so its menu keeps only what reads, and it offers no date to set even when asked to.
  test("a delivered row's menu only opens the task, and it offers no date to set", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
    });
    render(
      <Providers>
        <ul aria-label="Completed">
          <TaskRow
            task={makeTask({ id: "7", title: "Rotina", dueAt: null })}
            delivered
            showSetDate
          />
        </ul>
      </Providers>,
    );
    await act(async () => {});
    expect(
      screen.queryByRole("button", { name: "Set a date for Rotina" }),
    ).toBeNull();
    const menu = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Actions for Rotina"]',
    ) as HTMLButtonElement;
    fireEvent.pointerDown(menu, { button: 0, ctrlKey: false });
    await waitFor(() =>
      expect(
        screen.getByRole("menuitem", { name: /Open/ }),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual([
      expect.stringContaining("Open"),
      // NOTE: fazer-ai/projects#463. Copying the link only reads, so it stays.
      expect.stringMatching(/Copy link|Copiar link/),
    ]);
    expect(api.calls.filter((call) => call.method !== "GET")).toEqual([]);
    api.restore();
  });

  test("a fresh read with the same updatedAt as the snapshot wins: a status that became CANCELED under the task shows closed (fazer-ai/projects#55)", async () => {
    // NOTE: an admin can move a status from TODO to CANCELED without touching any task's own
    // updatedAt, so the next read of a task in it carries the snapshot's updatedAt and a different
    // state. A tie kept the snapshot, and the row read open for good, past every reread.
    const updatedAt = "2026-09-29T12:00:00.000Z";
    const task = makeTask({ updatedAt });
    const server = { tasks: [task] };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "PATCH /api/v1/tasks/:id": () => ({ ...task, priority: 1 }),
    });
    restore = api.restore;
    let reread = async () => {};
    function Reread() {
      const { invalidate } = useTasksLive();
      reread = invalidate;
      return null;
    }
    render(
      <Providers>
        <View server={server} />
        <Reread />
      </Providers>,
    );
    await act(async () => {});
    await act(async () => {
      await patchFields(task.id, { priority: 1 });
    });
    expect(within(row("Pagar o DAS")).getByRole("checkbox")).not.toBeChecked();
    server.tasks = [
      {
        ...task,
        priority: 1,
        isOpen: false,
        status: {
          id: "2",
          workflowId: "1",
          name: "A fazer",
          category: "CANCELED",
          color: "#3b82f6",
        },
      },
    ];
    await act(async () => {
      await reread();
    });
    await waitFor(() =>
      expect(within(row("Pagar o DAS")).getByRole("checkbox")).toBeChecked(),
    );
  });

  test("a list contains its rows' absolutely placed labels instead of leaking them to the scroller around it (fazer-ai/projects#108)", async () => {
    const { api } = await setup(
      [
        makeTask({
          id: "7",
          title: "Relatório",
          assignees: [
            {
              id: "2",
              handle: "ana",
              name: "Ana",
              kind: "HUMAN" as const,
              avatarUrl: null,
            },
          ],
        }),
      ],
      {},
    );
    try {
      const list = screen.getByRole("list", { name: "Today" });
      expect(list.querySelector(".sr-only")).not.toBeNull();
      expect(leakedAbsolutes(list.parentElement as Element)).toEqual([]);
    } finally {
      api.restore();
    }
  });

  // NOTE: fazer-ai/projects#381. The count and its word are one plural sentence, so one comment is
  // read in the singular; the number drawn beside the icon stays out of it.
  for (const [count, said] of [
    [1, "1 comment"],
    [3, "3 comments"],
  ] as const) {
    test(`a row with ${count} comment(s) reads "${said}"`, async () => {
      const task = makeTask({ id: "7", commentsCount: count });
      const { api } = await setup([task], {});
      restore = api.restore;
      const comments = row("Pagar o DAS").querySelector(
        "[data-comments]",
      ) as HTMLElement;
      expect(comments.querySelector(".sr-only")?.textContent).toBe(said);
      const drawn = comments.querySelector('[aria-hidden="true"]:not(svg)');
      expect(drawn?.textContent).toBe(String(count));
    });
  }

  test("shows the title, project, date, assignees, recurrence and priority", async () => {
    const people = ["Ana", "Bia", "Caio", "Duda"].map((name, i) => ({
      id: String(i + 2),
      handle: name.toLowerCase(),
      name,
      kind: "HUMAN" as const,
      avatarUrl: null,
    }));
    const task = makeTask({
      id: "7",
      dueAt: zonedIso(addDays(today, -3), "12:00", TZ),
      priority: 3,
      assignees: people,
      recurrence: {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=1",
        shorthand: "monthly:1",
      } as Task["recurrence"],
      labels: [{ id: "1", title: "fiscal", color: "#ff0000" }],
      commentsCount: 2,
    });
    const { api } = await setup([task], {});
    restore = api.restore;

    const li = row("Pagar o DAS");
    expect(
      within(li).getByRole("link", { name: "Pagar o DAS" }),
    ).toHaveAttribute("href", "/t/7");
    expect(
      within(li).getByRole("link", { name: "Financeiro" }),
    ).toHaveAttribute("href", `/p/${task.projectId}`);
    expect(within(li).getByRole("checkbox")).not.toBeChecked();
    expect(li.querySelector('[data-tone="overdue"]')).not.toBeNull();
    expect(li.querySelector('[data-priority="3"]')).not.toBeNull();
    expect(li.querySelector('[data-recurring="true"]')).not.toBeNull();
    expect(within(li).getByText("+1")).toBeInTheDocument();
    expect(within(li).getByText("fiscal")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#461. The id is in the row's metadata, discreet, as text: it neither
  // links nor renames the row, whose title link is still named by the title alone.
  test("a row shows its task's id as discreet text in its metadata, after the title", async () => {
    const task = makeTask({ id: "412" });
    const { api } = await setup([task], {});
    restore = api.restore;

    const li = row("Pagar o DAS");
    const meta = li.querySelector<HTMLElement>("[data-row-meta]");
    const id = within(li).getByText("#412");
    expect(meta?.contains(id)).toBe(true);
    expect(id).toHaveAttribute("data-row-id");
    expect(id).toHaveClass("text-2xs", "text-text-muted", "tabular-nums");
    expect(id.closest("a, button")).toBeNull();
    expect(
      within(li).getByRole("link", { name: "Pagar o DAS" }),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1361.
  test("a task still waiting to reach the server shows no id, and its number once it has one", async () => {
    const { api } = await setup(
      [makeTask({ id: "offline-abc", title: "Sem rede" })],
      {},
    );
    restore = api.restore;
    const li = row("Sem rede");
    expect(li.querySelector("[data-row-id]")).toBeNull();
    expect(li.textContent).not.toContain("offline-abc");
    act(() => resolveTemporaryIdForTests("offline-abc", "99"));
    expect(within(li).getByText("#99")).toHaveAttribute("data-row-id");
    resetOfflineQueueForTests();
  });

  test("a Kanban card shows its task's id in its metadata too", async () => {
    const task = makeTask({ id: "413" });
    restore = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
    }).restore;
    render(
      <Providers>
        <ul>
          <TaskRow task={task} layout="card" />
        </ul>
      </Providers>,
    );
    await act(async () => {});
    const meta = document.querySelector<HTMLElement>("[data-row-meta]");
    expect(meta && within(meta).getByText("#413")).toHaveAttribute(
      "data-row-id",
    );
  });

  test("the row menu is a plain button until first opened; a pointer opens it, Enter opens it on its first item, Escape gives the focus back", async () => {
    // NOTE: #102. A Radix menu is some twenty elements; mounted with every row, it was a large part
    // of a big list's first render.
    const { api } = await setup(
      [makeTask({ id: "7" }), makeTask({ id: "8", title: "Emitir nota" })],
      {},
    );
    restore = api.restore;
    const button = (title: string) =>
      document.querySelector<HTMLButtonElement>(
        `button[aria-label="Actions for ${title}"]`,
      ) as HTMLButtonElement;
    const first = button("Pagar o DAS");
    expect(first).toHaveAttribute("aria-haspopup", "menu");
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(first.id).toBe("");
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.pointerDown(first, { button: 0, ctrlKey: false });
    await waitFor(() =>
      expect(
        screen.getByRole("menuitem", { name: /Postpone to tomorrow/ }),
      ).toBeInTheDocument(),
    );
    expect(button("Pagar o DAS")).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(button("Pagar o DAS")),
    );

    const second = button("Emitir nota");
    second.focus();
    fireEvent.keyDown(second, { key: "Enter" });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getAllByRole("menuitem")[0] as HTMLElement,
      ),
    );
  });

  // NOTE: fazer-ai/projects#337. The row's agent avatar is too small for the owner's badge, so the
  // text read out names whose agent it is.
  test("an assigned agent is read out with its owner, and its xs avatar draws no badge", async () => {
    const { api } = await setup(
      [
        makeTask({
          id: "7",
          assignees: [
            {
              id: "9",
              handle: "helena-bot",
              name: "Bot da Helena",
              kind: "AGENT" as const,
              avatarUrl: null,
              owner: {
                id: "8",
                handle: "helena",
                name: "Helena",
                avatarUrl: null,
              },
            },
            {
              id: "2",
              handle: "ana",
              name: "Ana",
              kind: "HUMAN" as const,
              avatarUrl: null,
              owner: null,
            },
          ],
        }),
      ],
      {},
    );
    restore = api.restore;
    const li = row("Pagar o DAS");
    expect(
      within(li).getByText("Assignees: Bot da Helena (Helena's agent), Ana"),
    ).toBeInTheDocument();
    expect(li.querySelector("[data-owner-badge]")).toBeNull();
  });

  test("the assignees' tooltip mounts on the first hover, not with the row", async () => {
    const { api } = await setup(
      [
        makeTask({
          id: "7",
          assignees: [
            {
              id: "2",
              handle: "ana",
              name: "Ana",
              kind: "HUMAN" as const,
              avatarUrl: null,
            },
          ],
        }),
      ],
      {},
    );
    restore = api.restore;
    const avatars = within(row("Pagar o DAS")).getByText("Assignees: Ana")
      .parentElement as HTMLElement;
    expect(avatars).not.toHaveAttribute("data-state");
    fireEvent.pointerEnter(avatars);
    await waitFor(() =>
      expect(
        within(row("Pagar o DAS")).getByText("Assignees: Ana").parentElement,
      ).toHaveAttribute("data-state", "closed"),
    );
  });

  test("a list row shows two labels and folds the rest into +N, keeping its project in the strip", async () => {
    const titles = ["cliente", "infra", "financeiro", "bug", "documentação"];
    const task = makeTask({
      id: "7",
      labels: titles.map((title, i) => ({
        id: String(i + 1),
        title,
        color: null,
      })),
    });
    const { api } = await setup([task], {});
    restore = api.restore;
    const li = row("Pagar o DAS");
    const meta = li.querySelector("[data-row-meta]") as HTMLElement;
    expect(within(meta).getByText("cliente")).toBeInTheDocument();
    expect(within(meta).getByText("infra")).toBeInTheDocument();
    expect(within(meta).queryByText("financeiro")).toBeNull();
    expect(within(meta).getByText("+3")).toBeInTheDocument();
    expect(
      within(meta).getByRole("button", {
        name: "3 more labels: financeiro, bug, documentação",
      }),
    ).toHaveTextContent("+3");
    // NOTE: the project keeps a visible minimum rather than being the first thing cut off.
    expect(within(meta).getByRole("link", { name: "Financeiro" })).toHaveClass(
      "min-w-10",
    );
  });

  test("the +N chip is a button the keyboard reaches: Enter opens the folded labels, Escape closes them and keeps the focus", async () => {
    // NOTE: it was a tooltip alone, which neither the keyboard nor a touch can open (R6 review).
    const task = makeTask({
      id: "7",
      labels: ["cliente", "infra", "financeiro", "bug"].map((title, i) => ({
        id: String(i + 1),
        title,
        color: null,
      })),
    });
    const { api } = await setup([task], {});
    restore = api.restore;
    const chip = within(row("Pagar o DAS")).getByRole("button", {
      name: "2 more labels: financeiro, bug",
    });
    // NOTE: a native button, in the tab order; Tab itself is the browser's.
    expect(chip.tagName).toBe("BUTTON");
    expect(chip).not.toHaveAttribute("tabindex", "-1");
    chip.focus();
    expect(document.activeElement).toBe(chip);
    expect(chip).toHaveAttribute("aria-expanded", "false");
    // NOTE: Enter on a button is a click, which is what the browser dispatches for it.
    fireEvent.keyDown(chip, { key: "Enter" });
    fireEvent.click(chip);
    const box = await screen.findByRole("dialog", { name: "More labels" });
    expect(within(box).getByText("financeiro")).toBeInTheDocument();
    expect(within(box).getByText("bug")).toBeInTheDocument();
    expect(within(box).queryByText("cliente")).toBeNull();
    expect(chip).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "More labels" })).toBeNull(),
    );
    expect(document.activeElement).toBe(chip);
  });

  test("the +N box closed by a press on an empty area gives the focus back to the chip; a press on a control keeps it there", async () => {
    const task = makeTask({
      id: "7",
      labels: ["cliente", "infra", "financeiro"].map((title, i) => ({
        id: String(i + 1),
        title,
        color: null,
      })),
    });
    const { api } = await setup([task], {});
    restore = api.restore;
    const li = row("Pagar o DAS");
    const chip = within(li).getByRole("button", {
      name: "1 more label: financeiro",
    });
    act(() => chip.focus());
    fireEvent.click(chip);
    await screen.findByRole("dialog", { name: "More labels" });
    await pressOutside(document.body, false);
    expect(screen.queryByRole("dialog", { name: "More labels" })).toBeNull();
    expect(document.activeElement).toBe(chip);

    fireEvent.click(chip);
    await screen.findByRole("dialog", { name: "More labels" });
    const title = within(li).getByRole("link", { name: "Pagar o DAS" });
    await pressOutside(title, true);
    expect(screen.queryByRole("dialog", { name: "More labels" })).toBeNull();
    expect(document.activeElement).toBe(title);
  });

  test("a tap on the +N chip opens the folded labels and does not reach the row", async () => {
    const task = makeTask({
      id: "7",
      labels: ["cliente", "infra", "financeiro"].map((title, i) => ({
        id: String(i + 1),
        title,
        color: null,
      })),
    });
    // NOTE: React delegates its events at the root, so what must not see the tap is a React handler
    // above the row (a card's own click, a drag sensor), not a native listener.
    const reached: string[] = [];
    render(
      <Providers>
        {/* biome-ignore lint/a11y/noStaticElementInteractions: a probe for what reaches the row's ancestors */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: a probe for what reaches the row's ancestors */}
        <div
          onClick={() => reached.push("click")}
          onPointerDown={() => reached.push("pointerdown")}
        >
          <RowList tasks={[task]} label="Today" />
        </div>
      </Providers>,
    );
    const li = row("Pagar o DAS");
    const chip = within(li).getByRole("button", {
      name: "1 more label: financeiro",
    });
    fireEvent.pointerEnter(chip, { pointerType: "touch" });
    fireEvent.pointerDown(chip, { pointerType: "touch" });
    fireEvent.click(chip);
    const box = await screen.findByRole("dialog", { name: "More labels" });
    expect(within(box).getByText("financeiro")).toBeInTheDocument();
    expect(reached).toEqual([]);
  });

  test("when even two labels do not fit, the row gives one more up to +N rather than clip its strip", async () => {
    // NOTE: this strip is 450px wide and needs 300px plus 100px per label chip, so one label fits
    // and two do not.
    const unmeasure = measureStrip(
      450,
      (meta) => 300 + 100 * drawnLabels(meta),
    );
    try {
      const titles = ["cliente", "infra", "financeiro", "bug", "documentação"];
      const task = makeTask({
        id: "7",
        labels: titles.map((title, i) => ({
          id: String(i + 1),
          title,
          color: null,
        })),
      });
      const { api } = await setup([task], {});
      restore = api.restore;
      const meta = row("Pagar o DAS").querySelector(
        "[data-row-meta]",
      ) as HTMLElement;
      await waitFor(() =>
        expect(within(meta).getByText("+4")).toBeInTheDocument(),
      );
      expect(within(meta).getByText("cliente")).toBeInTheDocument();
      expect(within(meta).queryByText("infra")).toBeNull();
    } finally {
      unmeasure();
    }
  });

  test("a strip folded while the row was selecting unfolds once selecting stops (Codex r2 on #1338)", async () => {
    // NOTE: the selection box takes room from the strip: 350px while it is drawn, 1000px without.
    // The strip needs 300px plus 100px per label chip.
    const unmeasure = measureStrip(
      () => (document.querySelector("[data-row-select]") ? 350 : 1000),
      (meta) => 300 + 100 * drawnLabels(meta),
    );
    try {
      const task = makeTask({
        id: "7",
        labels: [
          { id: "1", title: "cliente", color: null },
          { id: "2", title: "infra", color: null },
        ],
      });
      const { api } = await setup([task], {});
      restore = api.restore;
      const meta = () =>
        row("Pagar o DAS").querySelector("[data-row-meta]") as HTMLElement;
      await waitFor(() => expect(drawnLabels(meta())).toBe(2));
      fireEvent.keyDown(
        screen.getByRole("button", { name: "Actions for Pagar o DAS" }),
        { key: "Enter" },
      );
      fireEvent.click(await screen.findByRole("menuitem", { name: "Select" }));
      await waitFor(() => expect(drawnLabels(meta())).toBe(0));
      fireEvent.click(screen.getByRole("button", { name: "Stop selecting" }));
      await waitFor(() => expect(drawnLabels(meta())).toBe(2));
    } finally {
      unmeasure();
    }
  });

  test("with no labels to give up, a crowded line folds its comment count and keeps the project's link", async () => {
    // NOTE: a long date, a priority and the project with the sidebar open overflowed the strip even
    // with no labels, and the project went out of sight (R5 review). 400px of those plus 80px of
    // comment count, in 450px.
    const unmeasure = measureStrip(
      450,
      (meta) => 400 + (drawnComments(meta) ? 80 : 0),
    );
    try {
      const task = makeTask({ id: "7", priority: 3, commentsCount: 4 });
      const { api } = await setup([task], {});
      restore = api.restore;
      const meta = row("Pagar o DAS").querySelector(
        "[data-row-meta]",
      ) as HTMLElement;
      await waitFor(() => expect(drawnComments(meta)).toBe(false));
      // NOTE: folded, not gone: the count is still read out.
      expect(meta.querySelector("[data-comments]")).toHaveTextContent(
        "4 comments",
      );
      const project = within(meta).getByRole("link", { name: "Financeiro" });
      expect(project).toHaveClass("min-w-10");
      expect(project.querySelector("svg")).not.toBeNull();
      expect(project.querySelector(".truncate")).toHaveTextContent(
        "Financeiro",
      );
    } finally {
      unmeasure();
    }
  });

  test("the labels fold before the comment count, and the count only when they are all gone", async () => {
    // NOTE: 300px of date, priority and project, 100px per label chip, 40px for "+N" and 80px for
    // the comment count. In 420px: no labels, "+2" and the count fit (420).
    const need = (meta: HTMLElement) =>
      300 +
      100 * drawnLabels(meta) +
      (meta.textContent?.includes("+") ? 40 : 0) +
      (drawnComments(meta) ? 80 : 0);
    const task = makeTask({
      id: "7",
      commentsCount: 2,
      labels: [
        { id: "1", title: "cliente", color: null },
        { id: "2", title: "infra", color: null },
      ],
    });
    let unmeasure = measureStrip(420, need);
    try {
      const { api } = await setup([task], {});
      restore = api.restore;
      const meta = row("Pagar o DAS").querySelector(
        "[data-row-meta]",
      ) as HTMLElement;
      await waitFor(() => expect(drawnLabels(meta)).toBe(0));
      expect(within(meta).getByText("+2")).toBeInTheDocument();
      expect(drawnComments(meta)).toBe(true);
    } finally {
      unmeasure();
    }
    cleanup();
    restore?.();
    restore = null;
    unmeasure = measureStrip(400, need);
    try {
      const { api } = await setup([task], {});
      restore = api.restore;
      const meta = row("Pagar o DAS").querySelector(
        "[data-row-meta]",
      ) as HTMLElement;
      await waitFor(() => expect(drawnComments(meta)).toBe(false));
      expect(drawnLabels(meta)).toBe(0);
      expect(within(meta).getByText("+2")).toBeInTheDocument();
    } finally {
      unmeasure();
    }
  });

  // NOTE: fazer-ai/projects#461 (CI on #462). The id never folds, so a strip that still overflows with
  // everything folded and the title given up stacks, title above a strip that wraps: nothing is cut,
  // the id included, and measuring stops there.
  test("a strip that nothing makes fit stacks the row, cutting nothing, and stops folding", async () => {
    const unmeasure = measureStrip(100, () => 1000);
    try {
      const task = makeTask({
        id: "7",
        commentsCount: 2,
        labels: [
          { id: "1", title: "cliente", color: null },
          { id: "2", title: "infra", color: null },
        ],
      });
      const { api } = await setup([task], {});
      restore = api.restore;
      const li = row("Pagar o DAS");
      await waitFor(() => expect(li).toHaveAttribute("data-stacked", "true"));
      const meta = li.querySelector("[data-row-meta]") as HTMLElement;
      expect(drawnComments(meta)).toBe(true);
      expect(drawnLabels(meta)).toBe(2);
      expect(within(meta).getByText("#7")).toBeInTheDocument();
      expect(
        within(meta).getByRole("link", { name: "Financeiro" }),
      ).toBeInTheDocument();
    } finally {
      unmeasure();
    }
  });

  test("a row whose labels change starts folding over", async () => {
    let room = 300;
    const unmeasure = measureStrip(
      () => room,
      (meta) => 300 + 100 * drawnLabels(meta),
    );
    try {
      const labelled = (ids: string[]) =>
        makeTask({
          id: "7",
          labels: ids.map((id) => ({ id, title: `label ${id}`, color: null })),
        });
      const { rerender } = render(
        <Providers>
          <RowList tasks={[labelled(["1", "2"])]} label="Today" />
        </Providers>,
      );
      const meta = () =>
        row("Pagar o DAS").querySelector("[data-row-meta]") as HTMLElement;
      await waitFor(() => expect(drawnLabels(meta())).toBe(0));
      room = 1000;
      rerender(
        <Providers>
          <RowList tasks={[labelled(["3", "4"])]} label="Today" />
        </Providers>,
      );
      await waitFor(() => expect(drawnLabels(meta())).toBe(2));
    } finally {
      unmeasure();
    }
  });

  test("a row that changes width starts folding over", async () => {
    let room = 300;
    const unmeasure = measureStrip(
      () => room,
      (meta) => 300 + 100 * drawnLabels(meta),
      () => room * 2,
    );
    const observers: (() => void)[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private callback: () => void) {}
      observe() {
        observers.push(this.callback);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const task = makeTask({
        id: "7",
        labels: [
          { id: "1", title: "cliente", color: null },
          { id: "2", title: "infra", color: null },
        ],
      });
      const { api } = await setup([task], {});
      restore = api.restore;
      const meta = row("Pagar o DAS").querySelector(
        "[data-row-meta]",
      ) as HTMLElement;
      await waitFor(() => expect(drawnLabels(meta)).toBe(0));
      room = 1000;
      act(() => {
        for (const notify of observers) notify();
      });
      await waitFor(() => expect(drawnLabels(meta)).toBe(2));
    } finally {
      globalThis.ResizeObserver = original;
      unmeasure();
    }
  });

  test("the title gives way first: the strip has no fixed share of the line", () => {
    // NOTE: the strip used to be capped at 60% of the line, which a long date, a recurrence, a
    // priority and the project overflowed twice (R6 review).
    const task = makeTask({ id: "7" });
    render(
      <Providers>
        <RowList tasks={[task]} label="Today" />
      </Providers>,
    );
    const li = row("Pagar o DAS");
    expect(within(li).getByRole("link", { name: "Pagar o DAS" })).toHaveClass(
      "truncate",
      "sm:min-w-24",
      "sm:flex-1",
    );
    const meta = li.querySelector("[data-row-meta]") as HTMLElement;
    expect(meta.className).not.toMatch(/max-w-\[60%\]|sm:shrink-0/);
  });

  test("when the project name is squeezed, the priority shows its flag alone before the name gives more", async () => {
    // NOTE: 150 date + 70 priority + 20 recurrence + 40 comments leaves the project 120 of 400,
    // under its cap; with the flag alone it gets 170, and nothing overflows.
    const unmeasure = measureCrowdedRow(400);
    try {
      const meta = await crowdedMeta(crowdedTask());
      await waitFor(() =>
        expect(meta.querySelector("[data-compact]")).not.toBeNull(),
      );
      // NOTE: the name is still read out.
      expect(within(meta).getByText("Urgent")).toHaveClass("sr-only");
      expect(drawnComments(meta)).toBe(true);
      expect(meta.querySelector("[data-short]")).toBeNull();
      expect(
        within(meta).getByRole("link", { name: "Financeiro" }),
      ).toBeInTheDocument();
    } finally {
      unmeasure();
    }
  });

  test("a project name cut only at its own cap leaves the priority whole", async () => {
    // NOTE: 1000 wide leaves the project its full 200, yet a 400 name is still cut there: not a
    // sign the strip is short of room.
    const unmeasure = measureCrowdedRow(1000, 400);
    try {
      const meta = await crowdedMeta(crowdedTask());
      expect(meta.querySelector("[data-compact]")).toBeNull();
      expect(within(meta).getByText("Urgent")).not.toHaveClass("sr-only");
    } finally {
      unmeasure();
    }
  });

  test("a short project name, narrower than the cap but whole, leaves the priority whole", async () => {
    // NOTE: "Marketing" takes 76 of the 120 left to it: not cut, so nothing is short of room.
    const unmeasure = measureCrowdedRow(400, 60);
    try {
      const meta = await crowdedMeta(crowdedTask());
      expect(meta.querySelector("[data-compact]")).toBeNull();
      expect(within(meta).getByText("Urgent")).not.toHaveClass("sr-only");
    } finally {
      unmeasure();
    }
  });

  test("below sm, where the strip wraps, a row folds nothing even with its project narrower than its cap", async () => {
    const unmeasure = measureCrowdedRow(200, 184, true);
    try {
      const meta = await crowdedMeta(crowdedTask());
      expect(meta.querySelector("[data-compact]")).toBeNull();
      expect(drawnComments(meta)).toBe(true);
      expect(meta.querySelector("[data-short]")).toBeNull();
    } finally {
      unmeasure();
    }
  });

  test("with the project at its minimum and the strip still overflowing, the comment count folds, then the date shortens", async () => {
    // NOTE: an overdue date with a time, which has a short form ("Due Sep 6 17:45" to "Sep 6
    // 17:45"): the comment count still folds first.
    const overdue = {
      startAt: null,
      dueAt: zonedIso(addDays(today, -20), "17:45", TZ),
      allDay: false,
    };
    let unmeasure = measureCrowdedRow(250);
    try {
      const meta = await crowdedMeta(crowdedTask(overdue));
      await waitFor(() => expect(drawnComments(meta)).toBe(false));
      expect(meta.querySelector("[data-compact]")).not.toBeNull();
      expect(meta.querySelector("[data-short]")).toBeNull();
    } finally {
      unmeasure();
    }
    cleanup();
    restore?.();
    restore = null;
    unmeasure = measureCrowdedRow(200);
    try {
      const meta = await crowdedMeta(crowdedTask(overdue));
      await waitFor(() =>
        expect(meta.querySelector("[data-short]")).not.toBeNull(),
      );
      const date = meta.querySelector("[data-short]") as HTMLElement;
      // NOTE: the day said briefly and the time are drawn, the full wording is read out; nothing
      // hides in a native tooltip (R8 review).
      expect(date).not.toHaveAttribute("title");
      const full = date.querySelector(".sr-only")?.textContent ?? "";
      expect(full).toMatch(/^Due .+ \d{1,2}:45/);
      const drawn =
        date.querySelector('span[aria-hidden="true"]')?.textContent ?? "";
      expect(drawn).toBe(full.replace(/^Due /, ""));
      expect(drawn).toMatch(/\d{1,2}:45/);
      expect(row("Pagar o DAS").querySelector('a[href="/t/7"]')).toHaveClass(
        "sm:min-w-24",
      );
      expect(
        within(meta).getByRole("link", { name: "Financeiro" }),
      ).toBeInTheDocument();
    } finally {
      unmeasure();
    }
  });

  test("a weekday's short form is its date, with the time", async () => {
    const unmeasure = measureCrowdedRow(200);
    try {
      const meta = await crowdedMeta(
        crowdedTask({
          startAt: null,
          dueAt: zonedIso(addDays(today, 3), "14:00", TZ),
          allDay: false,
        }),
      );
      await waitFor(() =>
        expect(meta.querySelector("[data-short]")).not.toBeNull(),
      );
      const date = meta.querySelector("[data-short]") as HTMLElement;
      const full = date.querySelector(".sr-only")?.textContent ?? "";
      const drawn =
        date.querySelector('span[aria-hidden="true"]')?.textContent ?? "";
      // NOTE: the long form names the weekday ("Tuesday 2:00 PM"), the short one its date.
      expect(full).toMatch(/day /);
      expect(drawn).not.toMatch(/day/);
      expect(drawn).toMatch(/\d/);
      expect(drawn).toMatch(/2:00|14:00/);
    } finally {
      unmeasure();
    }
  });

  // NOTE: fazer-ai/projects#461. A row stacks only when giving up its title is not enough; here the
  // title's room is what the strip needed.
  test("a row keeps its line when its title giving way is enough", async () => {
    const unmeasure = measureStrip(
      () => {
        const title = document.querySelector('a[href="/t/7"]');
        return title?.classList.contains("sm:min-w-0") ? 100_000 : 100;
      },
      () => 300,
    );
    try {
      render(
        <Providers>
          <ul>
            <TaskRow
              task={makeTask({
                id: "7",
                dueAt: zonedIso(addDays(today, 1), "12:00", TZ),
              })}
              showProject={false}
            />
          </ul>
        </Providers>,
      );
      const li = row("Pagar o DAS");
      const title = within(li).getByRole("link", { name: "Pagar o DAS" });
      await waitFor(() => expect(title).toHaveClass("sm:min-w-0"));
      expect(li).not.toHaveAttribute("data-stacked");
      expect(li.querySelector("[data-row-meta]")).toHaveClass("sm:flex-nowrap");
    } finally {
      unmeasure();
    }
  });

  // NOTE: fazer-ai/projects#461. Past the title there used to be nothing left and the strip was cut;
  // the row now stacks, title above a strip that wraps, with everything drawn again.
  test("when even the short date and the title giving way do not fit, the row stacks and folds nothing", async () => {
    // NOTE: 100 of date, flag and recurrence plus the project's 40 still overflow 120.
    const unmeasure = measureCrowdedRow(120);
    try {
      const meta = await crowdedMeta(
        crowdedTask({
          startAt: null,
          dueAt: zonedIso(addDays(today, -20), "17:45", TZ),
          allDay: false,
        }),
      );
      const li = row("Pagar o DAS");
      await waitFor(() => expect(li).toHaveAttribute("data-stacked", "true"));
      expect(meta.querySelector("[data-short]")).toBeNull();
      expect(within(meta).getByText("#7")).toBeInTheDocument();
      expect(
        within(meta).getByRole("link", { name: "Financeiro" }),
      ).toBeInTheDocument();
    } finally {
      unmeasure();
    }
  });

  test("a line with room folds nothing", async () => {
    const unmeasure = measureStrip(2000, (meta) => meta.children.length * 100);
    try {
      const task = makeTask({
        id: "7",
        commentsCount: 2,
        labels: [{ id: "1", title: "cliente", color: null }],
      });
      const { api } = await setup([task], {});
      restore = api.restore;
      const meta = row("Pagar o DAS").querySelector(
        "[data-row-meta]",
      ) as HTMLElement;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(drawnLabels(meta)).toBe(1);
      expect(drawnComments(meta)).toBe(true);
    } finally {
      unmeasure();
    }
  });

  // NOTE: fazer-ai/projects#481. `scrollWidth` and `clientWidth` are whole pixels, each rounded its
  // own way: in Safari, at some zoom levels, a strip of 231.17 px whose pieces all fit read 232
  // against 231, and the row stacked for a pixel that is not there. One pixel is settled by where
  // the pieces actually end.
  function placeStrip(width: number, end: number) {
    const rect = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "getBoundingClientRect",
    );
    const box = (left: number, right: number) =>
      ({
        left,
        right,
        width: right - left,
        top: 0,
        bottom: 16,
        height: 16,
        x: left,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    Object.defineProperty(Element.prototype, "getBoundingClientRect", {
      configurable: true,
      value(this: Element) {
        if (this.hasAttribute("data-row-meta")) return box(500, 500 + width);
        if (this.parentElement?.hasAttribute("data-row-meta"))
          return box(500, 500 + end);
        return box(0, 0);
      },
    });
    return () => {
      if (rect)
        Object.defineProperty(Element.prototype, "getBoundingClientRect", rect);
    };
  }

  test("a strip whose pieces fit keeps its line when the whole pixels round it one over", async () => {
    const unmeasure = measureStrip(231, () => 232);
    const unplace = placeStrip(231.17, 231.17);
    try {
      const { api } = await setup([makeTask({ id: "7" })], {});
      restore = api.restore;
      const li = row("Pagar o DAS");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(li).not.toHaveAttribute("data-stacked");
      expect(li.querySelector("[data-tone][data-short]")).toBeNull();
      expect(
        within(li).getByRole("link", { name: "Pagar o DAS" }),
      ).not.toHaveClass("sm:min-w-0");
    } finally {
      unplace();
      unmeasure();
    }
  });

  test("a strip that really runs a pixel past its edge still folds, down to stacking", async () => {
    const unmeasure = measureStrip(231, () => 232);
    const unplace = placeStrip(231.17, 232.1);
    try {
      const { api } = await setup([makeTask({ id: "7" })], {});
      restore = api.restore;
      const li = row("Pagar o DAS");
      await waitFor(() => expect(li).toHaveAttribute("data-stacked", "true"));
    } finally {
      unplace();
      unmeasure();
    }
  });

  test("two labels or fewer show as they are, with no +N", async () => {
    const task = makeTask({
      id: "7",
      labels: [
        { id: "1", title: "cliente", color: null },
        { id: "2", title: "infra", color: null },
      ],
    });
    const { api } = await setup([task], {});
    restore = api.restore;
    const meta = row("Pagar o DAS").querySelector(
      "[data-row-meta]",
    ) as HTMLElement;
    expect(within(meta).getByText("infra")).toBeInTheDocument();
    expect(within(meta).queryByText(/^\+\d/)).toBeNull();
  });

  test("clicking the project name opens that project's page", async () => {
    const task = makeTask({ id: "7", projectId: "10" });
    const server = { tasks: [task] };
    const api = installFakeApi({ "GET /api/v1/views/counts": () => COUNTS });
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={null}>
                <TaskListProvider>
                  <View server={server} />
                </TaskListProvider>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
        <LocationProbe />
      </MemoryRouter>,
    );
    await act(async () => {});
    restore = api.restore;

    fireEvent.click(
      within(row("Pagar o DAS")).getByRole("link", { name: "Financeiro" }),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/p/${task.projectId}`,
    );
  });

  test("no priority mark at zero, no recurrence mark without a rule", async () => {
    const { api } = await setup([makeTask({ priority: 0 })], {});
    restore = api.restore;
    const li = row("Pagar o DAS");
    expect(li.querySelector("[data-priority]")).toBeNull();
    expect(li.querySelector("[data-recurring]")).toBeNull();
  });

  test("completing a plain task disables it while the write is in flight; the next successful read shows it checked and drops the row, and undo reopens it", async () => {
    // NOTE: team review after rounds 9-11 replaced hide-ahead-of-confirmation (and later, the
    // `kept` overlay meant to soften it, see `TaskListContext.tsx`) with one rule: the shown list is
    // always the last successful read. The row stays through the write itself (`busy`, the shared
    // `useTaskBusy` signal from `taskMutations.ts`, is what reads as accepted), and only a
    // successful reread ever drops it. Round 39 review, "adapt the board to taskMutations": there
    // is no per-row lock left (`taskRowLock.ts`, deleted this round) — while the write is still in
    // flight there is no snapshot for it yet either (`useTaskSnapshot`, set only once the write's
    // own response lands), so the checkbox reads the stale, still-open `task` prop: disabled, not
    // checked, until either the write's own snapshot or the reread updates it.
    const task = makeTask({ dueAt: zonedIso(today, "12:00", TZ) });
    const gate = deferred();
    const { server, api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": async () => {
        await gate.promise;
        server.tasks = [];
        return {
          task: { ...task, doneAt: new Date().toISOString() },
          rolled: null,
        };
      },
      "POST /api/v1/tasks/:id/reopen": () => {
        server.tasks = [task];
        return task;
      },
    });
    restore = api.restore;

    const checkbox = within(row("Pagar o DAS")).getByRole("checkbox");
    fireEvent.click(checkbox);
    // NOTE: the write is still open, and nothing is hidden ahead of its answer: the row stays,
    // disabled, showing the server's still-current (open) state until the reread lands.
    expect(
      screen.getByRole("link", { name: "Pagar o DAS" }),
    ).toBeInTheDocument();
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toBeDisabled();

    await act(async () => gate.resolve());

    const undo = await screen.findByRole("button", { name: /undo/i });
    // NOTE: the reread the write triggers (server.tasks = []) is what finally drops the row.
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Pagar o DAS" })).toBeNull(),
    );
    await act(async () => fireEvent.click(undo));
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Pagar o DAS" }),
      ).toBeInTheDocument(),
    );
    const writes = api.writes().map((c) => `${c.method} ${c.path}`);
    expect(writes).toEqual([
      "POST /api/v1/tasks/1/complete",
      "POST /api/v1/tasks/1/reopen",
    ]);
  });

  test("a reread failing after a successful completion does not hide the row", async () => {
    // NOTE: rounds 9-11 tried to reconcile a hide/unhide state machine (later, a `kept` overlay)
    // against a guessed server state, and each attempt at "only unhide/clear once the reread
    // confirmed it" opened a new gap. The replacement has none of that machinery: a write that
    // succeeds but whose OWN reread never lands leaves the row exactly as the last successful read
    // showed it, nothing hidden, nothing crashed.
    const task = makeTask({ dueAt: zonedIso(today, "12:00", TZ) });
    const server = { tasks: [task] };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/complete": () => {
        server.tasks = [];
        return {
          task: { ...task, doneAt: new Date().toISOString() },
          rolled: null,
        };
      },
    });
    restore = api.restore;

    function FlakyView() {
      const [tasks] = useState(server.tasks);
      useTasksLive(async () => {
        // The reread this list registers always fails, standing in for a reread that started but
        // never landed.
        throw new Error("503");
      });
      return <RowList tasks={tasks} label="Today" />;
    }
    render(
      <Providers>
        <FlakyView />
      </Providers>,
    );
    await act(async () => {});

    await act(async () =>
      fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox")),
    );

    // The write succeeded, but the failed reread never updates this view: the row is still there,
    // exactly as this list's last successful read showed it.
    expect(
      screen.getByRole("link", { name: "Pagar o DAS" }),
    ).toBeInTheDocument();
  });

  test("a second click after a completion whose reread never lands sends a second completion", async () => {
    // NOTE: `actions.complete()` returns once the write and its toast are done, without waiting for
    // the reread it fires; if that reread is slow or fails, the checkbox re-enables against the
    // SAME, still-stale `task` prop. Rounds 15-31 locked it against a second click here; round 35
    // (team decision, see decisions[]) deleted that lock along with the rest of this module's own
    // completion bookkeeping, since whether a second completion of the SAME occurrence does
    // anything is the SERVER's decision now (its own `rollSeq` dedupe, docs/recurrence.md) --
    // exercised directly in taskMutations.test.ts's "complete duplo" and "U1→U2→U1". What this row
    // still owns is not sending a second request while the FIRST one is still IN FLIGHT
    // (`completing`, see "completing a plain task shows it checked and disabled..." above); once it
    // settles with no reread to confirm it, a second click is free to go through.
    const task = makeTask({
      dueAt: zonedIso(today, "12:00", TZ),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    const server = { tasks: [task] };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/complete": () => ({
        task: {
          ...task,
          dueAt: zonedIso(addDays(today, 1), "12:00", TZ),
          updatedAt: new Date().toISOString(),
        },
        rolled: {
          previousDueAt: task.dueAt,
          nextDueAt: zonedIso(addDays(today, 1), "12:00", TZ),
        },
      }),
    });
    restore = api.restore;

    function FlakyView() {
      const [tasks] = useState(server.tasks);
      useTasksLive(async () => {
        throw new Error("503");
      });
      return <RowList tasks={tasks} label="Today" />;
    }
    render(
      <Providers>
        <FlakyView />
      </Providers>,
    );
    await act(async () => {});

    await act(async () =>
      fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox")),
    );
    expect(api.writes()).toHaveLength(1);

    // The write settled with no reread to confirm it: the checkbox reverts to unchecked and
    // clickable against the SAME, still-stale `task` prop.
    const checkbox = within(row("Pagar o DAS")).getByRole("checkbox");
    expect(checkbox).not.toBeChecked();
    expect(checkbox).not.toBeDisabled();

    // A second click is a genuinely new completion request; the fake server here (unlike the real
    // one) always answers with a fresh roll, standing in for "the client sends it, the server
    // decides what it means".
    fireEvent.click(checkbox);
    await act(async () => {});
    expect(api.writes()).toHaveLength(2);
  });

  test("clicking a second card of the same task while the first's completion is in flight does not send a second write", async () => {
    // NOTE: an assignee- or label-grouped board renders a SEPARATE `TaskRow` per group a task
    // belongs to (`groupTasks` in `taskBoard.ts` pushes the same task id into every one of its
    // assignees'/labels' groups), so a task with more than one assignee or label mounts more than
    // one card for the exact same id. Per-component `completing`/`locked` state let completing it
    // through ONE card leave every other copy fully clickable against the same, about-to-be-stale
    // task: a click on the second card right after the first's write commits sent a genuine SECOND
    // completion, rolling a recurring series past the occurrence the first click already completed
    // (round 15 review). `TaskRow`'s lock is now shared by task id (`taskRowLock.ts`), so both
    // cards agree on it without either one needing to know the other exists.
    const task = makeTask({ dueAt: zonedIso(today, "12:00", TZ) });
    const gate = deferred();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/complete": async () => {
        await gate.promise;
        return {
          task: { ...task, doneAt: new Date().toISOString() },
          rolled: null,
        };
      },
    });
    restore = api.restore;

    render(
      <Providers>
        <ul>
          <TaskRow task={task} />
          <TaskRow task={task} />
        </ul>
      </Providers>,
    );
    await act(async () => {});

    const [firstCheckbox, secondCheckbox] = screen.getAllByRole("checkbox", {
      name: "Complete Pagar o DAS",
    });
    fireEvent.click(firstCheckbox as HTMLElement);
    // The write is still in flight: the SECOND card must already read as busy too, not just the
    // one that was clicked.
    expect(firstCheckbox).toBeDisabled();
    expect(secondCheckbox).toBeDisabled();
    fireEvent.click(secondCheckbox as HTMLElement);
    await act(async () => gate.resolve());
    expect(api.writes()).toHaveLength(1);
  });

  test("a closed task renders checked and struck through, and its checkbox reopens it instead of completing it again", async () => {
    const task = makeTask({
      isOpen: false,
      doneAt: "2026-09-01T12:00:00.000Z",
      status: {
        id: "3",
        workflowId: "1",
        name: "Concluído",
        category: "DONE",
        color: null,
      },
    });
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/reopen": () => ({
        ...task,
        isOpen: true,
        doneAt: null,
      }),
    });
    restore = api.restore;

    const li = row("Pagar o DAS");
    const checkbox = within(li).getByRole("checkbox", {
      name: "Reopen Pagar o DAS",
    });
    expect(checkbox).toBeChecked();
    expect(within(li).getByRole("link", { name: "Pagar o DAS" })).toHaveClass(
      "line-through",
    );
    // NOTE: the check glyph sits on the solid success fill; `accent-foreground` (white) on the dark
    // theme's success measured about 2.5:1, so it uses the token made for that fill, which
    // tests/client/theme-contrast.test.ts holds to 4.5:1 in both themes.
    const glyph = checkbox.parentElement?.querySelector("svg");
    expect(glyph).toHaveClass("text-success-foreground");
    expect(glyph).not.toHaveClass("text-accent-foreground");

    fireEvent.click(checkbox);
    await waitFor(() =>
      expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual([
        "POST /api/v1/tasks/1/reopen",
      ]),
    );
  });

  test("reopening a task a filtered view no longer includes does not leave it on screen forever", async () => {
    // NOTE: an earlier version of this fix (round 12 review, before team review dropped
    // `hidden`/`kept` for `TaskListContext` entirely — see its own NOTE) kept a reopened task on
    // screen with a per-id `keep()` overlay that a `done`-only saved view's own reread, having
    // excluded the task for good, never had a later, newer `updatedAt` to retire it by. There is no
    // such overlay left to get stuck: `TaskRow`'s own `locked` guard only holds through the write
    // and clears the moment ANY fresh read gives this row a different `updatedAt` (`RowList`
    // itself drops the row once it does), so nothing here can survive past the very reread that
    // excludes it.
    const task = makeTask({
      isOpen: false,
      doneAt: "2026-09-01T12:00:00.000Z",
      status: {
        id: "3",
        workflowId: "1",
        name: "Concluído",
        category: "DONE",
        color: null,
      },
    });
    const { server, api } = await setup([task], {
      "POST /api/v1/tasks/:id/reopen": () => {
        // NOTE: simulates the `done`-filtered view's own search excluding the task now that it is
        // open again.
        server.tasks = [];
        return { ...task, isOpen: true, doneAt: null };
      },
    });
    restore = api.restore;

    await act(async () => {
      fireEvent.click(
        within(row("Pagar o DAS")).getByRole("checkbox", {
          name: "Reopen Pagar o DAS",
        }),
      );
    });
    expect(screen.queryByRole("link", { name: "Pagar o DAS" })).toBeNull();
  });

  test("a completion the API refuses puts the row back and says why", async () => {
    const task = makeTask();
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () =>
        reply(422, { error: "Tarefa já concluída" }),
    });
    restore = api.restore;
    const checkbox = within(row("Pagar o DAS")).getByRole("checkbox");
    await act(async () => fireEvent.click(checkbox));
    expect(await screen.findByText("Tarefa já concluída")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Pagar o DAS" }),
    ).toBeInTheDocument();
    // NOTE: `actions.complete()` catches its own failure into the toast above and never rethrows.
    // There is no lock here to latch: the checkbox reads `busy` (`useTaskBusy`, `taskMutations.ts`),
    // which the write's own `finally` already cleared, and `closed` straight off `task.isOpen`,
    // which never changed since the write never actually completed (round 39 review).
    expect(checkbox).not.toBeChecked();
    expect(checkbox).not.toBeDisabled();
  });

  test("retrying a completion after a content-determined refusal (422) mints a fresh key", async () => {
    // NOTE: rounds 18/35-37 each gave a completion retry a retained key, reasoning an AMBIGUOUS
    // failure (no response, or a 5xx that "may have gone unanswered") needed the key replayed, or a
    // completion that actually committed server-side gets rolled again on retry. Round 38 (team
    // decision, see decisions[]) deleted the retained key entirely, for every kind of failure
    // including this one: `completeOccurrence` now mints its own fresh key on every attempt, and the
    // caller (`useTaskActions.complete`) rereads the task from the server on any failure instead --
    // see the next two tests, which now assert the SAME "always fresh" behavior for the ambiguous
    // cases too.
    const task = makeTask();
    let calls = 0;
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () => {
        calls += 1;
        if (calls === 1) return reply(422, { error: "not eligible" });
        return { task, rolled: null };
      },
    });
    restore = api.restore;
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).toBeTruthy();
    expect(first?.headers["idempotency-key"]).not.toBe(
      second?.headers["idempotency-key"],
    );
  });

  test("retrying a completion after a no-response failure mints a fresh key and rereads every live view", async () => {
    // NOTE: round 38 review, team decision (see decisions[]): rounds 35-37 gave a completion a
    // retained retry key, reasoning that a thrown (not HTTP) failure -- the fake server here stands
    // in for a dropped connection; Eden's own treaty wraps it into an `ApiError(503, ...)` -- leaves
    // no way to tell whether the server actually committed it, so retrying under the SAME key let
    // the server's own idempotency ledger (docs/api.md) replay the recorded answer instead of
    // rolling the recurring task a second time. The team decision deleted that retained key rather
    // than patching the bugs it kept producing: every attempt now mints its OWN key, and
    // `useTaskActions.complete`'s own catch calls `invalidate()` instead, rereading every live view
    // (the counters, this row's own list) so a completion that actually committed shows up as its
    // real, rolled state instead of inviting a same-key retry.
    const task = makeTask();
    let calls = 0;
    let counts = 0;
    const { api } = await setup([task], {
      "GET /api/v1/views/counts": () => {
        counts += 1;
        return COUNTS;
      },
      "POST /api/v1/tasks/:id/complete": () => {
        calls += 1;
        if (calls === 1) throw new Error("connection reset");
        return { task, rolled: null };
      },
    });
    restore = api.restore;
    const countsAfterOpen = counts;
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    // The failed attempt's own catch rereads every live view, the counters included.
    await waitFor(() => expect(counts).toBeGreaterThan(countsAfterOpen));
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).not.toBe(
      first?.headers["idempotency-key"],
    );
  });

  test("retrying a completion after a genuine 5xx also mints a fresh key (may have gone unanswered, same as a network drop)", async () => {
    const task = makeTask();
    let calls = 0;
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () => {
        calls += 1;
        if (calls === 1) return reply(500, { error: "boom" });
        return { task, rolled: null };
      },
    });
    restore = api.restore;
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).not.toBe(
      first?.headers["idempotency-key"],
    );
  });

  // NOTE: round 20 review scoped the (now-deleted) retained retry key by `task.updatedAt`, not just
  // `task.id`, since a recurring completion can commit on the server (rolling to the next
  // occurrence, which bumps `updatedAt`) while its response is lost, and a live refresh can reveal
  // that next occurrence before the user retries; a key retained by bare task id would have replayed
  // it against the occurrence NOW showing. Round 35 deleted the retained key entirely (see
  // decisions[]), which keeps this test's own assertion true for a much simpler reason: every write
  // mints its OWN fresh key now, so two attempts for two different occurrences trivially never
  // share one.
  test("a completion attempt for a DIFFERENT occurrence of the same task mints its own key", async () => {
    function TwoAttempts({ first, second }: { first: Task; second: Task }) {
      const actions = useTaskActions();
      return (
        <>
          <button type="button" onClick={() => void actions.complete(first)}>
            Complete first
          </button>
          <button type="button" onClick={() => void actions.complete(second)}>
            Complete second
          </button>
        </>
      );
    }
    const first = makeTask({ updatedAt: "2026-09-01T00:00:00.000Z" });
    // The next occurrence: same task, a later `updatedAt` (what a live refresh reveals once the
    // FIRST attempt's roll actually landed on the server despite the client never hearing back).
    const second = { ...first, updatedAt: "2026-09-08T00:00:00.000Z" };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/complete": () => reply(500, { error: "network" }), // both attempts are "lost" from the client's POV
    });
    restore = api.restore;
    render(
      <Providers>
        <TwoAttempts first={first} second={second} />
      </Providers>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Complete first" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Complete second" }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [firstWrite, secondWrite] = api.writes();
    expect(secondWrite?.headers["idempotency-key"]).not.toBe(
      firstWrite?.headers["idempotency-key"],
    );
  });

  test("a reopen the API refuses puts the row back closed and says why", async () => {
    // NOTE: symmetric to the completion case above, for the direction round 15's own finding named
    // specifically (`reopen()`'s lock-setting code, TaskRow.tsx:231-233 at review time). `reopen()`
    // is board/Kanban-only (issue #12): a plain task list never renders a closed row's checkbox as
    // reopenable.
    const task = makeTask({
      isOpen: false,
      doneAt: "2026-09-01T12:00:00.000Z",
      status: {
        id: "3",
        workflowId: "1",
        name: "Concluído",
        category: "DONE",
        color: null,
      },
    });
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/reopen": () =>
        reply(422, { error: "Não deu para reabrir" }),
    });
    restore = api.restore;
    const checkbox = within(row("Pagar o DAS")).getByRole("checkbox", {
      name: "Reopen Pagar o DAS",
    });
    await act(async () => fireEvent.click(checkbox));
    expect(await screen.findByText("Não deu para reabrir")).toBeInTheDocument();
    expect(checkbox).toBeChecked();
    expect(checkbox).not.toBeDisabled();
  });

  test("a reopen whose response is lost still rereads, in case it actually committed", async () => {
    // NOTE: round 24 review (r39 review-loop). `reopen()`'s catch used to only show the toast: a
    // reopen that genuinely committed server-side despite a lost response (a timeout, a dropped
    // connection) left this row, and every counter, reading its pre-reopen state, with no reread
    // to correct it -- and `busy` already cleared, inviting a second reopen attempt against a task
    // the server had already reopened. Restored to match `complete()`'s own catch, which already
    // rereads on any failure (round 38 team decision: no retained key, the reread is what recovers
    // the real state). Simulated here the same way "a reread failing after a successful
    // completion does not hide the row" does above: the fake route mutates the server's own task
    // list (as if the write committed) before answering with a failure the client cannot
    // distinguish from a lost response.
    const task = makeTask({
      isOpen: false,
      doneAt: "2026-09-01T12:00:00.000Z",
      status: {
        id: "3",
        workflowId: "1",
        name: "Concluído",
        category: "DONE",
        color: null,
      },
    });
    const { server, api } = await setup([task], {
      "POST /api/v1/tasks/:id/reopen": () => {
        server.tasks = [{ ...task, isOpen: true, doneAt: null }];
        return reply(503, { error: "boom" });
      },
    });
    restore = api.restore;
    const checkbox = within(row("Pagar o DAS")).getByRole("checkbox", {
      name: "Reopen Pagar o DAS",
    });
    await act(async () => fireEvent.click(checkbox));
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", { name: "Complete Pagar o DAS" }),
      ).toBeInTheDocument(),
    );
  });

  // NOTE: fazer-ai/projects#547. A recurring task rolled out of the list leaves with the reread, as a
  // one-off task does; the toast names the next date and its Undo brings the row back.
  test("completing a recurring task that rolls out of the list: the row leaves with the reread, the toast names the next date, and undo brings it back", async () => {
    const due = zonedIso(today, "12:00", TZ);
    const nextDate = addDays(today, 40);
    const next = zonedIso(nextDate, "12:00", TZ);
    const task = makeTask({
      dueAt: due,
      recurrence: {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=1",
        shorthand: "monthly:1",
      } as Task["recurrence"],
    });
    const gate = deferred();
    const { server, api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": async () => {
        await gate.promise;
        server.tasks = [];
        return {
          task: { ...task, dueAt: next, updatedAt: new Date().toISOString() },
          rolled: { previousDueAt: due, nextDueAt: next },
          completionId: "c-1",
        };
      },
      "POST /api/v1/tasks/:id/reopen": () => {
        server.tasks = [task];
        return {
          ...task,
          updatedAt: new Date(Date.now() + 1000).toISOString(),
        };
      },
    });
    restore = api.restore;

    expect(
      row("Pagar o DAS").querySelector('[data-tone="today"]'),
    ).not.toBeNull();
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    await act(async () => {});
    expect(row("Pagar o DAS")).toBeInTheDocument();
    await act(async () => gate.resolve());
    const undo = await screen.findByRole("button", { name: /undo/i });
    // NOTE: the toast names the next date (interpolated or, under a stubbed i18n, as the template).
    expect(
      screen.getByText(/Next|Próxima/, { selector: "div" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Pagar o DAS" })).toBeNull(),
    );

    await act(async () => fireEvent.click(undo));
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Pagar o DAS" }),
      ).toBeInTheDocument(),
    );
    expect(api.writes().map((c) => c.path)).toEqual([
      "/api/v1/tasks/1/complete",
      "/api/v1/tasks/1/reopen",
    ]);
  });

  test("moving a rolled row shows the new project on it, and the Move dialog takes that project as the current one", async () => {
    // NOTE: fazer-ai/projects#52. A row merges the snapshot every write updates over its list's
    // read; the move left it out, so the row kept the old project, and the dialog, opened from it,
    // took the old project as current: choosing it again closed with no write, and the task stayed
    // where it had been moved. Here the rolled task is still listed, on its next date.
    const due = zonedIso(today, "12:00", TZ);
    const next = zonedIso(addDays(today, 40), "12:00", TZ);
    const task = makeTask({
      dueAt: due,
      recurrence: {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=1",
        shorthand: "monthly:1",
      } as Task["recurrence"],
    });
    const projects = {
      "10": { id: "10", title: "Financeiro", kind: "STANDARD" as const },
      "20": { id: "20", title: "Operação", kind: "STANDARD" as const },
    };
    let current: Task = task;
    const { server, api } = await setup([task], {
      "GET /api/v1/projects/tree": () => ({
        data: Object.values(projects).map((project, sortOrder) => ({
          ...project,
          parentId: null,
          sortOrder,
          archivedAt: null,
          mergedIntoId: null,
          merged: false,
        })),
      }),
      "POST /api/v1/tasks/:id/complete": () => {
        current = { ...task, dueAt: next, updatedAt: new Date().toISOString() };
        server.tasks = [current];
        return {
          task: current,
          rolled: { previousDueAt: due, nextDueAt: next },
          completionId: "c-1",
        };
      },
      "POST /api/v1/tasks/:id/move": (call) => {
        const projectId = (call.body as { projectId: "10" | "20" }).projectId;
        current = { ...current, projectId, project: projects[projectId] };
        server.tasks = [current];
        return current;
      },
    });
    restore = api.restore;
    const projectOf = () =>
      row("Pagar o DAS").querySelector("[data-project-name]")?.textContent;
    const openMove = async () => {
      fireEvent.keyDown(
        within(row("Pagar o DAS")).getByRole("button", {
          name: /Actions|Ações/,
        }),
        { key: "Enter" },
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /Move to|Mover para/ }),
      );
      return screen.findByRole("dialog", { name: /Move task|Mover tarefa/ });
    };

    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    await waitFor(() =>
      expect(
        row("Pagar o DAS").querySelector('[data-tone="neutral"]'),
      ).not.toBeNull(),
    );
    expect(projectOf()).toBe("Financeiro");

    let dialog = await openMove();
    fireEvent.click(
      await within(dialog).findByRole("button", { name: /Operação/ }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(projectOf()).toBe("Operação"));

    dialog = await openMove();
    expect(
      await within(dialog).findByRole("button", { name: /Operação/ }),
    ).toHaveAttribute("aria-current", "true");
    fireEvent.click(within(dialog).getByRole("button", { name: /Financeiro/ }));
    await waitFor(() => expect(projectOf()).toBe("Financeiro"));
    expect(api.writes().map((c) => [c.path, c.body])).toEqual([
      ["/api/v1/tasks/1/complete", expect.anything()],
      ["/api/v1/tasks/1/move", { projectId: "20" }],
      ["/api/v1/tasks/1/move", { projectId: "10" }],
    ]);
  });

  test("postpone sends tomorrow as a whole day, or the same time tomorrow", async () => {
    const wholeDay = makeTask({
      id: "1",
      title: "Inteiro",
      dueAt: zonedIso(today, "12:00", TZ),
    });
    const timed = makeTask({
      id: "2",
      title: "Com hora",
      allDay: false,
      dueAt: zonedIso(addDays(today, -1), "15:30", TZ),
    });
    const { api } = await setup([wholeDay, timed], {
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...(call.path.endsWith("/1") ? wholeDay : timed),
        ...(call.body as object),
      }),
    });
    restore = api.restore;

    for (const title of ["Inteiro", "Com hora"]) {
      fireEvent.keyDown(
        within(row(title)).getByRole("button", { name: /Actions|Ações/ }),
        {
          key: "Enter",
        },
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /Postpone|Adiar/ }),
      );
      await waitFor(() => expect(api.writes().length).toBeGreaterThan(0));
    }
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(first?.body).toEqual({ dueAt: "tomorrow" });
    expect(second?.body).toEqual({
      dueAt: zonedIso(addDays(today, 1), "15:30", TZ),
    });
  });

  test("postponing a task asks every live view to reread, and it leaves this one once that reread lands", async () => {
    const task = makeTask({
      title: "Inteiro",
      dueAt: zonedIso(today, "12:00", TZ),
    });
    const { server, api } = await setup([task], {
      "PATCH /api/v1/tasks/:id": (call) => {
        server.tasks = [];
        return { ...task, ...(call.body as object) };
      },
    });
    restore = api.restore;
    fireEvent.keyDown(
      within(row("Inteiro")).getByRole("button", { name: /Actions|Ações/ }),
      { key: "Enter" },
    );
    await act(async () =>
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /Postpone|Adiar/ }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Inteiro" })).toBeNull(),
    );
  });

  test("undo of a postpone writes the previous date back, in the form it had", async () => {
    const task = makeTask({
      title: "Inteiro",
      dueAt: zonedIso(today, "12:00", TZ),
    });
    const { server, api } = await setup([task], {
      "PATCH /api/v1/tasks/:id": (call) => {
        server.tasks = [];
        return { ...task, ...(call.body as object) };
      },
    });
    restore = api.restore;
    fireEvent.keyDown(
      within(row("Inteiro")).getByRole("button", { name: /Actions|Ações/ }),
      { key: "Enter" },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /Postpone|Adiar/ }),
    );
    const undo = await screen.findByRole("button", { name: /undo/i });
    await act(async () => fireEvent.click(undo));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes().map((c) => c.body)).toEqual([
      { dueAt: "tomorrow" },
      { dueAt: today },
    ]);
  });

  test("a reread failing after a successful postpone does not hide the row", async () => {
    // NOTE: sibling of the completion case above, for `changeDates` (postpone, setDueDate): the
    // write itself (the PATCH) succeeded, but nothing here shows its raw answer directly on the row
    // (`kept` was dropped, see `TaskListContext.tsx`), so a reread that never lands afterward has
    // nothing to hide either; this view keeps showing exactly what it last successfully read.
    const task = makeTask({
      title: "Inteiro",
      dueAt: zonedIso(today, "12:00", TZ),
    });
    const server = { tasks: [task] };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...task,
        ...(call.body as object),
      }),
    });
    restore = api.restore;

    function FlakyView() {
      const [tasks] = useState(server.tasks);
      useTasksLive(async () => {
        throw new Error("503");
      });
      return <RowList tasks={tasks} label="Today" />;
    }
    render(
      <Providers>
        <FlakyView />
      </Providers>,
    );
    await act(async () => {});

    fireEvent.keyDown(
      within(row("Inteiro")).getByRole("button", { name: /Actions|Ações/ }),
      { key: "Enter" },
    );
    await act(async () =>
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /Postpone|Adiar/ }),
      ),
    );

    expect(screen.getByRole("link", { name: "Inteiro" })).toBeInTheDocument();
  });

  test("undo after a failed reread still sends the correct write, regardless of what the earlier reread confirmed", async () => {
    // NOTE: table scenario the team lead asked for explicitly (rounds 9-11's undo-after-a-failed-
    // reread family): undo is its own write, and it must land the right body no matter whether an
    // earlier reread for the SAME row ever landed.
    const task = makeTask({
      title: "Inteiro",
      dueAt: zonedIso(today, "12:00", TZ),
    });
    const server = { tasks: [task] };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...task,
        ...(call.body as object),
      }),
    });
    restore = api.restore;

    function FlakyView() {
      const [tasks] = useState(server.tasks);
      useTasksLive(async () => {
        throw new Error("503");
      });
      return <RowList tasks={tasks} label="Today" />;
    }
    render(
      <Providers>
        <FlakyView />
      </Providers>,
    );
    await act(async () => {});

    fireEvent.keyDown(
      within(row("Inteiro")).getByRole("button", { name: /Actions|Ações/ }),
      { key: "Enter" },
    );
    await act(async () =>
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /Postpone|Adiar/ }),
      ),
    );
    expect(screen.getByRole("link", { name: "Inteiro" })).toBeInTheDocument();

    const undo = await screen.findByRole("button", { name: /undo/i });
    await act(async () => fireEvent.click(undo));

    expect(api.writes().map((c) => c.body)).toEqual([
      { dueAt: "tomorrow" },
      { dueAt: today },
    ]);
    expect(screen.getByRole("link", { name: "Inteiro" })).toBeInTheDocument();
  });

  test("`c` completes the row that holds the focus, and only that one", async () => {
    const a = makeTask({ id: "1", title: "Primeira" });
    const b = makeTask({ id: "2", title: "Segunda" });
    const { server, api } = await setup([a, b], {
      "POST /api/v1/tasks/:id/complete": (call) => {
        server.tasks = server.tasks.filter(
          (t) => !call.path.includes(`/${t.id}/`),
        );
        return { task: b, rolled: null };
      },
    });
    restore = api.restore;

    const link = screen.getByRole("link", { name: "Segunda" });
    link.focus();
    fireEvent.keyDown(link, { key: "c" });
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.path).toBe("/api/v1/tasks/2/complete");

    fireEvent.keyDown(document.body, { key: "c" });
    await act(async () => {});
    expect(api.writes()).toHaveLength(1);
  });

  test("every write carries its own Idempotency-Key", async () => {
    // NOTE: two postpones (both through `patchTask`, which still relies on `idempotencyHeaders()`'s
    // own default): a single key shared by every call with no explicit one of its own (m33) would
    // collapse these two into the same value. `completeTask`/`postComment` are covered separately
    // (m135/m136): they now retain an EXPLICIT key across a retry of the SAME action (round 18), so
    // comparing them against each other here would no longer catch m33 (they never reach the
    // default this mutation targets).
    const a = makeTask({ id: "1", title: "Primeira" });
    const b = makeTask({ id: "2", title: "Segunda" });
    const { api } = await setup([a, b], {
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...(call.path.endsWith("/1") ? a : b),
        ...(call.body as object),
      }),
    });
    restore = api.restore;
    for (const title of ["Primeira", "Segunda"]) {
      fireEvent.keyDown(
        within(row(title)).getByRole("button", { name: /Actions|Ações/ }),
        { key: "Enter" },
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /Postpone|Adiar/ }),
      );
      await waitFor(() => expect(api.writes().length).toBeGreaterThan(0));
    }
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const keys = api.writes().map((c) => c.headers["idempotency-key"]);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
  });

  test("successive date picks for the SAME task are sent to the server one at a time, never overlapping", async () => {
    // NOTE: the row stays on screen (and its own "Set date" picker can be reopened) while an
    // earlier date write is still in flight: nothing here disables it. Choosing Today and then
    // Tomorrow before the first PATCH lands used to send both requests with no ordering guarantee,
    // and whichever the server processed LAST won even if it was the one issued FIRST (round 23
    // review). `changeDates` now queues a task's own writes onto one promise chain, the same shape
    // `TaskPanelBody.save()`'s `fieldQueueRef` uses.
    const task = makeTask({ dueAt: null });
    const first = deferred<Task>();
    const second = deferred<Task>();
    const calls: string[] = [];
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "PATCH /api/v1/tasks/:id": (call) => {
        const body = call.body as { dueAt?: string };
        calls.push(String(body.dueAt));
        return body.dueAt === "today" ? first.promise : second.promise;
      },
    });
    restore = api.restore;
    render(
      <Providers>
        <DetachedSetDate task={task} />
      </Providers>,
    );
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "set today" })); // issued first, held open
    fireEvent.click(screen.getByRole("button", { name: "set tomorrow" })); // issued second, right after

    // The second PATCH must not reach the server while the first is still in flight.
    await act(async () => {});
    expect(calls).toEqual(["today"]);

    await act(async () => {
      first.resolve({ ...task, dueAt: "2026-09-20T12:00:00-03:00" });
    });
    // Only once the first settles does the second's own PATCH actually go out.
    await waitFor(() => expect(calls).toEqual(["today", "tomorrow"]));

    await act(async () => {
      second.resolve({ ...task, dueAt: "2026-09-21T12:00:00-03:00" });
    });
  });

  test("completion is not sent until a pending date change for the SAME task settles", async () => {
    // NOTE: round 27 review finding: a row stays completable while its own postponement PATCH is
    // pending (`completeTask` bypassed the queue entirely). If completion reached the server first,
    // it would roll a recurring task using the OLD dates, and the delayed date change would then
    // overwrite the NEXT occurrence's date with the one meant for the occurrence just completed
    // (the exact family rounds 25/26 already closed for `TaskPanelBody`/`TaskRecurrence`).
    const task = makeTask({ dueAt: null });
    const patch = deferred<Task>();
    const calls: string[] = [];
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "PATCH /api/v1/tasks/:id": () => {
        calls.push("patch");
        return patch.promise;
      },
      "POST /api/v1/tasks/:id/complete": () => {
        calls.push("complete");
        return {
          task: { ...task, doneAt: new Date().toISOString() },
          rolled: null,
        };
      },
    });
    restore = api.restore;
    render(
      <Providers>
        <DetachedCompleteAndSetDate task={task} />
      </Providers>,
    );
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "set today" })); // A, held open
    fireEvent.click(screen.getByRole("button", { name: "complete" })); // B, queued behind A

    await act(async () => {});
    expect(calls).toEqual(["patch"]);

    await act(async () => {
      patch.resolve({ ...task, dueAt: "2026-09-20T12:00:00-03:00" });
    });
    // Only once the date change settles does the completion actually reach the server.
    await waitFor(() => expect(calls).toEqual(["patch", "complete"]));
  });

  test("a row's checkbox and the same task's open panel share one completion attempt, not two (round 29/31 review)", async () => {
    // NOTE: round 29 review finding: the shared write queue (rounds 25-28) only orders the
    // REQUESTS; it does not stop two DIFFERENT `useTaskActions()` instances (a row's checkbox, the
    // same task's open panel) from each minting their OWN idempotency key and sending their OWN
    // genuine completion for the SAME occurrence. Round 29's fix shared the key/lock so a SECOND
    // caller reused the first's key, relying on the server to dedupe the resulting retry. Round 31
    // (team decision: task writes centralized in `taskMutations.ts`) went further: an identical
    // intent (the SAME task, the SAME occurrence) FUSES into the exact same in-flight promise
    // (`fuse`, `taskWriteQueue.ts`), so the second caller never sends a request at all, not even a
    // deduped retry.
    const task = makeTask({ dueAt: null });
    const firstComplete = deferred<{
      task: Task;
      rolled: { nextDueAt: string } | null;
    }>();
    let calls = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/complete": () => {
        calls += 1;
        return firstComplete.promise;
      },
    });
    restore = api.restore;
    render(
      <Providers>
        <TwoCallersComplete task={task} />
      </Providers>,
    );
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "row complete" }));
    fireEvent.click(screen.getByRole("button", { name: "panel complete" }));

    // The second attempt fuses into the first's own in-flight promise, not sent independently.
    await act(async () => {});
    expect(calls).toBe(1);

    await act(async () => {
      firstComplete.resolve({
        task: { ...task, doneAt: new Date().toISOString() },
        rolled: null,
      });
    });
    // Still exactly one request, even after the fused promise settles: the second caller got the
    // SAME result, it never issued its own.
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(calls).toBe(1);
  });

  test("undoing a completion twice (once from each caller's own toast) sends a request each time; the server decides which one does anything", async () => {
    // NOTE: round 30 review finding: the row and the panel each show their OWN "Undo" toast for the
    // SAME completion (their own `useTaskActions()` instance never knew the OTHER one also
    // completed it). Rounds 30-34 gave `reopenTask`'s predecessors a client-side occurrence lock so
    // a SECOND, sequential undo click refused outright; round 35 (team decision, see decisions[])
    // deleted it, since whether that second reopen does anything is the SERVER's own eligibility
    // check now (is there still a roll on record to undo -- docs/recurrence.md), not this module's.
    // A real server would answer the second one with a 422 (exercised directly
    // in taskMutations.test.ts's "undo depois de reopen manual"); this fake, which always succeeds,
    // stands in for "the client sends it either way".
    const task = makeTask({ dueAt: null });
    const complete = deferred<{
      task: Task;
      rolled: { nextDueAt: string } | null;
    }>();
    let completeCalls = 0;
    let reopenCalls = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/complete": () => {
        completeCalls += 1;
        return complete.promise;
      },
      "POST /api/v1/tasks/:id/reopen": () => {
        reopenCalls += 1;
        return { ...task, doneAt: null };
      },
    });
    restore = api.restore;
    render(
      <Providers>
        <TwoCallersComplete task={task} />
      </Providers>,
    );
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "row complete" }));
    fireEvent.click(screen.getByRole("button", { name: "panel complete" }));
    await act(async () => {
      complete.resolve({
        task: { ...task, doneAt: new Date().toISOString() },
        rolled: null,
      });
    });
    expect(completeCalls).toBe(1);

    const undoButtons = await screen.findAllByRole("button", { name: /undo/i });
    expect(undoButtons.length).toBeGreaterThanOrEqual(2);
    // The first undo settles BEFORE the second fires, so this is past `fuse`'s in-flight window
    // (already covered by the completion test above): the second click is a genuinely separate,
    // sequential request.
    fireEvent.click(undoButtons[0] as HTMLElement);
    await waitFor(() => expect(reopenCalls).toBe(1));
    fireEvent.click(undoButtons[1] as HTMLElement);
    await act(async () => {});
    expect(reopenCalls).toBe(2);
  });

  test("the completion toast's Undo carries the completionId the server answered with (round 35 review, finding 2)", async () => {
    const task = makeTask({
      dueAt: zonedIso(today, "12:00", TZ),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () => ({
        task: {
          ...task,
          dueAt: zonedIso(addDays(today, 1), "12:00", TZ),
          updatedAt: new Date().toISOString(),
        },
        rolled: {
          previousDueAt: task.dueAt,
          nextDueAt: zonedIso(addDays(today, 1), "12:00", TZ),
        },
        completionId: "c-99",
      }),
      "POST /api/v1/tasks/:id/reopen": () => ({ ...task, doneAt: null }),
    });
    restore = api.restore;
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));

    const undo = await screen.findByRole("button", { name: /undo/i });
    fireEvent.click(undo);
    await waitFor(() =>
      expect(
        api.writes().find((w) => w.path === "/api/v1/tasks/1/reopen"),
      ).toBeTruthy(),
    );
    const reopenCall = api
      .writes()
      .find((w) => w.path === "/api/v1/tasks/1/reopen");
    expect(reopenCall?.body).toEqual({ undoCompletionId: "c-99" });
  });

  // Round 41 review, finding 2: a response with no `completionId` (the server could not identify a
  // completion for the occurrence this response is actually about) must not offer Undo at all --
  // offering it anyway would send `reopenTask` with no `undoCompletionId`, which undoes whichever
  // roll happens to be last for the task, not necessarily the one this response is even about.
  test("no completionId in the response means no Undo action, not the unrestricted one", async () => {
    const task = makeTask({
      dueAt: zonedIso(today, "12:00", TZ),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () => ({
        task: {
          ...task,
          dueAt: zonedIso(addDays(today, 1), "12:00", TZ),
          updatedAt: new Date().toISOString(),
        },
        rolled: {
          previousDueAt: task.dueAt,
          nextDueAt: zonedIso(addDays(today, 1), "12:00", TZ),
        },
        // NOTE: no `completionId` -- a stale mismatch with nothing recorded yet for the occurrence
        // asked about.
      }),
    });
    restore = api.restore;
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));

    // NOTE: the toast itself still shows (with the next date); it simply carries no action.
    await screen.findByText(/Next|Próxima/, { selector: "div" });
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
    expect(api.writes().some((w) => w.path === "/api/v1/tasks/1/reopen")).toBe(
      false,
    );
  });

  // Round 46 review: `rolled: null` plus no `completionId` is not always "already done" -- the
  // occurrence guard (docs/recurrence.md, `occurrence`) answers this SAME shape when the caller's
  // occurrence no longer matches the task's current one and nothing was recorded for it. The task
  // stays open (`doneAt` unchanged). Showing "Task completed" there is misleading (nothing was
  // recorded); a distinct "the task changed, try again" message is expected instead, with no Undo.
  test("an occurrence mismatch with nothing recorded says the task changed, not that it completed", async () => {
    const task = makeTask({
      dueAt: zonedIso(today, "12:00", TZ),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () => ({
        // NOTE: the task the guard answers is unchanged and still open -- nothing rolled, nothing
        // closed, no completion recorded for the stale occurrence this request named.
        task,
        rolled: null,
        // NOTE: no `completionId` either -- the discriminator from the plain "already completed"
        // case (round 41), where a completionId IS found for the requested occurrence.
      }),
    });
    restore = api.restore;
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));

    await screen.findByText(/changed|mudou/i);
    expect(screen.queryByText(/Completed #\d+ “|” concluída/)).toBeNull();
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
    expect(api.writes().some((w) => w.path === "/api/v1/tasks/1/reopen")).toBe(
      false,
    );
  });

  test("undo of the SECOND of two queued date picks restores the FIRST's own result, not the original stale task", async () => {
    // NOTE: round 27 review finding: `before` used to be computed synchronously from the `task`
    // argument at the moment each call was ISSUED, not from what the queue's own PRECEDING write
    // actually confirmed. Assigning Today then Tomorrow, before either response lands, both captured
    // the SAME original dateless task as "before"; undoing the SECOND toast (meant to restore
    // Today's date) sent `dueAt: null` instead, undoing the FIRST change too.
    const task = makeTask({ dueAt: null });
    const todayPatch = deferred<Task>();
    const tomorrowPatch = deferred<Task>();
    let calls = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "PATCH /api/v1/tasks/:id": (call) => {
        calls += 1;
        const body = call.body as { dueAt?: string | null };
        if (calls === 1) return todayPatch.promise;
        if (calls === 2) return tomorrowPatch.promise;
        return { ...task, dueAt: body.dueAt ?? null };
      },
    });
    restore = api.restore;
    render(
      <Providers>
        <DetachedSetDate task={task} />
      </Providers>,
    );
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "set today" }));
    fireEvent.click(screen.getByRole("button", { name: "set tomorrow" }));

    await act(async () => {
      todayPatch.resolve({ ...task, dueAt: "2026-09-20T12:00:00-03:00" });
    });
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => {
      tomorrowPatch.resolve({ ...task, dueAt: "2026-09-21T12:00:00-03:00" });
    });

    const undoButtons = await screen.findAllByRole("button", { name: /undo/i });
    fireEvent.click(undoButtons[undoButtons.length - 1] as HTMLElement);
    await waitFor(() => expect(calls).toBe(3));
    const undoBody = api.writes()[2]?.body as { dueAt?: string | null };
    expect(undoBody.dueAt).toBe("2026-09-20");
  });

  test("changeDates prefers a newer task prop over a stale queue cache as the undo baseline (round 28 review)", async () => {
    // NOTE: round 28 review finding: `dateBaselineRef`'s cache used to win UNCONDITIONALLY once a
    // write of this hook's own went through it, even after something else (a live reread, the
    // panel, another client) moved the task further than that cache knows about. Comparing
    // `updatedAt` is what lets the fresher `task` prop win here; the opposite direction (the queue's
    // own predecessor being the fresher one) is the case the test above already covers.
    const original = makeTask({
      dueAt: null,
      updatedAt: "2026-09-20T10:00:00.000Z",
    });
    const firstPatch = deferred<Task>();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "PATCH /api/v1/tasks/:id": (call) => {
        const writesSoFar = api.writes().length;
        if (writesSoFar === 1) return firstPatch.promise;
        const body = call.body as { dueAt?: string | null };
        return {
          ...original,
          dueAt: body.dueAt ?? null,
          updatedAt: "2026-09-20T12:00:00.000Z",
        };
      },
    });
    restore = api.restore;
    const { rerender } = render(
      <Providers>
        <DetachedSetDate task={original} />
      </Providers>,
    );
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "set today" }));
    await act(async () => {
      firstPatch.resolve({
        ...original,
        dueAt: "2026-09-20T12:00:00-03:00",
        updatedAt: "2026-09-20T11:00:00.000Z",
      });
    });
    await waitFor(() => expect(api.writes().length).toBe(1));

    // Something else (a live reread, the panel, another client) moved the task past what this
    // row's own queue cache knows about: a NEWER `updatedAt`, with a due date this hook never
    // wrote itself.
    const external = {
      ...original,
      dueAt: "2026-09-25T12:00:00-03:00",
      updatedAt: "2026-09-20T13:00:00.000Z",
    };
    rerender(
      <Providers>
        <DetachedSetDate task={external} />
      </Providers>,
    );

    fireEvent.click(screen.getByRole("button", { name: "set tomorrow" }));
    await waitFor(() => expect(api.writes().length).toBe(2));

    const undoButtons = await screen.findAllByRole("button", { name: /undo/i });
    fireEvent.click(undoButtons[undoButtons.length - 1] as HTMLElement);
    await waitFor(() => expect(api.writes().length).toBe(3));
    const undoBody = api.writes()[2]?.body as { dueAt?: string | null };
    // The external edit's OWN due date, not the stale cache's "2026-09-20".
    expect(undoBody.dueAt).toBe("2026-09-25");
  });

  test("completing from outside this list's provider works the same as completing from within it", async () => {
    // NOTE: `useTaskActions` outside any `<TaskListProvider>` (the task panel, in the real app)
    // falls back to the DETACHED list state. Since neither `complete()` nor the list itself keeps
    // any state of its own anymore (team review dropped `kept`, see `TaskListContext.tsx`), a
    // completion from outside a page's own provider affects a list rendered in a SEPARATE provider
    // exactly the same way one from inside it would: through the shared `invalidate()` registry.
    const task = makeTask({ dueAt: zonedIso(today, "12:00", TZ) });
    const server = { tasks: [task] };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/complete": () => {
        server.tasks = server.tasks.filter((t) => t.id !== task.id);
        return {
          task: { ...task, doneAt: new Date().toISOString() },
          rolled: null,
        };
      },
    });
    restore = api.restore;
    // NOTE: `<DetachedComplete>` is a SIBLING of the list's `<TaskListProvider>`, not nested in it,
    // to reproduce the panel sitting outside the page's own list provider while sharing the same
    // `<TasksLiveProvider>` (and so the same `invalidate()`/live-reread registry) the real app has.
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={null}>
                <TaskListProvider>
                  <View server={server} />
                </TaskListProvider>
                <DetachedComplete task={task} />
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    await act(async () => {});

    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Complete elsewhere" }),
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("link", { name: "Pagar o DAS" })).toBeNull(),
    );
  });

  test("move lists the projects, sends the chosen one, and choosing the current one writes nothing", async () => {
    const task = makeTask({ id: "1", title: "Pagar o DAS", projectId: "10" });
    const { server, api } = await setup([task], {
      "GET /api/v1/projects/tree": () => ({
        data: [
          {
            id: "10",
            title: "Financeiro",
            kind: "STANDARD",
            parentId: null,
            sortOrder: 0,
            archivedAt: null,
            mergedIntoId: null,
            merged: false,
          },
          {
            id: "20",
            title: "Operação",
            kind: "STANDARD",
            parentId: null,
            sortOrder: 1,
            archivedAt: null,
            mergedIntoId: null,
            merged: false,
          },
        ],
      }),
      "POST /api/v1/tasks/:id/move": (call) => {
        server.tasks = [];
        return {
          ...task,
          projectId: (call.body as { projectId: string }).projectId,
        };
      },
    });
    restore = api.restore;
    const openMove = async () => {
      fireEvent.keyDown(
        within(row("Pagar o DAS")).getByRole("button", {
          name: /Actions|Ações/,
        }),
        { key: "Enter" },
      );
      fireEvent.click(
        await screen.findByRole("menuitem", { name: /Move to|Mover para/ }),
      );
      return screen.findByRole("dialog", { name: /Move task|Mover tarefa/ });
    };

    let dialog = await openMove();
    fireEvent.click(
      await within(dialog).findByRole("button", { name: /Financeiro/ }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.writes()).toHaveLength(0);

    dialog = await openMove();
    await within(dialog).findByRole("button", { name: /Financeiro/ });
    fireEvent.change(within(dialog).getByRole("searchbox"), {
      target: { value: "operacao" },
    });
    expect(
      within(dialog).queryByRole("button", { name: /Financeiro/ }),
    ).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Operação/ }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    const [move] = api.writes();
    expect(move?.path).toBe("/api/v1/tasks/1/move");
    expect(move?.body).toEqual({ projectId: "20" });
    expect(move?.headers["idempotency-key"]).toBeTruthy();
    // NOTE: generous timeouts here on purpose (pre-existing flake, unrelated to this round's
    // changes): both assertions wait on `invalidate()`'s `Promise.allSettled` over every
    // registered live read settling and the DOM re-rendering, and `bun test --coverage`'s
    // instrumentation overhead alone occasionally pushes that past the default 1000ms (measured:
    // this exact test flakes under `--coverage` at a much higher rate than without it, on the
    // unmodified pre-round-5 code too; round 6 saw the earlier `findByText` below flake at its
    // own default timeout too, not just the final `waitFor`).
    await screen.findByText(/Moved to|Movida para/, {}, { timeout: 5000 });
    await waitFor(
      () =>
        expect(screen.queryByRole("link", { name: "Pagar o DAS" })).toBeNull(),
      { timeout: 5000 },
    );
  });
});

// NOTE: fazer-ai/projects#479. A toast that offers Undo names the task it acted on: with several
// on screen (ten completed in a row), "Task completed" ten times does not say which Undo is which.
describe("undo toasts name the task", () => {
  test("completing a task names it in the toast", async () => {
    const task = makeTask({ title: "Pagar o DAS" });
    const { server, api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () => {
        server.tasks = [];
        return {
          task: { ...task, doneAt: new Date().toISOString() },
          rolled: null,
          completionId: "c-1",
        };
      },
    });
    restore = api.restore;
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    expect(
      await screen.findByText(
        /^(Completed #1 “Pagar o DAS”|#1 “Pagar o DAS” concluída)$/,
      ),
    ).toBeInTheDocument();
  });

  test("a recurring task that rolls names it next to the next date", async () => {
    const due = zonedIso(today, "12:00", TZ);
    const next = zonedIso(addDays(today, 40), "12:00", TZ);
    const task = makeTask({
      title: "Pagar o DAS",
      dueAt: due,
      recurrence: {
        rrule: "FREQ=MONTHLY;BYMONTHDAY=1",
        shorthand: "monthly:1",
      } as Task["recurrence"],
    });
    const { api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () => ({
        task: { ...task, dueAt: next, updatedAt: new Date().toISOString() },
        rolled: { previousDueAt: due, nextDueAt: next },
        completionId: "c-1",
      }),
    });
    restore = api.restore;
    fireEvent.click(within(row("Pagar o DAS")).getByRole("checkbox"));
    expect(
      await screen.findByText(
        /^(Completed #1 “Pagar o DAS”\. Next|#1 “Pagar o DAS” concluída\. Próxima): /,
      ),
    ).toBeInTheDocument();
  });

  test("postponing names the task", async () => {
    const task = makeTask({
      title: "Inteiro",
      dueAt: zonedIso(today, "12:00", TZ),
    });
    const { api } = await setup([task], {
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...task,
        ...(call.body as object),
      }),
    });
    restore = api.restore;
    fireEvent.keyDown(
      within(row("Inteiro")).getByRole("button", { name: /Actions|Ações/ }),
      { key: "Enter" },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /Postpone|Adiar/ }),
    );
    expect(
      await screen.findByText(
        /^(Postponed #1 “Inteiro” to tomorrow|#1 “Inteiro” adiada para amanhã)$/,
      ),
    ).toBeInTheDocument();
  });

  test("setting a due date names the task", async () => {
    const task = makeTask({ title: "Renovar o alvará" });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...task,
        ...(call.body as object),
      }),
    });
    restore = api.restore;
    render(
      <Providers>
        <DetachedSetDate task={task} />
      </Providers>,
    );
    fireEvent.click(screen.getByRole("button", { name: "set tomorrow" }));
    expect(
      await screen.findByText(
        /^(#1 “Renovar o alvará” due amanhã|#1 “Renovar o alvará” vence amanhã)$/,
      ),
    ).toBeInTheDocument();
  });

  test("a long title is cut with an ellipsis, and markup in it shows as text", async () => {
    const long =
      `<b>Conferir</b> &amp; ${"assinar o contrato ".repeat(12)}`.trim();
    const task = makeTask({ title: long });
    const { server, api } = await setup([task], {
      "POST /api/v1/tasks/:id/complete": () => {
        server.tasks = [];
        return {
          task: { ...task, doneAt: new Date().toISOString() },
          rolled: null,
          completionId: "c-1",
        };
      },
    });
    restore = api.restore;
    fireEvent.click(within(row(long)).getByRole("checkbox"));
    const toast = await screen.findByText(
      /^(Completed #1 “<b>Conferir<\/b> &amp; assinar.*…”|#1 “<b>Conferir<\/b> &amp; assinar.*…” concluída)$/,
    );
    expect(toast.textContent?.length).toBeLessThan(long.length);
    expect(toast.querySelector("b")).toBeNull();
  });
});

// NOTE: fazer-ai/projects#463. A row's "⋯" copies the task's absolute address, next to Open, and a
// delivered row (which writes nothing) has it too.
describe("copying a task's link from its row", () => {
  const ORIGIN = "https://projects.example.com";
  type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
  const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  let copied: string[] = [];
  const stubClipboard = () => {
    copied = [];
    (window as unknown as HappyDomWindow).happyDOM.setURL(`${ORIGIN}/`);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
  };
  afterEach(() => {
    if (realClipboard)
      Object.defineProperty(navigator, "clipboard", realClipboard);
    (window as unknown as HappyDomWindow).happyDOM.setURL("about:blank");
  });

  test("Copy link sits after Open and copies the task's absolute address", async () => {
    stubClipboard();
    const task = makeTask({ id: "42", title: "Pagar o DAS" });
    const { api } = await setup([task], {});
    restore = api.restore;
    fireEvent.keyDown(
      within(row("Pagar o DAS")).getByRole("button", { name: /Actions|Ações/ }),
      { key: "Enter" },
    );
    const items = (await screen.findAllByRole("menuitem")).map(
      (item) => item.textContent ?? "",
    );
    const open = items.findIndex((label) => /^(Open|Abrir)/.test(label));
    expect(open).toBeGreaterThanOrEqual(0);
    expect(items[open + 1]).toMatch(/^(Copy link|Copiar link)/);
    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: /^(Copy link|Copiar link)/ }),
      );
    });
    expect(copied).toEqual([`${ORIGIN}/t/42`]);
    expect(
      await screen.findByText(/Link copied|Link copiado/),
    ).toBeInTheDocument();
    expect(api.writes()).toEqual([]);
  });

  // NOTE: Codex r1 on #506. A task written offline goes by a temporary id nobody else can open.
  test("a task written offline offers Copy link disabled, and copies nothing", async () => {
    stubClipboard();
    const task = makeTask({ id: "offline-abc", title: "Sem rede" });
    const { api } = await setup([task], {});
    restore = api.restore;
    fireEvent.keyDown(
      within(row("Sem rede")).getByRole("button", { name: /Actions|Ações/ }),
      { key: "Enter" },
    );
    const item = await screen.findByRole("menuitem", {
      name: /^(Copy link|Copiar link)/,
    });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      fireEvent.click(item);
    });
    expect(copied).toEqual([]);
  });
});
