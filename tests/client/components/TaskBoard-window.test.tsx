/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { createMemoryRouter, RouterProvider } from "react-router";
import type { Status, Task } from "@/client/lib/tasks";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { type FakeCall, installFakeApi } from "../utils/fakeApi";
import { holdMidday } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

holdMidday();

await stubModule("react-i18next", reactI18nextMock());

const { ROW_OVERSCAN_PX } = await import(
  "@/client/components/board/useRowWindow"
);
const { resetTaskMutationsForTests } = await import(
  "@/client/lib/taskMutations"
);

const { TaskBoard } = await import("@/client/components/board/TaskBoard");
const { ToastProvider } = await import("@/client/components/Toast");
const { MeContext } = await import("@/client/contexts/MeContext");
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { SavedViewsProvider } = await import(
  "@/client/contexts/SavedViewsContext"
);
const { PROJECT_BOARD_DEFAULTS, projectFilter } = await import(
  "@/client/lib/taskBoard"
);

// NOTE: fazer-ai/projects#102, the window of a long list: a project of hundreds of tasks mounts the
// rows in and near the view of the page's scroller, and the rest keep their room as empty space.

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

let server: Task[];
const TASKS: Task[] = Array.from({ length: 200 }, (_, index) =>
  makeTask({
    id: String(index + 1),
    title: `Task ${index + 1}`,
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
    sortOrder: (index + 1) * 1024,
  }),
);

let api: ReturnType<typeof installFakeApi>;

beforeEach(() => {
  resetTaskMutationsForTests();
  server = TASKS;
  api = installFakeApi({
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
      const { limit, offset } = call.body as { limit: number; offset: number };
      return {
        data: server.slice(offset, offset + limit),
        total: server.length,
        limit,
        offset,
      };
    },
    // NOTE: a recurring task rolls out of what the search lists (fazer-ai/projects#256).
    "POST /api/v1/tasks/:id/complete": (call: FakeCall) => {
      const id = call.path.split("/").at(-2) as string;
      const task = server.find((item) => item.id === id) as Task;
      const rolled = {
        ...task,
        dueAt: "2026-12-01T15:00:00.000Z",
        updatedAt: "2026-09-02T12:00:00.000Z",
      };
      server = server.filter((item) => item.id !== id);
      return {
        task: rolled,
        rolled: { previousDueAt: task.dueAt, nextDueAt: rolled.dueAt },
        completionId: `c${id}`,
      };
    },
    "GET /api/v1/tasks/:id": () => ({
      status: 503,
      body: { error: "Unavailable" },
    }),
  });
});

const restores: Array<() => void> = [];
afterEach(() => {
  cleanup();
  api.restore();
  for (const restore of restores.splice(0).reverse()) restore();
});

// NOTE: happy-dom lays nothing out. The ones that need a layout give the page's scroller (the
// `main`) a height, every row a height, and the list its place: `LIST_TOP` below the top of the
// scroller, moving up as the scroller scrolls. The stubs go on the prototypes and come off after
// each test, own property by own property, so nothing leaks into another file.
const VIEW = 320;
const LIST_TOP = 100;
function stub<T extends object>(
  proto: T,
  name: string,
  get: (this: HTMLElement) => unknown,
) {
  const own = Object.getOwnPropertyDescriptor(proto, name);
  Object.defineProperty(proto, name, { configurable: true, get });
  restores.push(() => {
    if (own) Object.defineProperty(proto, name, own);
    else delete (proto as Record<string, unknown>)[name];
  });
}
// NOTE: a list sits below the lists before it, each as tall as its rows and gaps are: what lets a
// list's measured rows move the lists after it.
function heightOf(list: Element, rowPx: (id: string) => number): number {
  let total = 0;
  for (const child of list.children) {
    const element = child as HTMLElement;
    if (element.dataset.taskId) total += rowPx(element.dataset.taskId);
    else if (element.dataset.rowGap !== undefined)
      total += Number.parseFloat(element.style.height);
  }
  return total;
}

function layOut(px: number | ((id: string) => number) = 40, initialScroll = 0) {
  const rowPx = typeof px === "number" ? () => px : px;
  let scrollTop = initialScroll;
  stub(HTMLElement.prototype, "clientHeight", function () {
    return this.tagName === "MAIN" ? VIEW : 0;
  });
  stub(HTMLElement.prototype, "offsetHeight", function () {
    return this.matches("li[data-task-id]")
      ? rowPx(this.dataset.taskId as string)
      : 0;
  });
  const own = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "scrollTop",
  );
  Object.defineProperty(HTMLElement.prototype, "scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      return this.tagName === "MAIN" ? scrollTop : 0;
    },
    set(this: HTMLElement, value: number) {
      if (this.tagName === "MAIN") scrollTop = value;
    },
  });
  restores.push(() => {
    if (own) Object.defineProperty(HTMLElement.prototype, "scrollTop", own);
    else
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)
        .scrollTop;
  });
  const originalRect = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.matches("ul[data-group]")) {
      const lists = Array.from(document.querySelectorAll("ul[data-group]"));
      const above = lists
        .slice(0, lists.indexOf(this))
        .reduce((total, list) => total + heightOf(list, rowPx), 0);
      return new DOMRect(0, LIST_TOP + above - scrollTop, 600, 0);
    }
    return new DOMRect(0, 0, 0, 0);
  };
  restores.push(() => {
    Element.prototype.getBoundingClientRect = originalRect;
  });
}

// NOTE: the scroller's width and its resize observer (happy-dom has none that fires), for a test
// about what a new width does.
function fakeWidth(initial: number) {
  const observers: Array<() => void> = [];
  let width = initial;
  const RealObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    private callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
    }
    observe(target: Element) {
      if (target.tagName !== "MAIN") return;
      observers.push(() =>
        this.callback(
          [
            {
              target,
              contentRect: new DOMRect(0, 0, width, VIEW),
            } as unknown as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver,
        ),
      );
    }
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  restores.push(() => {
    globalThis.ResizeObserver = RealObserver;
  });
  stub(HTMLElement.prototype, "clientWidth", function () {
    return this.tagName === "MAIN" ? width : 0;
  });
  return {
    width: () => width,
    resize: (next: number) =>
      act(async () => {
        width = next;
        for (const notify of observers) notify();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }),
  };
}

function renderBoard(url = "/p/8") {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:id",
        element: (
          <main style={{ overflowY: "auto" }}>
            <TaskBoard
              baseFilter={projectFilter("8")}
              defaults={PROJECT_BOARD_DEFAULTS}
              projectId="8"
              showProject={false}
            />
          </main>
        ),
      },
    ],
    { initialEntries: [url] },
  );
  render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MeContext.Provider
          value={{
            me: undefined,
            timezone: "America/Sao_Paulo",
            refresh: async () => {},
          }}
        >
          {/* NOTE: eighteen completions in a row, each waiting for its reread; past the default
              pace's six (fazer-ai/projects#288), which this file is not about. */}
          <TasksLiveProvider
            enabled
            socket={null}
            pace={{ burst: 1000, refillMs: 1, rateLimitedMs: 1000 }}
          >
            <SavedViewsProvider>
              <RouterProvider router={router} />
            </SavedViewsProvider>
          </TasksLiveProvider>
        </MeContext.Provider>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

function list(): HTMLElement {
  return screen.getByRole("list", { name: "Tasks" });
}

function mounted(): string[] {
  return within(list())
    .queryAllByRole("link")
    .map((link) => link.textContent ?? "");
}

function gaps(): string[] {
  return Array.from(
    list().querySelectorAll<HTMLElement>("li[data-row-gap]"),
    (gap) => gap.style.height,
  );
}

const titles = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => `Task ${from + index}`);

async function scrollTo(top: number) {
  const main = document.querySelector("main") as HTMLElement;
  await act(async () => {
    main.scrollTop = top;
    main.dispatchEvent(new Event("scroll"));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

describe("the window of a long list", () => {
  test("mounts the rows in and near the view only, the rest keeping their room, and each row still says where it sits", async () => {
    layOut();
    renderBoard();
    // NOTE: the view runs from the list's top down to 320px past the scroller's top, plus the
    // overscan below it: rows 1 to 18 of 40px, and 182 rows' room after them.
    const end = Math.ceil((VIEW - LIST_TOP + ROW_OVERSCAN_PX) / 40);
    await waitFor(() => expect(mounted()).toEqual(titles(1, end)));
    expect(gaps()).toEqual([`${(200 - end) * 40}px`]);
    const first = list().querySelector("li[data-task-id]") as HTMLElement;
    expect(first.getAttribute("aria-posinset")).toBe("1");
    expect(first.getAttribute("aria-setsize")).toBe("200");
    expect(
      within(
        document.querySelector("[data-list-header]") as HTMLElement,
      ).getByText("200 tasks"),
    ).toBeInTheDocument();
  });

  test("scrolling mounts the rows further down and lets go of the ones above, keeping their room", async () => {
    layOut();
    renderBoard();
    await waitFor(() => expect(mounted()).toHaveLength(18));
    await scrollTo(4000);
    // NOTE: the view is 3900px to 4220px into the list, 3420px to 4700px with the overscan.
    await waitFor(() => expect(mounted()).toEqual(titles(86, 118)));
    expect(gaps()).toEqual([`${85 * 40}px`, `${(200 - 118) * 40}px`]);
    const first = list().querySelector("li[data-task-id]") as HTMLElement;
    expect(first.getAttribute("aria-posinset")).toBe("86");

    await scrollTo(0);
    await waitFor(() => expect(mounted()).toEqual(titles(1, 18)));
  });

  // NOTE: fazer-ai/projects#106. The board stopped at 1000 (a fixed ceiling) and said it showed only
  // the first 1000 of 1001. The list is laid out here because, with no layout, it mounts all 1001
  // rows, which on a loaded machine takes longer than the 5 s a test has (#669).
  test("a list of 1001 tasks reads every page and scrolls to its last task, with no truncation note", async () => {
    server = Array.from({ length: 1001 }, (_, index) => ({
      ...(TASKS[0] as Task),
      id: String(index + 1),
      title: `Task ${index + 1}`,
      sortOrder: (index + 1) * 1024,
    }));
    layOut();
    renderBoard();
    await waitFor(() =>
      expect(
        within(
          document.querySelector("[data-list-header]") as HTMLElement,
        ).getByText("1001 tasks"),
      ).toBeInTheDocument(),
    );
    await scrollTo(LIST_TOP + 1001 * 40 - VIEW);
    await waitFor(() => expect(mounted().at(-1)).toBe("Task 1001"));
    const rows = list().querySelectorAll("li[data-task-id]");
    expect(rows[rows.length - 1]?.getAttribute("aria-posinset")).toBe("1001");
    expect(gaps()).toEqual([`${(1001 - rows.length) * 40}px`]);
    expect(screen.queryByText(/Showing the first/)).toBeNull();
    const offsets = api.calls
      .filter((call) => call.path === "/api/v1/tasks/search")
      .map((call) => (call.body as { offset: number }).offset);
    expect(offsets.sort((a, b) => a - b)).toEqual([
      0, 200, 400, 600, 800, 1000,
    ]);
  });

  test("a row measured taller than the estimate keeps its measured room", async () => {
    layOut(60);
    renderBoard();
    const end = Math.ceil((VIEW - LIST_TOP + ROW_OVERSCAN_PX) / 60);
    await waitFor(() => expect(mounted()).toEqual(titles(1, end)));
    expect(gaps()).toEqual([`${(200 - end) * 60}px`]);
  });

  test("a row measured at its own height keeps it, apart from the others' average", async () => {
    layOut((id) => (id === "1" ? 200 : 40));
    renderBoard();
    // NOTE: 200px for the first row and 40px for each after it: the view (plus overscan) ends
    // 700px into the list, inside the 14th row.
    await waitFor(() => expect(mounted()).toEqual(titles(1, 14)));
  });

  test("a list below one that measured its rows works out its window again, without any scroll", async () => {
    // NOTE: two groups of 100 rows of 40px, with the page scrolled 3800px down, near the end of
    // the first. Its first render takes its unmounted rows for 36px each, so the second list first
    // finds itself 20px below the scroller's top and mounts rows to 780px into itself (20 rows).
    // Once the first list has measured its rows it is 280px taller, which moves the second list
    // down to 300px with no scroll at all, and the second must then mount 13 rows, not 20.
    server = TASKS.map((task, index) =>
      index < 100
        ? task
        : {
            ...task,
            statusId: "3",
            status: {
              id: "3",
              workflowId: "1",
              name: "Feito",
              category: "TODO",
              color: null,
            },
          },
    );
    STATUSES.push({
      id: "3",
      workflowId: "1",
      name: "Feito",
      category: "TODO",
      color: null,
      sortOrder: 4096,
      isDefault: false,
      externalId: null,
    });
    restores.push(() => void STATUSES.pop());
    layOut(40, 3800);
    renderBoard("/p/8?group=status");
    const titlesIn = (name: string) =>
      within(screen.getByRole("list", { name }))
        .queryAllByRole("link")
        .map((link) => link.textContent ?? "");
    await waitFor(() => expect(titlesIn("A fazer")).toEqual(titles(81, 100)));
    await waitFor(() => expect(titlesIn("Feito")).toEqual(titles(101, 113)));
  });

  test("a list below one whose rows turn out taller as it scrolls follows it down", async () => {
    // NOTE: the first group's last 40 rows are 80px, which it only learns when a scroll mounts
    // them, and the second list, moved down by the difference, works out its window from where it
    // now is.
    server = TASKS.map((task, index) =>
      index < 100
        ? task
        : {
            ...task,
            statusId: "3",
            status: {
              id: "3",
              workflowId: "1",
              name: "Feito",
              category: "TODO",
              color: null,
            },
          },
    );
    STATUSES.push({
      id: "3",
      workflowId: "1",
      name: "Feito",
      category: "TODO",
      color: null,
      sortOrder: 4096,
      isDefault: false,
      externalId: null,
    });
    restores.push(() => void STATUSES.pop());
    layOut((id) => (Number(id) > 60 && Number(id) <= 100 ? 80 : 40));
    renderBoard("/p/8?group=status");
    const lists = () => ({
      first: screen.getByRole("list", { name: "A fazer" }),
      second: screen.getByRole("list", { name: "Feito" }),
    });
    await waitFor(() =>
      expect(within(lists().first).queryAllByRole("link")).toHaveLength(18),
    );
    for (const top of [3000, 3400, 3800, 4200, 4600, 5000]) await scrollTo(top);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    const { second } = lists();
    const offset = second.getBoundingClientRect().top;
    const expected = Math.min(
      100,
      Math.max(0, Math.ceil((VIEW + ROW_OVERSCAN_PX - offset) / 40)),
    );
    expect(offset).toBeGreaterThan(0);
    expect(within(second).queryAllByRole("link")).toHaveLength(expected);
  });

  test("widening the page, which makes the rows shorter, measures them again and fills the view", async () => {
    // NOTE: Codex r1 on #103: at a narrow width a row wraps to 120px; widened, it is back to 40px,
    // but the heights measured before were kept and, with the same range worked out from them, the
    // list did not render again, leaving the view mostly empty. The scroller's own resize observer
    // (faked here: happy-dom has none that fires) is what reports the new width.
    const observers: Array<() => void> = [];
    const RealObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(target: Element) {
        if (target.tagName !== "MAIN") return;
        observers.push(() =>
          this.callback(
            [
              {
                target,
                contentRect: new DOMRect(0, 0, width, VIEW),
              } as unknown as ResizeObserverEntry,
            ],
            this as unknown as ResizeObserver,
          ),
        );
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    restores.push(() => {
      globalThis.ResizeObserver = RealObserver;
    });
    let width = 390;
    stub(HTMLElement.prototype, "clientWidth", function () {
      return this.tagName === "MAIN" ? width : 0;
    });
    layOut(() => (width < 600 ? 120 : 40));
    renderBoard();
    const narrow = Math.ceil((VIEW - LIST_TOP + ROW_OVERSCAN_PX) / 120);
    await waitFor(() => expect(mounted()).toEqual(titles(1, narrow)));

    width = 1280;
    await act(async () => {
      for (const notify of observers) notify();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const wide = Math.ceil((VIEW - LIST_TOP + ROW_OVERSCAN_PX) / 40);
    await waitFor(() => expect(mounted()).toEqual(titles(1, wide)));
    expect(gaps()).toEqual([`${(200 - wide) * 40}px`]);
  });

  test("a new width whose estimated window comes out the same still measures the rows again", async () => {
    // NOTE: Codex r5 on #103: rows of 36px, the estimate's own size, grow to 72px on a narrower
    // page. Dropping the old heights left the estimate at 36px, so the window came out the same,
    // nothing rendered, and the list kept twice the rows it needed and the old gap below them.
    const page = fakeWidth(1280);
    layOut(() => (page.width() < 600 ? 72 : 36));
    renderBoard();
    const wide = Math.ceil((VIEW - LIST_TOP + ROW_OVERSCAN_PX) / 36);
    await waitFor(() => expect(mounted()).toEqual(titles(1, wide)));

    await page.resize(390);
    const narrow = Math.ceil((VIEW - LIST_TOP + ROW_OVERSCAN_PX) / 72);
    await waitFor(() => expect(mounted()).toEqual(titles(1, narrow)));
    expect(gaps()).toEqual([`${(200 - narrow) * 72}px`]);
  });

  test("the row holding the focus and its neighbours stay mounted while the list scrolls away from them, and go once the focus leaves", async () => {
    layOut();
    renderBoard();
    await waitFor(() => expect(mounted()).toHaveLength(18));
    const link = screen.getByRole("link", { name: "Task 1" });
    act(() => link.focus());
    await scrollTo(4000);
    // NOTE: with the one after it (#103 r4): Tab from the focused row's last control goes there.
    await waitFor(() =>
      expect(mounted()).toEqual(["Task 1", "Task 2", ...titles(86, 118)]),
    );
    expect(gaps()).toEqual([`${83 * 40}px`, `${(200 - 118) * 40}px`]);
    expect(document.activeElement).toBe(link);

    // NOTE: moving the focus mounts the next neighbour in the same commit, before any frame: a key
    // held down Tabs faster than the window follows.
    act(() => screen.getByRole("link", { name: "Task 2" }).focus());
    expect(mounted().slice(0, 3)).toEqual(["Task 1", "Task 2", "Task 3"]);

    act(() => (document.activeElement as HTMLElement).blur());
    await scrollTo(4001);
    await waitFor(() => expect(mounted()).toEqual(titles(86, 118)));
  });

  test("a row whose menu holds the focus stays mounted, menu and all, while the list scrolls away from it", async () => {
    // NOTE: #103 r3. The menu renders in a portal, outside the list: focus moving into it read as
    // leaving the list, the row was let go, and the menu and the focus went with it.
    layOut();
    renderBoard();
    await waitFor(() => expect(mounted()).toHaveLength(18));
    const actions = screen.getByRole("button", { name: "Actions for Task 1" });
    act(() => actions.focus());
    await scrollTo(4000);
    fireEvent.keyDown(actions, { key: "Enter" });
    const menu = await screen.findByRole("menu");
    await waitFor(() =>
      expect(menu.contains(document.activeElement)).toBe(true),
    );
    await scrollTo(4040);
    // NOTE: the open menu hides the rest of the page from the accessibility tree.
    const rows = Array.from(
      document.querySelectorAll('ul[aria-label="Tasks"] a[href^="/t/"]'),
      (link) => link.textContent,
    );
    expect(rows).toEqual(["Task 1", "Task 2", ...titles(87, 119)]);
    expect(screen.getByRole("menu")).toBe(menu);
    expect(menu.contains(document.activeElement)).toBe(true);
  });

  test("the row being dragged stays mounted while the list scrolls away from it", async () => {
    layOut();
    renderBoard();
    await waitFor(() => expect(mounted()).toHaveLength(18));
    const handle = screen.getByRole("button", { name: "Move Task 2" });
    fireEvent.pointerDown(handle, {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 10,
      clientY: 10,
    });
    fireEvent.pointerMove(document, {
      pointerId: 1,
      clientX: 10,
      clientY: 40,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.activeElement).not.toBe(handle);
    await scrollTo(4000);
    await waitFor(() =>
      expect(mounted()).toEqual(["Task 2", ...titles(86, 118)]),
    );

    fireEvent.pointerUp(document, { pointerId: 1, clientX: 10, clientY: 40 });
    await scrollTo(4001);
    await waitFor(() => expect(mounted()).toEqual(titles(86, 118)));
  });

  test("a list that is not laid out mounts every row", async () => {
    renderBoard();
    await waitFor(() => expect(mounted()).toHaveLength(200));
    expect(gaps()).toEqual([]);
    const first = list().querySelector("li[data-task-id]") as HTMLElement;
    expect(first.hasAttribute("aria-setsize")).toBe(false);
  });
});
