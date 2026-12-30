/// <reference lib="dom" />

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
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
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import type { Status, Task } from "@/client/lib/tasks";
import type { FilterNode } from "@/shared/filter-dsl";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import {
  deferred,
  type FakeCall,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { makeTask } from "../utils/taskFixture";
import { findToast } from "../utils/toasts";

await stubModule("react-i18next", reactI18nextMock());

const { resetTaskMutationsForTests } = await import(
  "@/client/lib/taskMutations"
);

const { TaskBoard } = await import("@/client/components/board/TaskBoard");
const { ToastProvider } = await import("@/client/components/Toast");
const { MeContext } = await import("@/client/contexts/MeContext");
const { TasksLiveProvider, useTasksLive } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { SavedViewsProvider } = await import(
  "@/client/contexts/SavedViewsContext"
);
const { PROJECT_BOARD_DEFAULTS, projectFilter } = await import(
  "@/client/lib/taskBoard"
);

// NOTE: fazer-ai/projects#89, the Gantt as the third layout of the board: the same search as the list
// and the Kanban, bars that move and stretch by whole days through a PATCH of the dates, drawn ahead
// of the answer and put back when it fails, arrows for BLOCKS and PRECEDES, subtasks nested, the
// tasks with no date listed apart, and a keyboard path with a confirm step.

const SP = "America/Sao_Paulo";
// NOTE: the chart reads today when it renders and these expectations are written from TODAY, so the
// clock is fixed: read from the wall clock at load, the two straddle a midnight in São Paulo and the
// bars land a day off (fazer-ai/projects#96).
const NOW = new Date("2026-06-15T15:00:00-03:00");
const TODAY = "2026-06-15";

const STATUSES: Status[] = [
  {
    id: "2",
    workflowId: "1",
    name: "A fazer",
    category: "TODO",
    color: null,
    sortOrder: 2048,
    isDefault: true,
    externalId: null,
  },
];

function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
const day = (offset: number) => `${addDays(TODAY, offset)}T12:00:00-03:00`;

function link(
  id: string,
  kind: string,
  direction: "out" | "in",
  other: string,
): Task["links"][number] {
  return {
    id,
    kind,
    direction,
    task: { id: other, title: other, projectId: "8", doneAt: null },
    createdAt: "2026-09-01T12:00:00.000Z",
  } as Task["links"][number];
}

function task(id: string, title: string, extra: Partial<Task> = {}): Task {
  return makeTask({
    id,
    title,
    projectId: "8",
    project: { id: "8", title: "Curso", kind: "STANDARD" },
    statusId: "2",
    status: {
      id: "2",
      workflowId: "1",
      name: "A fazer",
      category: "TODO",
      color: null,
    },
    sortOrder: Number(id) * 1024,
    ...extra,
  });
}

let server: Task[];
let failWrites: boolean;
let patchGate: Promise<void> | null;
let api: ReturnType<typeof installFakeApi>;

function matches(t: Task, node: FilterNode): boolean {
  if ("and" in node) return node.and.every((child) => matches(t, child));
  if ("or" in node) return node.or.some((child) => matches(t, child));
  if ("not" in node) return !matches(t, node.not);
  switch (node.field) {
    case "project":
      return t.projectId === node.value;
    case "done":
      return (t.doneAt !== null) === node.value;
    case "assignee":
      return t.assignees.length > 0;
    case "text":
      return t.title.toLowerCase().includes(String(node.value).toLowerCase());
    default:
      throw new Error(`unexpected filter field ${node.field}`);
  }
}

// NOTE: what the real API does with a date PATCH: a `YYYY-MM-DD` becomes noon in the task's zone,
// an instant is kept.
function answered(value: string | null): string | null {
  if (value === null) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00-03:00` : value;
}

function routes() {
  return {
    "GET /api/v1/views/counts": () => ({
      overdue: 0,
      today: 0,
      inProgress: 0,
      upcoming: 0,
    }),
    "GET /api/v1/statuses": () => ({ data: STATUSES }),
    "GET /api/v1/labels": () => ({ data: [] }),
    "GET /api/v1/people": () => ({ data: [] }),
    "GET /api/v1/saved-views": () => ({ data: [] }),
    "POST /api/v1/tasks/search": (call: FakeCall) => {
      const body = call.body as { filter?: FilterNode };
      const found = [...server]
        .filter((t) => (body.filter ? matches(t, body.filter) : true))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      return { data: found, total: found.length, limit: 200, offset: 0 };
    },
    "PATCH /api/v1/tasks/:id": async (call: FakeCall) => {
      if (patchGate) await patchGate;
      if (failWrites) return reply(422, { error: "Não deu." });
      const id = call.path.split("/").pop() as string;
      const patch = call.body as { startAt?: string; dueAt?: string };
      server = server.map((t) =>
        t.id === id
          ? {
              ...t,
              ...("startAt" in patch
                ? { startAt: answered(patch.startAt ?? null) }
                : {}),
              ...("dueAt" in patch
                ? { dueAt: answered(patch.dueAt ?? null) }
                : {}),
            }
          : t,
      );
      return server.find((t) => t.id === id);
    },
  };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

let live: () => Promise<void> = async () => {};
function LiveHandle() {
  const { invalidate } = useTasksLive();
  live = invalidate;
  return null;
}

function renderBoard(url = "/p/8?layout=gantt") {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:id",
        element: (
          <>
            <TaskBoard
              baseFilter={projectFilter("8")}
              defaults={PROJECT_BOARD_DEFAULTS}
              projectId="8"
              showProject={false}
            />
            <LocationProbe />
          </>
        ),
      },
      { path: "*", element: <LocationProbe /> },
    ],
    { initialEntries: [url] },
  );
  render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MeContext.Provider
          value={{ me: undefined, timezone: SP, refresh: async () => {} }}
        >
          <TasksLiveProvider enabled socket={null}>
            <LiveHandle />
            <SavedViewsProvider>
              <RouterProvider router={router} />
            </SavedViewsProvider>
          </TasksLiveProvider>
        </MeContext.Provider>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
  return router;
}

function bar(title: string): HTMLElement {
  return screen.getByRole("button", { name: new RegExp(`^${title}, `) });
}

function patches(): Array<{ id: string; body: unknown }> {
  return api.calls
    .filter((call) => call.method === "PATCH")
    .map((call) => ({
      id: call.path.split("/").pop() as string,
      body: call.body,
    }));
}

function searchBodies(): unknown[] {
  return api.calls
    .filter((call) => call.path === "/api/v1/tasks/search")
    .map((call) => call.body);
}

// NOTE: happy-dom lays nothing out, so the chart measures no day and falls back to its own width:
// 10 steps of a 4px spacing, 40px a day at the day scale.
const DAY = 40;

async function drag(target: HTMLElement, dx: number) {
  fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 100 });
  fireEvent.pointerMove(target, { pointerId: 1, clientX: 100 + dx / 2 });
  fireEvent.pointerMove(target, { pointerId: 1, clientX: 100 + dx });
  fireEvent.pointerUp(target, { pointerId: 1, clientX: 100 + dx });
  fireEvent.click(target);
}

// NOTE: a laid-out probe for the tests that need real sizes: happy-dom lays nothing out, so this
// answers the width a day would have at the comfortable density (4.8px spacing) for the scale of the
// chart the probe sits in, and a row of 32px. Restored after each test.
const COMFORTABLE_DAY = { day: 48, week: 19.2, month: 9.6 } as const;
let restoreProbe: (() => void) | null = null;
function layOutProbe() {
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (!this.hasAttribute("data-gantt-probe")) return original.call(this);
    const scale = (this.closest("[data-gantt-scale]") as HTMLElement | null)
      ?.dataset.ganttScale as keyof typeof COMFORTABLE_DAY | undefined;
    const width = COMFORTABLE_DAY[scale ?? "day"];
    return {
      width,
      height: 32,
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: 32,
      toJSON() {},
    } as DOMRect;
  };
  // NOTE: the real method is inherited from Element.prototype; leaving an own copy on
  // HTMLElement.prototype would shadow any later test's stub on Element.prototype.
  restoreProbe = () => {
    delete (HTMLElement.prototype as { getBoundingClientRect?: unknown })
      .getBoundingClientRect;
  };
}

beforeEach(() => {
  setSystemTime(NOW);
  localStorage.clear();
  resetTaskMutationsForTests();
  failWrites = false;
  patchGate = null;
  server = [
    task("1", "Roteiro", {
      startAt: day(-3),
      dueAt: day(-1),
      links: [link("11", "PRECEDES", "out", "2")],
    }),
    task("2", "Gravar", {
      startAt: day(0),
      dueAt: day(4),
      links: [
        link("11", "FOLLOWS", "in", "1"),
        link("21", "BLOCKS", "out", "5"),
        link("31", "PARENT_OF", "in", "3"),
      ],
    }),
    task("3", "Aula", {
      startAt: day(0),
      dueAt: day(1),
      links: [link("31", "SUBTASK_OF", "out", "2")],
    }),
    task("4", "Definir preço"),
    task("5", "Editar", {
      startAt: day(5),
      dueAt: day(8),
      links: [link("21", "BLOCKED_BY", "in", "2")],
    }),
    task("6", "Métricas", {
      dueAt: day(2),
      recurrence: {
        rrule: "FREQ=WEEKLY",
        shorthand: "weekly",
        dtstart: addDays(TODAY, 2),
        timezone: SP,
        offsetDays: 0,
        mode: "CALENDAR",
        lastRolledAt: null,
      } as Task["recurrence"],
    }),
    task("7", "Outra", {
      dueAt: day(1),
      projectId: "99",
      project: { id: "99", title: "X", kind: "STANDARD" },
    }),
  ];
  api = installFakeApi(routes());
});

afterEach(() => {
  setSystemTime();
  cleanup();
  restoreProbe?.();
  restoreProbe = null;
  api.restore();
});

describe("the Gantt layout", () => {
  test("shows the same tasks and total as the list and the Kanban of the same filter: dated ones on the chart, the rest under No date", async () => {
    const router = renderBoard("/p/8?layout=list");
    await waitFor(() =>
      expect(screen.getAllByText("6 tasks").length).toBeGreaterThan(0),
    );
    const listed = within(screen.getByRole("list", { name: "Tasks" }))
      .getAllByRole("link")
      .map((row) => row.textContent);

    fireEvent.click(screen.getByRole("radio", { name: "Gantt" }));
    await waitFor(() =>
      expect(
        screen.getByRole("region", { name: "Gantt chart" }),
      ).toBeInTheDocument(),
    );
    expect(router.state.location.search).toBe("?layout=gantt");
    expect(screen.getAllByText("6 tasks").length).toBeGreaterThan(0);
    const onChart = within(
      screen.getByRole("list", { name: "Tasks on the chart" }),
    )
      .getAllByRole("button")
      .filter((row) => row.hasAttribute("data-gantt-label"))
      .map((row) => row.textContent);
    const undated = within(screen.getByRole("list", { name: "No date" }))
      .getAllByRole("link")
      .map((row) => row.textContent);
    expect([...onChart, ...undated].sort()).toEqual([...listed].sort());
    expect(undated).toEqual(["Definir preço"]);
    expect(
      screen.getByRole("heading", { name: "No date (1)" }),
    ).toBeInTheDocument();
    // NOTE: one search, the same body, whichever layout asked.
    const bodies = searchBodies();
    expect(bodies[bodies.length - 1]).toEqual(bodies[0]);

    fireEvent.click(screen.getByRole("radio", { name: "Kanban" }));
    await waitFor(() =>
      expect(screen.getAllByText("6 tasks").length).toBeGreaterThan(0),
    );
  });

  test("a long No date list scrolls in its own box, capped, so it never squeezes the chart out of the board", async () => {
    // NOTE: happy-dom lays nothing out; measured in a browser, 40 undated tasks left the chart at
    // zero height before the cap. What is pinned here is the cap and the scroll.
    renderBoard();
    const section = await waitFor(() =>
      screen.getByRole("region", { name: "No date" }),
    );
    expect(section.className).toContain("overflow-y-auto");
    expect(section.className).toMatch(/\bmax-h-\[40%\]/);
    expect(section.className).toContain("min-h-0");
    expect(section.className).not.toContain("shrink-0");
    // NOTE: inside the capped box the list keeps its height and the box scrolls; a list allowed to
    // shrink (it clips its overflow) would cut rows off instead, out of reach.
    const list = within(section).getByRole("list", { name: "No date" });
    expect(list.className).toMatch(/\bshrink-0\b/);
  });

  test("a bar whose date write is still in flight is marked busy and cannot be moved again until it lands", async () => {
    const gate = deferred();
    patchGate = gate.promise;
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    await drag(bar("Gravar"), 2 * DAY + 5);
    await waitFor(() => expect(patches()).toHaveLength(1));
    const busy = bar("Gravar");
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    const start = busy.dataset.start;
    fireEvent.pointerDown(busy, { button: 0, pointerId: 2, clientX: 100 });
    fireEvent.pointerMove(busy, { pointerId: 2, clientX: 100 + DAY + 5 });
    // NOTE: nothing moves on screen, so nothing is dropped in silence afterwards.
    expect(bar("Gravar").dataset.start).toBe(start);
    fireEvent.pointerUp(bar("Gravar"), {
      pointerId: 2,
      clientX: 100 + DAY + 5,
    });
    fireEvent.keyDown(bar("Gravar"), { key: "ArrowRight" });
    expect(bar("Gravar").dataset.start).toBe(start);
    expect(
      document.querySelector("p.sr-only[role='status']")?.textContent,
    ).toBe("");
    expect(patches()).toHaveLength(1);
    gate.resolve();
    await waitFor(() =>
      expect(bar("Gravar").getAttribute("aria-busy")).toBeNull(),
    );
  });

  // NOTE: fazer-ai/projects#686. The layout switch would unmount the chart and drop the edit.
  test("v waits for a bar being moved, by the arrows or the pointer, and answers once it is let go", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const gantt = () => screen.getByRole("radio", { name: "Gantt" });
    fireEvent.keyDown(bar("Gravar"), { key: "ArrowRight" });
    fireEvent.keyDown(bar("Gravar"), { key: "v" });
    expect(gantt()).toBeChecked();
    fireEvent.keyDown(bar("Gravar"), { key: "Escape" });
    fireEvent.pointerDown(bar("Gravar"), {
      button: 0,
      pointerId: 1,
      clientX: 100,
    });
    fireEvent.keyDown(document.body, { key: "v" });
    expect(gantt()).toBeChecked();
    fireEvent.pointerUp(bar("Gravar"), { pointerId: 1, clientX: 100 });
    fireEvent.keyDown(document.body, { key: "v" });
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: "List" })).toBeChecked(),
    );
  });

  test("a subtask is nested right under its parent, and BLOCKS and PRECEDES are drawn as arrows between the bars", async () => {
    renderBoard();
    const rows = await waitFor(() =>
      within(screen.getByRole("list", { name: "Tasks on the chart" }))
        .getAllByRole("button")
        .filter((row) => row.hasAttribute("data-gantt-label")),
    );
    expect(rows.map((row) => row.textContent)).toEqual([
      "Roteiro",
      "Gravar",
      "Aula",
      "Editar",
      "Métricas",
    ]);
    const indent = (name: string) =>
      (rows.find((row) => row.textContent === name) as HTMLElement).style
        .paddingLeft;
    expect(indent("Aula")).toBe("calc(var(--spacing) * 7)");
    expect(indent("Gravar")).toBe("calc(var(--spacing) * 3)");
    const arrows = [
      ...document.querySelectorAll<SVGPathElement>("path[data-link]"),
    ].map((path) => [path.dataset.link, path.dataset.kind]);
    expect(arrows).toEqual([
      ["1->2", "PRECEDES"],
      ["2->5", "BLOCKS"],
    ]);
  });

  test("a bar is named by its title and dates, a milestone by its due, a recurring one says only this occurrence moves", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    expect(bar("Gravar").getAttribute("aria-label")).toMatch(
      /^Gravar, from .+ to .+$/,
    );
    expect(bar("Métricas").getAttribute("aria-label")).toMatch(
      /^Métricas, due .+, recurring, this occurrence only$/,
    );
    expect(bar("Métricas").dataset.ganttBar).toBe("milestone");
  });

  // NOTE: fazer-ai/projects#260, Codex r5 on #262. A task under review is marked wherever a board
  // lists it, the Gantt included: its row here is not a `TaskRow`, so it carries the mark itself,
  // by the title, and the bar's name says it too.
  test("a task under review is marked on its row and named so on its bar; one with no request is not", async () => {
    const review = {
      id: "50",
      approver: {
        id: "2",
        handle: "lucas",
        name: "Lucas",
        kind: "HUMAN",
        ownerId: null,
        avatarUrl: null,
      },
      requestedBy: {
        id: "1",
        handle: "gabriel",
        name: "Gabriel",
        kind: "HUMAN",
        ownerId: null,
      },
      requestedAt: new Date(
        NOW.getTime() - 3 * 86_400_000 - 60_000,
      ).toISOString(),
      note: null,
    };
    server = server.map((t) =>
      t.title === "Gravar" ? ({ ...t, review } as Task) : t,
    );
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const row = (title: string) => bar(title).closest("li");
    const mark = row("Gravar")?.querySelector("[data-review]");
    expect(mark).not.toBeNull();
    expect(mark?.textContent).toMatch(/with Lucas for 3 days/);
    expect(bar("Gravar").getAttribute("aria-label")).toMatch(
      /^Gravar, from .+ to .+, In review with Lucas for 3 days$/,
    );
    expect(row("Métricas")?.querySelector("[data-review]")).toBeNull();
    expect(bar("Métricas").getAttribute("aria-label")).not.toMatch(/review/);
  });

  test("a bar says the year of a date outside this year, and always on a bar cut at the edge or crossing a year, in its name and in what the keyboard announces", async () => {
    // NOTE: Codex r5 on #101: the header is hidden from screen readers, so a milestone on
    // 9999-01-01 was announced as "due Jan 1".
    const year = Number(TODAY.slice(0, 4));
    server.push(
      task("8", "Marco distante", { dueAt: "9999-01-01T12:00:00-03:00" }),
      task("9", "Virada", {
        startAt: `${year}-12-30T12:00:00-03:00`,
        dueAt: `${year + 1}-01-02T12:00:00-03:00`,
      }),
      task("10", "Ano que vem", { dueAt: `${year + 1}-03-10T12:00:00-03:00` }),
      task("11", "Desde sempre", {
        startAt: "1900-01-01T12:00:00-03:00",
        dueAt: `${TODAY}T12:00:00-03:00`,
      }),
    );
    renderBoard();
    await waitFor(() => expect(bar("Marco distante")).toBeInTheDocument());
    const name = (title: string) => bar(title).getAttribute("aria-label") ?? "";
    expect(name("Marco distante")).toMatch(/^Marco distante, due .*9999/);
    expect(name("Virada")).toMatch(
      new RegExp(`^Virada, from .*${year}.* to .*${year + 1}`),
    );
    expect(name("Ano que vem")).toMatch(new RegExp(`due .*${year + 1}`));
    expect(name("Desde sempre")).toMatch(
      new RegExp(`^Desde sempre, from .*1900.* to .*${year}`),
    );
    // NOTE: a bar of this year, inside the chart, keeps the short form.
    expect(name("Gravar")).not.toMatch(new RegExp(String(year)));

    const far = bar("Marco distante");
    far.focus();
    fireEvent.keyDown(far, { key: "ArrowLeft" });
    await waitFor(() =>
      expect(
        document.querySelector("p.sr-only[role='status']")?.textContent,
      ).toMatch(/9998/),
    );
  });

  test("dragging a bar moves both dates by whole days in one PATCH, drawn ahead of the answer, and the board rereads", async () => {
    const gate = deferred();
    patchGate = gate.promise;
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const searches = searchBodies().length;
    await drag(bar("Gravar"), 2 * DAY + 5);
    await waitFor(() => expect(patches()).toHaveLength(1));
    // NOTE: moved on screen before the write answers.
    expect(bar("Gravar").dataset.start).toBe(addDays(TODAY, 2));
    expect(bar("Gravar").dataset.end).toBe(addDays(TODAY, 6));
    expect(patches()).toEqual([
      {
        id: "2",
        body: { startAt: addDays(TODAY, 2), dueAt: addDays(TODAY, 6) },
      },
    ]);
    // NOTE: the pointer that moved the bar does not also open the task.
    expect(screen.getByTestId("location").textContent).toBe(
      "/p/8?layout=gantt",
    );
    gate.resolve();
    await waitFor(() =>
      expect(searchBodies().length).toBeGreaterThan(searches),
    );
    expect(bar("Gravar").dataset.start).toBe(addDays(TODAY, 2));
  });

  test("pulling an end changes only that date, never past the other end", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const end = bar("Gravar").querySelector('[data-edge="end"]') as HTMLElement;
    await drag(end, 3 * DAY);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({
      id: "2",
      body: { dueAt: addDays(TODAY, 7) },
    });

    const start = bar("Editar").querySelector(
      '[data-edge="start"]',
    ) as HTMLElement;
    await drag(start, 10 * DAY);
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]).toEqual({
      id: "5",
      body: { startAt: addDays(TODAY, 8) },
    });
  });

  test("a recurring task's bar moves its current occurrence with a PATCH of the due date alone", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Métricas")).toBeInTheDocument());
    await drag(bar("Métricas"), DAY);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({
      id: "6",
      body: { dueAt: addDays(TODAY, 3) },
    });
    expect(api.calls.some((call) => call.path.includes("/recurrence"))).toBe(
      false,
    );
  });

  test("a failed write puts the bar back and says why", async () => {
    failWrites = true;
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    await drag(bar("Gravar"), DAY);
    expect(
      await findToast("Could not change the dates of “Gravar”. Não deu."),
    ).toBeInTheDocument();
    await waitFor(() => expect(bar("Gravar").dataset.start).toBe(TODAY));
  });

  test("with the keyboard, arrows move the focused bar a day at a time on screen, Enter writes it and Escape drops it", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const gravar = bar("Gravar");
    gravar.focus();
    fireEvent.keyDown(gravar, { key: "ArrowRight" });
    fireEvent.keyDown(gravar, { key: "ArrowRight" });
    expect(gravar.dataset.start).toBe(addDays(TODAY, 2));
    expect(patches()).toEqual([]);
    expect(
      screen.getByText(
        /^Gravar, from .+ to .+; Enter to save, Escape to cancel\.$/,
      ),
    ).toBeInTheDocument();
    fireEvent.keyDown(gravar, { key: "Escape" });
    expect(bar("Gravar").dataset.start).toBe(TODAY);
    expect(patches()).toEqual([]);

    fireEvent.keyDown(gravar, { key: "ArrowLeft" });
    fireEvent.keyDown(gravar, { key: "Enter" });
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({
      id: "2",
      body: { startAt: addDays(TODAY, -1), dueAt: addDays(TODAY, 3) },
    });

    // NOTE: Shift stretches the end instead of moving the bar.
    const editar = bar("Editar");
    editar.focus();
    fireEvent.keyDown(editar, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(editar, { key: "Enter" });
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]).toEqual({
      id: "5",
      body: { dueAt: addDays(TODAY, 9) },
    });
  });

  test("a finger's wobble on a narrow day is a tap that opens the task, not a move", async () => {
    // NOTE: at the month scale a day is 8px, so 5px would round to a day without a slop.
    renderBoard("/p/8?layout=gantt&scale=month");
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    await drag(bar("Gravar"), 5);
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/2"),
    );
    expect(patches()).toEqual([]);
  });

  test("after a finger drag, which the browser follows with no click, the next tap still opens the task", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const target = bar("Gravar");
    fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 100 + DAY + 5 });
    fireEvent.pointerUp(target, { pointerId: 1, clientX: 100 + DAY + 5 });
    await waitFor(() => expect(patches()).toHaveLength(1));
    fireEvent.pointerDown(bar("Gravar"), {
      button: 0,
      pointerId: 2,
      clientX: 50,
    });
    fireEvent.pointerUp(bar("Gravar"), { pointerId: 2, clientX: 51 });
    fireEvent.click(bar("Gravar"));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/2"),
    );
  });

  test("a drag that goes out and comes back writes nothing and does not open the task", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const target = bar("Gravar");
    fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 100 + 2 * DAY });
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 101 });
    fireEvent.pointerUp(target, { pointerId: 1, clientX: 101 });
    fireEvent.click(target);
    // NOTE: a write draws the bar at its new dates before it is sent, in the same event, so a bar
    // still on its own dates is a write that was never started; no delay can prove a negative.
    expect(bar("Gravar").dataset.start).toBe(TODAY);
    expect(patches()).toEqual([]);
    expect(screen.getByTestId("location").textContent).toBe(
      "/p/8?layout=gantt",
    );
  });

  test("a chart that appears later, when an undated view gains a date, still measures its days: a 3-day drag writes 3 days", async () => {
    layOutProbe();
    const dated = server;
    server = dated.map((t) => ({ ...t, startAt: null, dueAt: null }));
    renderBoard();
    await waitFor(() =>
      expect(
        screen.getByRole("region", { name: "No date" }),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByRole("region", { name: "Gantt chart" })).toBeNull();
    // NOTE: fazer-ai/projects#1343. The No date list says it alone, with the board's whole height, and
    // scrolls in its own box.
    expect(screen.queryByText(/No task here has a date yet/)).toBeNull();
    const undated = screen.getByRole("region", { name: "No date" });
    expect(undated.className).not.toContain("max-h-[40%]");
    expect(undated.className.split(" ")).toEqual(
      expect.arrayContaining(["overflow-y-auto", "min-h-0", "flex-1"]),
    );
    server = dated;
    await act(async () => {
      await live();
    });
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    // NOTE: the same box, still the scroller, now capped under the chart: the rows window bound to it
    // when the list mounted keeps scrolling the list that shows (Codex r5 on #1344).
    expect(screen.getByRole("region", { name: "No date" })).toBe(undated);
    expect(undated.className.split(" ")).toEqual(
      expect.arrayContaining(["overflow-y-auto", "max-h-[40%]", "min-h-0"]),
    );
    await drag(bar("Gravar"), 3 * COMFORTABLE_DAY.day + 5);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({
      id: "2",
      body: { startAt: addDays(TODAY, 3), dueAt: addDays(TODAY, 7) },
    });
  });

  test("opens scrolled to just before today at the measured width of the current scale, and again after a scale change", async () => {
    layOutProbe();
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const chart = screen.getByRole("region", { name: "Gantt chart" });
    // NOTE: the day scale pads 3 days before the earliest bar (Roteiro, 3 days ago): today is day 6.
    await waitFor(() =>
      expect(chart.scrollLeft).toBe((6 - 2) * COMFORTABLE_DAY.day),
    );
    fireEvent.click(screen.getByRole("button", { name: "Display" }));
    fireEvent.click(await screen.findByRole("radio", { name: "Month" }));
    await waitFor(() => expect(chart.dataset.ganttScale).toBe("month"));
    const start = new Date(
      `${addDays(TODAY, -3 - 14).slice(0, 7)}-01T00:00:00Z`,
    );
    const todayOffset = Math.round(
      (new Date(`${TODAY}T00:00:00Z`).getTime() - start.getTime()) / 86_400_000,
    );
    await waitFor(() =>
      expect(chart.scrollLeft).toBeCloseTo(
        Math.max(0, (todayOffset - 2) * COMFORTABLE_DAY.month),
        5,
      ),
    );
  });

  test("a bar too short for its two resize handles keeps an area to move it: at the month scale a one-day bar only moves", async () => {
    server.push(task("8", "Curta", { startAt: day(1), dueAt: day(1) }));
    renderBoard("/p/8?layout=gantt&scale=month");
    await waitFor(() => expect(bar("Curta")).toBeInTheDocument());
    expect(bar("Curta").querySelector("[data-edge]")).toBeNull();
    // NOTE: a bar with room keeps both handles.
    expect(bar("Gravar").querySelectorAll("[data-edge]")).toHaveLength(2);
  });

  test("a long bar wholly past the reach is drawn as one day at the edge and, too short for handles there, only moves", async () => {
    // NOTE: Codex r4 on #101: the handles were decided on the task's own two months, not on the one
    // day drawn at the edge, and at the month scale they covered the whole bar.
    server.push(
      task("8", "Longe", {
        startAt: `${addDays(TODAY, 4000)}T12:00:00-03:00`,
        dueAt: `${addDays(TODAY, 4060)}T12:00:00-03:00`,
      }),
    );
    renderBoard("/p/8?layout=gantt&scale=month");
    await waitFor(() => expect(bar("Longe")).toBeInTheDocument());
    expect(bar("Longe").dataset.ganttCut).toBe("after");
    expect(bar("Longe").querySelector("[data-edge]")).toBeNull();
  });

  test("each row's title comes right before its bar, so Tab goes title, bar, next title, next bar", async () => {
    // NOTE: Codex r4 on #101: every title came before every bar, so on a long chart Tab walked the
    // titles down to the end, the window followed, and the bars at the top were gone before the
    // focus could reach them.
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const chart = screen.getByRole("region", { name: "Gantt chart" });
    const focusable = Array.from(
      chart.querySelectorAll<HTMLElement>("button"),
      (button) =>
        button.hasAttribute("data-gantt-bar")
          ? `bar:${button.getAttribute("aria-label")?.split(",")[0]}`
          : `title:${button.textContent}`,
    );
    const order = ["Roteiro", "Gravar", "Aula", "Editar", "Métricas"];
    const pairs = focusable.flatMap((entry, index) =>
      entry.startsWith("title:")
        ? [[entry.slice(6), focusable[index + 1]]]
        : [],
    );
    for (const title of order) {
      expect(pairs).toContainEqual([title, `bar:${title}`]);
    }
  });

  test("pulling the start of a task with only a start date moves it on screen just as it is saved", async () => {
    server.push(task("8", "Início", { startAt: day(2) }));
    const gate = deferred();
    patchGate = gate.promise;
    renderBoard();
    await waitFor(() => expect(bar("Início")).toBeInTheDocument());
    const edge = bar("Início").querySelector(
      "[data-edge='start']",
    ) as HTMLElement;
    fireEvent.pointerDown(edge, { button: 0, pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(bar("Início"), {
      pointerId: 1,
      clientX: 100 - 2 * DAY - 5,
    });
    // NOTE: mid-drag, the preview is the move the write will make, not a stretch.
    expect(bar("Início").dataset.start).toBe(addDays(TODAY, 0));
    expect(bar("Início").dataset.end).toBe(addDays(TODAY, 0));
    fireEvent.pointerUp(bar("Início"), {
      pointerId: 1,
      clientX: 100 - 2 * DAY - 5,
    });
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({
      id: "8",
      body: { startAt: addDays(TODAY, 0) },
    });
    expect(bar("Início").dataset.start).toBe(addDays(TODAY, 0));
    expect(bar("Início").dataset.end).toBe(addDays(TODAY, 0));
    gate.resolve();
  });

  test("a long chart renders only the rows in view and brings the others in as it scrolls", async () => {
    // NOTE: a 320px tall chart of 200 tasks; the rows are 32px (the fallback happy-dom gets).
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-gantt-scale") ? 320 : 0;
      },
    });
    try {
      server = Array.from({ length: 200 }, (_, n) =>
        task(String(100 + n), `Tarefa ${n + 1}`, {
          startAt: day(n % 20),
          dueAt: day((n % 20) + 2),
        }),
      );
      renderBoard();
      await waitFor(() => expect(bar("Tarefa 1")).toBeInTheDocument());
      const bars = () => document.querySelectorAll("[data-gantt-bar]").length;
      expect(bars()).toBeLessThan(40);
      expect(
        screen.queryByRole("button", { name: /^Tarefa 150, / }),
      ).toBeNull();
      const labels = within(
        screen.getByRole("list", { name: "Tasks on the chart" }),
      ).getAllByRole("listitem");
      expect(labels[0]?.getAttribute("aria-setsize")).toBe("200");
      const chart = screen.getByRole("region", { name: "Gantt chart" });
      chart.scrollTop = 149 * 32;
      fireEvent.scroll(chart);
      await waitFor(() => expect(bar("Tarefa 150")).toBeInTheDocument());
      expect(screen.queryByRole("button", { name: /^Tarefa 1, / })).toBeNull();
      expect(bars()).toBeLessThan(40);
    } finally {
      // NOTE: clientHeight lives on Element.prototype; the override sits on HTMLElement.prototype, so
      // dropping it restores the real getter (and restores a descriptor if one was there).
      if (original) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", original);
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number })
          .clientHeight;
      }
    }
  });

  test("a milestone on 9999-01-01 and one on 1900-01-01 open quickly: the chart stops three years from today, cut at the edge, and the header mounts only the days around the view", async () => {
    // NOTE: Codex r3 on #101: the API takes any date, and the chart built and mounted a header cell
    // for every day between the two (about 2.9 million) and froze the tab. A 960px wide chart at
    // 48px a day.
    layOutProbe();
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientWidth",
    );
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-gantt-scale") ? 960 : 0;
      },
    });
    try {
      server = [
        ...server.map((t) =>
          t.id === "1"
            ? { ...t, links: [...t.links, link("81", "PRECEDES", "out", "8")] }
            : t,
        ),
        task("8", "Marco distante", {
          dueAt: "9999-01-01T12:00:00-03:00",
          links: [link("81", "FOLLOWS", "in", "1")],
        }),
        task("9", "Marco antigo", { dueAt: "1900-01-01T12:00:00-03:00" }),
      ];
      const started = performance.now();
      renderBoard();
      await waitFor(() => expect(bar("Marco distante")).toBeInTheDocument());
      expect(performance.now() - started).toBeLessThan(3000);

      const chart = screen.getByRole("region", { name: "Gantt chart" });
      const [from, to] = (chart.dataset.ganttRange as string).split("/");
      expect(from).toBe(addDays(TODAY, -1096 - 3));
      expect(to).toBe(addDays(TODAY, 1096 + 3));
      const units = () => chart.querySelectorAll("[data-gantt-unit]");
      expect(units().length).toBeGreaterThan(0);
      expect(units().length).toBeLessThan(200);

      // NOTE: each far milestone sits on its edge, marked, and is still named by its own date.
      expect(bar("Marco distante").dataset.ganttCut).toBe("after");
      expect(bar("Marco distante").dataset.start).toBe("9999-01-01");
      expect(bar("Marco antigo").dataset.ganttCut).toBe("before");
      expect(bar("Roteiro").dataset.ganttCut).toBeUndefined();
      expect(
        bar("Marco distante").querySelector("[data-gantt-cut-mark='after']"),
      ).not.toBeNull();
      // NOTE: and the arrow to it ends at that edge, not centuries to the right.
      const arrow = chart.querySelector("[data-link='1->8']") as SVGElement;
      const xs = (arrow.getAttribute("d") ?? "")
        .split(/[MHV ]+/)
        .filter(Boolean)
        .map(Number);
      expect(Math.max(...xs)).toBeLessThan(
        (2 * 1096 + 7) * COMFORTABLE_DAY.day,
      );

      // NOTE: scrolled to the far end, the header follows and stays as small.
      const dayCells = () =>
        Array.from(
          chart.querySelectorAll<HTMLElement>("[data-gantt-unit='bottom']"),
          (cell) => cell.textContent ?? "",
        );
      const before = dayCells();
      chart.scrollLeft = (2 * 1096 + 6) * COMFORTABLE_DAY.day - 960;
      fireEvent.scroll(chart);
      await waitFor(() => expect(dayCells()).not.toEqual(before));
      expect(units().length).toBeLessThan(200);
    } finally {
      if (original) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", original);
      } else {
        delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      }
    }
  });

  test("the row after the focused one is mounted as soon as the focus lands, so a quick Tab never falls off the window", async () => {
    // NOTE: found in a browser while checking Codex r4: the window follows the scroll a frame later,
    // so two Tabs inside one frame (a held key on a slow phone) reached the last mounted bar and
    // then left the chart. The focused row and its neighbours are mounted in the focus event itself,
    // and the focused row stays mounted when the chart scrolls away from it.
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientHeight",
    );
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-gantt-scale") ? 320 : 0;
      },
    });
    try {
      server = Array.from({ length: 200 }, (_, n) =>
        task(String(100 + n), `Tarefa ${n + 1}`, {
          startAt: day(n % 20),
          dueAt: day((n % 20) + 2),
        }),
      );
      renderBoard();
      await waitFor(() => expect(bar("Tarefa 1")).toBeInTheDocument());
      const titles = () =>
        Array.from(
          document.querySelectorAll<HTMLElement>("[data-gantt-label]"),
          (title) => title.textContent ?? "",
        );
      const last = titles().at(-1) as string;
      const next = `Tarefa ${Number(last.split(" ")[1]) + 1}`;
      expect(titles()).not.toContain(next);
      const lastBar = bar(last);
      act(() => lastBar.focus());
      expect(titles()).toContain(next);

      // NOTE: scrolled far away, the focused bar is still there, focused.
      const chart = screen.getByRole("region", { name: "Gantt chart" });
      chart.scrollTop = 150 * 32;
      fireEvent.scroll(chart);
      await waitFor(() => expect(bar("Tarefa 150")).toBeInTheDocument());
      expect(document.activeElement).toBe(lastBar);
      expect(lastBar.isConnected).toBe(true);
    } finally {
      if (original) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", original);
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number })
          .clientHeight;
      }
    }
  });

  test("a bar that takes the focus while hidden under the title column or the header is scrolled out beside them", async () => {
    // NOTE: Codex r6 on #101: scrolled right, a bar can sit inside the chart's box but wholly under
    // the opaque title column, where the browser's own focus scroll leaves it. The layout here: the
    // title column ends at 256px and the header at 48px; the bar sits at 100px across and 20px down.
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const chart = screen.getByRole("region", { name: "Gantt chart" });
    chart.scrollLeft = 1000;
    chart.scrollTop = 500;
    const target = bar("Gravar");
    const clear = bar("Editar");
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this === target) return new DOMRect(100, 20, 80, 20);
      if (this === clear) return new DOMRect(400, 100, 80, 20);
      if (this.hasAttribute("data-gantt-title-cell"))
        return new DOMRect(0, 20, 256, 32);
      if (this.hasAttribute("data-gantt-header"))
        return new DOMRect(256, 0, 1000, 48);
      return original.call(this);
    };
    try {
      fireEvent.focus(target);
      expect(chart.scrollLeft).toBe(1000 - (256 - 100) - 8);
      expect(chart.scrollTop).toBe(500 - (48 - 20));

      // NOTE: a bar already clear of both is left where it is.
      const before = [chart.scrollLeft, chart.scrollTop];
      fireEvent.focus(clear);
      expect([chart.scrollLeft, chart.scrollTop]).toEqual(before);
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  test("a bar only partly under the title column or the header is left where it is when it takes the focus, so a pressed handle stays under the pointer", async () => {
    // NOTE: Codex r7 on #101: pressing the right handle of a long bar whose start is under the title
    // column focused it, and the reveal scrolled the chart to the bar's start, carrying the handle
    // away before the resize began.
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    const chart = screen.getByRole("region", { name: "Gantt chart" });
    chart.scrollLeft = 1000;
    chart.scrollTop = 500;
    const target = bar("Gravar");
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this === target) return new DOMRect(200, 40, 400, 20);
      if (this.hasAttribute("data-gantt-title-cell"))
        return new DOMRect(0, 40, 256, 32);
      if (this.hasAttribute("data-gantt-header"))
        return new DOMRect(256, 0, 1000, 48);
      return original.call(this);
    };
    try {
      const handle = target.querySelector("[data-edge='end']") as HTMLElement;
      fireEvent.pointerDown(handle, {
        button: 0,
        pointerId: 1,
        clientX: 590,
        clientY: 50,
      });
      fireEvent.focus(target);
      expect([chart.scrollLeft, chart.scrollTop]).toEqual([1000, 500]);
      fireEvent.pointerUp(target, { pointerId: 1, clientX: 590 });
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  test("a click on a bar or on a row's title opens the task", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    fireEvent.click(bar("Gravar"));
    await waitFor(() =>
      expect(screen.getByTestId("location").textContent).toBe("/t/2"),
    );
  });

  test("a change made by someone else shows up when the live feed says so", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    server = server.map((t) => (t.id === "2" ? { ...t, dueAt: day(9) } : t));
    await act(async () => {
      await live();
    });
    await waitFor(() =>
      expect(bar("Gravar").dataset.end).toBe(addDays(TODAY, 9)),
    );
  });

  test("v answers again once the bar being moved by the arrows is taken off the chart by someone else", async () => {
    renderBoard();
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    fireEvent.keyDown(bar("Gravar"), { key: "ArrowRight" });
    server = server.map((t) =>
      t.id === "2" ? { ...t, startAt: null, dueAt: null } : t,
    );
    await act(async () => {
      await live();
    });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /^Gravar, / })).toBeNull(),
    );
    await waitFor(() => {
      fireEvent.keyDown(document.body, { key: "v" });
      expect(screen.getByRole("radio", { name: "List" })).toBeChecked();
    });
  });

  test("a month the range cuts to a couple of days has no name in the header, which would be drawn over the next one's", async () => {
    // NOTE: #1132. The range opens on Monday 2026-03-30: March has two days in it. July has five, and
    // keeps its name: there is none after it to cover.
    server = [...server, task("8", "Pauta", { dueAt: day(-68) })];
    renderBoard("/p/8?layout=gantt&scale=week");
    await waitFor(() => expect(bar("Pauta")).toBeInTheDocument());
    const chart = screen.getByRole("region", { name: "Gantt chart" });
    expect(chart.dataset.ganttRange).toBe("2026-03-30/2026-07-05");
    expect(
      Array.from(
        chart.querySelectorAll("[data-gantt-unit='top']"),
        (unit) => unit.textContent,
      ),
    ).toEqual(["", "Apr 2026", "May 2026", "Jun 2026", "Jul 2026"]);
  });

  test("Display offers the scale instead of a grouping, and the scale goes to the URL", async () => {
    const router = renderBoard("/p/8?layout=gantt&group=priority");
    await waitFor(() => expect(bar("Gravar")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /^Display/ }));
    const panel = await screen.findByRole("dialog", { name: "Display" });
    expect(
      within(panel).queryByRole("radiogroup", { name: "Group by" }),
    ).toBeNull();
    fireEvent.click(within(panel).getByRole("radio", { name: "Week" }));
    await waitFor(() =>
      expect(router.state.location.search).toContain("scale=week"),
    );
    expect(
      screen.getByRole("region", { name: "Gantt chart" }).dataset.ganttScale,
    ).toBe("week");
    // NOTE: the list's grouping stays in the URL for the way back.
    expect(router.state.location.search).toContain("group=priority");
  });
});
