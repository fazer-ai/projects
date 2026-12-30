/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as dndCore from "@dnd-kit/core";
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
import type { ComponentProps, ReactNode } from "react";
import {
  createMemoryRouter,
  Link,
  NavigationType,
  RouterProvider,
  useLocation,
} from "react-router";
import type { TasksSocket } from "@/client/contexts/TasksLiveContext";
import type { Status, Task } from "@/client/lib/tasks";
import ptBR from "@/client/locales/pt-BR.json";
import type { FilterNode } from "@/shared/filter-dsl";
import { mineFilter } from "@/shared/view-filters";
import { comesAfter, expectEmptyState } from "@/tests/utils/empty-state";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { leakedAbsolutes } from "../utils/containment";
import {
  cutMidBody,
  deferred,
  type FakeCall,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";
import { findToast, toastTexts } from "../utils/toasts";
import { raiseWaitCeiling } from "../utils/waitCeiling";

await stubModule("react-i18next", reactI18nextMock());

const { useTaskActions } = await import(
  "@/client/components/tasks/useTaskActions"
);
const { offerCommentsCount, resetCommentCountsForTests } = await import(
  "@/client/lib/commentCounts"
);
const { patchFields, resetTaskMutationsForTests } = await import(
  "@/client/lib/taskMutations"
);
const { tick: partsTick } = await import("@/client/lib/taskParts");

const { TaskBoard } = await import("@/client/components/board/TaskBoard");
const { ToastProvider } = await import("@/client/components/Toast");
const { NavGuardProvider } = await import("@/client/components/NavGuard");
const { MeContext } = await import("@/client/contexts/MeContext");
const { LIVE_DEBOUNCE_MS, OWN_ECHO_WAIT_MS, TasksLiveProvider, useTasksLive } =
  await import("@/client/contexts/TasksLiveContext");
const { SavedViewsProvider, useSavedViews } = await import(
  "@/client/contexts/SavedViewsContext"
);
const { PROJECT_BOARD_DEFAULTS, projectFilter, applyReorder } = await import(
  "@/client/lib/taskBoard"
);

holdMidday();

const SERVER_ERROR =
  "Something went wrong on the server. Try again in a few moments.";

const ME = "1";

function status(
  id: string,
  name: string,
  category: Status["category"],
): Status {
  return {
    id,
    workflowId: "1",
    name,
    category,
    color: null,
    sortOrder: Number(id) * 1024,
    isDefault: id === "2",
    externalId: null,
  };
}

const STATUSES = [
  status("2", "A fazer", "TODO"),
  status("4", "Em progresso", "IN_PROGRESS"),
  status("6", "Concluído", "DONE"),
];

const PEOPLE = [
  {
    id: ME,
    handle: "gabriel",
    workflowId: "1",
    name: "Gabriel",
    email: "g@x",
    kind: "HUMAN",
    avatarUrl: null,
  },
  {
    id: "7",
    handle: "lucas",
    name: "Lucas",
    email: "l@x",
    kind: "HUMAN",
    avatarUrl: null,
  },
];

function task(id: string, title: string, extra: Partial<Task> = {}): Task {
  const s = STATUSES[0] as Status;
  return makeTask({
    id,
    title,
    projectId: "8",
    project: { id: "8", title: "Projetos", kind: "STANDARD" },
    statusId: s.id,
    status: {
      id: s.id,
      workflowId: "1",
      name: s.name,
      category: s.category,
      color: s.color,
    },
    sortOrder: Number(id) * 1024,
    ...extra,
  });
}

function inStatus(t: Task, statusId: string): Task {
  const s = STATUSES.find((item) => item.id === statusId) as Status;
  // NOTE: mirrors what the real API does moving a task into or out of a DONE/CANCELED status
  // (see the `/reorder` doc's own "completes or reopens it like a PATCH would") — needed for the
  // round 11 reconcile-on-drop fix, whose fake `/reorder` route below reuses this helper.
  const closing = s.category === "DONE" || s.category === "CANCELED";
  // NOTE: a status change is a write, so the real API answers it with a later `updatedAt`; a row
  // prefers a snapshot only when it is strictly newer than the read it holds (#55).
  return {
    ...t,
    updatedAt: new Date(Date.parse(t.updatedAt) + 1000).toISOString(),
    statusId,
    status: {
      id: s.id,
      workflowId: "1",
      name: s.name,
      category: s.category,
      color: s.color,
    },
    isOpen: !closing,
    doneAt: closing ? (t.doneAt ?? "2026-09-23T00:00:00.000Z") : null,
  };
}

let server: Task[];
let failWrites: boolean;
// NOTE: when set, every search waits for it: what is on screen then is the board's own doing.
let searchGate: Promise<void> | null;
// NOTE: when set, a create waits for it (an answer that arrives late); `failCreate` refuses it.
let createGate: Promise<void> | null;
let failCreate: boolean;
let api: ReturnType<typeof installFakeApi>;

// NOTE: just enough of the filter DSL to answer the queries the board sends.
function matches(t: Task, node: FilterNode): boolean {
  if ("and" in node) return node.and.every((child) => matches(t, child));
  if ("or" in node) return node.or.some((child) => matches(t, child));
  if ("not" in node) return !matches(t, node.not);
  switch (node.field) {
    case "project":
      return t.projectId === node.value;
    case "done":
      return ["DONE", "CANCELED"].includes(t.status.category) === node.value;
    case "assignee":
      return node.op === "empty"
        ? t.assignees.length === 0
        : t.assignees.some((a) => a.id === ME);
    case "creator":
      return t.createdById === ME;
    case "text":
      return t.title.toLowerCase().includes(String(node.value).toLowerCase());
    default:
      throw new Error(`unexpected filter field ${node.field}`);
  }
}

function searchBodies(): unknown[] {
  return api.calls
    .filter((call) => call.path === "/api/v1/tasks/search")
    .map((call) => call.body);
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
    "GET /api/v1/people": () => ({ data: PEOPLE }),
    "GET /api/v1/labels": () => ({ data: [] }),
    "GET /api/v1/saved-views": () => ({ data: [] }),
    "POST /api/v1/saved-views": (call: FakeCall) =>
      reply(201, {
        id: "40",
        ownerId: ME,
        shared: false,
        slug: "minhas-abertas",
        groupBy: null,
        layout: "list",
        sort: null,
        externalId: null,
        ...(call.body as object),
      }),
    "POST /api/v1/tasks/search": async (call: FakeCall) => {
      if (searchGate) await searchGate;
      const body = call.body as { filter?: FilterNode };
      const found = [...server]
        .filter((t) => (body.filter ? matches(t, body.filter) : true))
        .sort((a, b) => a.sortOrder - b.sortOrder);
      return { data: found, total: found.length, limit: 200, offset: 0 };
    },
    "POST /api/v1/tasks/reorder": (call: FakeCall) => {
      if (failWrites) return reply(422, { error: "Não deu." });
      const { ids, statusId } = call.body as {
        ids: string[];
        statusId?: string;
      };
      const order = applyReorder(
        [...server].sort((a, b) => a.sortOrder - b.sortOrder).map((t) => t.id),
        ids,
      );
      server = server.map((t) => {
        const moved =
          statusId && ids.includes(t.id) ? inStatus(t, statusId) : t;
        return { ...moved, sortOrder: (order.indexOf(t.id) + 1) * 1024 };
      });
      return { data: ids.map((id) => server.find((t) => t.id === id)) };
    },
    "PATCH /api/v1/tasks/:id": (call: FakeCall) => {
      if (failWrites) return reply(422, { error: "Não deu." });
      const id = call.path.split("/").pop() as string;
      const patch = call.body as {
        assigneeIds?: string[];
        statusId?: string;
      };
      server = server.map((t) => {
        if (t.id !== id) return t;
        // NOTE: round 39, "adapt the board to taskMutations" — a status-column drop is now a
        // single-task PATCH (see `planDrop`), so this fake route has to move the status the same
        // way `/reorder`'s own `statusId` used to (`inStatus`, above).
        const withStatus = patch.statusId ? inStatus(t, patch.statusId) : t;
        return patch.assigneeIds
          ? {
              ...withStatus,
              assignees: PEOPLE.filter((p) =>
                patch.assigneeIds?.includes(p.id),
              ).map(({ id, handle, name, kind, avatarUrl }) => ({
                id,
                handle,
                name,
                kind: kind as "HUMAN",
                avatarUrl,
              })),
            }
          : withStatus;
      });
      return server.find((t) => t.id === id);
    },
    "POST /api/v1/tasks": async (call: FakeCall) => {
      await createGate;
      // NOTE: a 5xx body is never shown (#62); the toast says what happened and what to do instead.
      if (failCreate) return reply(500, { error: "Could not create" });
      const body = call.body as { title: string; statusId?: string };
      const created = inStatus(
        task(String(100 + server.length), body.title),
        body.statusId ?? "2",
      );
      server.push(created);
      return reply(201, created);
    },
    "POST /api/v1/tasks/:id/reopen": (call: FakeCall) => {
      const id = call.path.split("/")[4] as string;
      const reopened = {
        ...inStatus(server.find((t) => t.id === id) as Task, "2"),
        isOpen: true,
        doneAt: null,
      };
      server = server.map((t) => (t.id === id ? reopened : t));
      return reopened;
    },
  };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

// NOTE: stands in for `SavedViewPage`'s own resolution (it looks the slug up in exactly this
// shared list, never its own read): whether the view a navigation just landed on is actually IN
// the cache, not whether the URL merely changed.
function ViewProbe() {
  const location = useLocation();
  const { data } = useSavedViews();
  const slug = location.pathname.startsWith("/views/")
    ? location.pathname.slice("/views/".length)
    : null;
  const found = slug !== null && (data ?? []).some((v) => v.slug === slug);
  return <output data-testid="view-found">{String(found)}</output>;
}

// NOTE: stands in for the WebSocket: calling `live()` rereads every view, as a `tasks.changed`
// from another tab would.
let live: () => Promise<void> = async () => {};
function LiveHandle() {
  const { invalidate } = useTasksLive();
  live = invalidate;
  return null;
}

function renderBoard(
  url: string | { pathname: string; search?: string; state?: unknown } = "/p/8",
  // NOTE: rendered as a SIBLING of `<TaskBoard>`, outside the `<TaskListProvider>` it owns
  // internally — this is what reproduces the task panel, which sits outside any page's own list
  // provider (see TaskRow.test.tsx's `<DetachedComplete>`).
  extra?: ReactNode,
  // NOTE: the live socket, for a test about what its open rereads; none by default.
  socket: TasksSocket | null = null,
) {
  const router = createMemoryRouter(
    [
      {
        path: "/p/:id",
        element: (
          <NavGuardProvider>
            <TaskBoard
              baseFilter={projectFilter("8")}
              defaults={PROJECT_BOARD_DEFAULTS}
              projectId="8"
              showProject={false}
            />
            {extra}
            <LocationProbe />
          </NavGuardProvider>
        ),
      },
      {
        path: "*",
        element: (
          <>
            <LocationProbe />
            <ViewProbe />
          </>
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
          <TasksLiveProvider enabled socket={socket}>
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

// NOTE: happy-dom lays nothing out, and dnd-kit's keyboard sensor moves between the rectangles it
// measures. Columns sit side by side 300px apart and rows stack 50px apart, which is all the
// sensor needs to find "the column to the right".
const originalRect = Element.prototype.getBoundingClientRect;
function layout(this: Element): DOMRect {
  // NOTE: the drag overlay is placed by its inline style, where dnd-kit put it: over the card.
  if (this instanceof HTMLElement && this.style.position === "fixed") {
    const shift = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(
      this.style.transform,
    );
    return new DOMRect(
      Number.parseFloat(this.style.left) + Number(shift?.[1] ?? 0),
      Number.parseFloat(this.style.top) + Number(shift?.[2] ?? 0),
      Number.parseFloat(this.style.width),
      Number.parseFloat(this.style.height),
    );
  }
  // NOTE: the overlay's first measure comes before dnd-kit has placed it; in a browser it starts over
  // the card it lifts, so it does here.
  const lifted = document.querySelector("li[data-dragging]");
  if (this.tagName === "DIV" && lifted && !this.contains(lifted)) {
    return layout.call(lifted);
  }
  const column = this.closest("[data-column-index]");
  const x = column ? Number(column.getAttribute("data-column-index")) * 300 : 0;
  // NOTE: the grouped list stacks its sections instead, 400px apart.
  const section = column ? null : this.closest("section");
  const y = section?.parentElement
    ? Array.from(
        section.parentElement.querySelectorAll(":scope > section"),
      ).indexOf(section) * 400
    : 0;
  // NOTE: a group's section reaches up past its list to its header.
  if (this.matches("[data-drop-region]")) {
    return new DOMRect(x, 72 + y, 280, (column ? 600 : 300) + 28);
  }
  if (this.matches("ul[data-group]")) {
    return new DOMRect(x, 100 + y, 280, column ? 600 : 300);
  }
  // NOTE: a row and anything in it (the handle the keyboard grabs) measure as the row.
  const row = this.closest("li[data-task-id]");
  if (row?.parentElement) {
    const index = Array.from(row.parentElement.children).indexOf(row);
    return new DOMRect(x, 110 + y + index * 50, 280, 40);
  }
  return new DOMRect(0, 0, 0, 0);
}

async function tick(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function keyboardMove(title: string, keys: string[], inColumn?: string) {
  const scope = inColumn ? within(column(inColumn)) : screen;
  const handle = scope.getByRole("button", { name: `Move ${title}` });
  handle.focus();
  fireEvent.keyDown(handle, { code: "Space", key: " " });
  await tick();
  for (const key of keys) {
    fireEvent.keyDown(document, { code: key, key });
    await tick();
  }
  fireEvent.keyDown(document, { code: "Space", key: " " });
  await tick(50);
}

function column(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

function columnTitles(name: string): string[] {
  return within(screen.getByRole("list", { name }))
    .queryAllByRole("link")
    .map((link) => link.textContent ?? "");
}

// NOTE: what a screen reader can hear: live regions outside any aria-hidden subtree.
function liveTexts(pattern: RegExp): string[] {
  return [
    ...document.querySelectorAll(
      '[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"]',
    ),
  ]
    .filter((element) => !element.closest('[aria-hidden="true"]'))
    .map((element) => element.textContent ?? "")
    .filter((text) => pattern.test(text));
}

function writes(): string[] {
  return api.calls
    .filter(
      (call) => call.method !== "GET" && call.path !== "/api/v1/tasks/search",
    )
    .map((call) => `${call.method} ${call.path}`);
}

// NOTE: #81 moved group, sort, show completed and save as view into the Display popover, and the
// search behind an icon; these open them the way a reader does.
async function openDisplay(): Promise<HTMLElement> {
  if (!screen.queryByRole("dialog", { name: "Display" })) {
    fireEvent.click(screen.getByRole("button", { name: /^Display/ }));
  }
  return screen.findByRole("dialog", { name: "Display" });
}

// NOTE: a press outside an open popover or menu the way a browser runs it: pointerdown (which
// closes it), the browser's own focus move (onto what was pressed when it takes the focus, off to
// the body when it is an empty area), pointerup and click (which is where Radix dismisses a popover).
// NOTE: `takesFocus` is what the browser does with the focus on that press: true moves it to the
// target, false leaves it on the body (an empty area, or a button in Safari, which does not focus
// on click).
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

async function closeDisplay() {
  const panel = screen.queryByRole("dialog", { name: "Display" });
  if (!panel) return;
  fireEvent.keyDown(panel, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("dialog", { name: "Display" })).toBeNull(),
  );
}

async function toggleShowCompleted() {
  const panel = await openDisplay();
  fireEvent.click(
    within(panel).getByRole("switch", { name: "Show completed" }),
  );
  await closeDisplay();
}

async function clickSaveAsView() {
  const panel = await openDisplay();
  fireEvent.click(within(panel).getByRole("button", { name: "Save as view" }));
}

async function displayChoice(group: "Group by" | "Sort"): Promise<string> {
  const panel = await openDisplay();
  const checked = within(within(panel).getByRole("radiogroup", { name: group }))
    .getAllByRole("radio")
    .find((radio) => (radio as HTMLInputElement).checked) as HTMLInputElement;
  await closeDisplay();
  return checked.value;
}

function searchBox(): HTMLElement {
  const open = screen.queryByRole("searchbox", { name: "Filter this list" });
  if (open) return open;
  fireEvent.click(screen.getByRole("button", { name: "Filter this list" }));
  return searchBox();
}

beforeEach(() => {
  localStorage.clear();
  // NOTE: round 39 review, "adapt the board to taskMutations" — `taskMutations.ts` keeps a
  // module-level `taskSnapshots` cache (`useTaskSnapshot`, what `TaskRow` reads to avoid flashing
  // back to a stale open/closed state, see its own NOTE) that outlives any single test; every
  // fixture here reuses the same ids ("1".."6") with the SAME fixed `updatedAt`
  // (`taskFixture.ts`), so a snapshot a PREVIOUS test recorded would otherwise leak in and read as
  // fresher than this test's own freshly-seeded task.
  resetTaskMutationsForTests();
  failWrites = false;
  searchGate = null;
  createGate = null;
  failCreate = false;
  server = [
    task("1", "Kanban", {
      assignees: [
        {
          id: ME,
          handle: "gabriel",
          name: "Gabriel",
          kind: "HUMAN",
          avatarUrl: null,
        },
      ],
    }),
    task("2", "Contadores"),
    task("3", "Visões", { createdById: "7" }),
    inStatus(task("4", "Teclado"), "4"),
    {
      ...inStatus(task("5", "Já feita"), "6"),
      isOpen: false,
      doneAt: "2026-09-01T12:00:00.000Z",
    },
    task("6", "De outro projeto", {
      projectId: "99",
      project: { id: "99", title: "X", kind: "STANDARD" },
    }),
  ];
  api = installFakeApi(routes());
  Element.prototype.getBoundingClientRect = layout;
});

afterEach(() => {
  cleanup();
  api.restore();
  Element.prototype.getBoundingClientRect = originalRect;
});

// NOTE: a search goes through its debounce and a new read, which passed 1 s on a loaded machine (#669).
raiseWaitCeiling();

describe("TaskBoard", () => {
  test("lists the project's open tasks in manual order, from one search, with the total", async () => {
    renderBoard();
    await waitFor(() =>
      expect(columnTitles("Tasks")).toEqual([
        "Kanban",
        "Contadores",
        "Visões",
        "Teclado",
      ]),
    );
    expect(
      within(listHeader() as HTMLElement).getByText("4 tasks"),
    ).toBeInTheDocument();
    expect(searchBodies()[0]).toEqual({
      filter: {
        and: [
          { field: "project", op: "eq", value: "8" },
          { field: "done", op: "eq", value: false },
        ],
      },
      limit: 200,
      offset: 0,
      sort: [{ field: "sortOrder", dir: "asc" }],
    });
  });

  test("a board's lists contain their rows' absolutely placed labels (fazer-ai/projects#108)", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    expect(document.body.querySelector("ul .sr-only")).not.toBeNull();
    expect(leakedAbsolutes(document.body)).toEqual([]);
  });

  test("opening the board after the live socket opened searches once, not again when the open's reread fires", async () => {
    // NOTE: #102. The project page mounts its board a moment after the socket opens; the open's
    // debounced reread then found the board registered and ran its whole search a second time.
    const sockets = fakeSockets();
    const router = renderBoard("/elsewhere", undefined, sockets.factory);
    await waitFor(() => expect(sockets.opened).toHaveLength(1));
    act(() => sockets.opened[0]?.open());
    await act(async () => {
      await router.navigate("/p/8");
    });
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    expect(searchBodies()).toHaveLength(1);
  });

  test("a board that opens before the live socket waits for its open and searches once", async () => {
    // NOTE: #102, the verifier's new tab on My tasks, Today and Next 7 days: the board read before
    // the socket opened, and the open read it all again.
    const sockets = fakeSockets();
    renderBoard("/p/8", undefined, sockets.factory);
    await waitFor(() => expect(sockets.opened).toHaveLength(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(searchBodies()).toHaveLength(0);
    act(() => sockets.opened[0]?.open());
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    expect(searchBodies()).toHaveLength(1);
  });

  for (const [group, directory] of [
    ["label", "/api/v1/labels"],
    ["assignee", "/api/v1/people"],
  ] as const) {
    test(`a board grouped by ${group} opened before the live socket reads its statuses after the open, and never the directory (${directory})`, async () => {
      // NOTE: Codex r5 on #103. The board's read waited for the open and marked the board's shared
      // registration as read after it, while the statuses had gone out before: the open then skipped
      // them, and a status changed in between stayed stale. The label and assignee columns come
      // from the tasks since #57, so their directories are not read at all.
      const sockets = fakeSockets();
      renderBoard(
        `/p/8?layout=kanban&group=${group}`,
        undefined,
        sockets.factory,
      );
      await waitFor(() => expect(sockets.opened).toHaveLength(1));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      const reads = (path: string) =>
        api.calls.filter((call) => call.method === "GET" && call.path === path)
          .length;
      expect([reads("/api/v1/statuses"), reads(directory)]).toEqual([0, 0]);
      act(() => sockets.opened[0]?.open());
      await waitFor(() =>
        expect([reads("/api/v1/statuses"), reads(directory)]).toEqual([1, 0]),
      );
      await act(async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
        );
      });
      expect([reads("/api/v1/statuses"), reads(directory)]).toEqual([1, 0]);
      expect(searchBodies()).toHaveLength(1);
    });
  }

  test("a socket that comes back rereads the tasks even when the grouping changes to labels inside the open's debounce", async () => {
    // NOTE: Codex r6 on #103. One registration held the tasks and the directories; the labels'
    // read, starting after the reconnect's open, marked it read and the open's reread skipped the
    // tasks, whose last read predates the drop.
    const sockets = fakeSockets();
    const router = renderBoard(
      "/p/8?layout=kanban",
      undefined,
      sockets.factory,
    );
    await waitFor(() => expect(sockets.opened).toHaveLength(1));
    act(() => sockets.opened[0]?.open());
    await waitFor(() => expect(searchBodies()).toHaveLength(1));
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    act(() => sockets.opened[0]?.drop());
    await waitFor(() => expect(sockets.opened).toHaveLength(2), {
      timeout: 3000,
    });
    act(() => sockets.opened[1]?.open());
    await act(async () => {
      await router.navigate("/p/8?layout=kanban&group=label");
    });
    await waitFor(() => expect(searchBodies()).toHaveLength(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    expect(searchBodies()).toHaveLength(2);
    expect(
      api.calls.filter(
        (call) => call.method === "GET" && call.path === "/api/v1/labels",
      ),
    ).toHaveLength(0);
  });

  for (const echo of ["before", "after"] as const) {
    test(`completing a task rereads the board once, its echo arriving ${echo} the write's answer`, async () => {
      // NOTE: #102. The write's own reread ran, then the `tasks.changed` the same write published
      // ran a second one 300 ms later.
      const gate = deferred();
      const base = routes();
      api.restore();
      api = installFakeApi({
        ...base,
        "POST /api/v1/tasks/:id/complete": async () => {
          await gate.promise;
          const done = inStatus(server.find((t) => t.id === "2") as Task, "6");
          server = server.map((t) => (t.id === "2" ? done : t));
          return { task: done, rolled: null };
        },
      });
      const sockets = fakeSockets();
      renderBoard("/p/8", undefined, sockets.factory);
      await waitFor(() => expect(sockets.opened).toHaveLength(1));
      act(() => sockets.opened[0]?.open());
      await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
      const idle = (ms: number) =>
        act(async () => {
          await new Promise((resolve) => setTimeout(resolve, ms));
        });
      await idle(LIVE_DEBOUNCE_MS + 100);
      expect(searchBodies()).toHaveLength(1);
      const sendEcho = () =>
        act(() =>
          sockets.opened[0]?.message({
            type: "tasks.changed",
            taskId: "2",
            projectId: "8",
            action: "completed",
            origin: api.calls.find(
              (call) => call.path === "/api/v1/tasks/2/complete",
            )?.headers["x-live-origin"],
          }),
        );
      act(() => {
        fireEvent.click(
          screen.getByRole("checkbox", { name: "Complete Contadores" }),
        );
      });
      // NOTE: the echo names the write that caused it, so it can only come once that write went out.
      await waitFor(() =>
        expect(
          api.calls.some((call) => call.path === "/api/v1/tasks/2/complete"),
        ).toBe(true),
      );
      if (echo === "before") sendEcho();
      await act(async () => gate.resolve());
      await waitFor(() => expect(searchBodies()).toHaveLength(2));
      if (echo === "after") sendEcho();
      await idle(OWN_ECHO_WAIT_MS + LIVE_DEBOUNCE_MS + 100);
      expect(searchBodies()).toHaveLength(2);
    }, 15_000);
  }

  test("leaving a board while it pages asks for no further page", async () => {
    // NOTE: #102. The verifier switched projects before the first rows painted, and the old
    // project's next page still went out after the click.
    const many = Array.from({ length: 450 }, (_, index) =>
      task(String(index + 100), `Tarefa ${index + 100}`),
    );
    const firstPage = deferred();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/tasks/search": async (call: FakeCall) => {
        const { limit, offset } = call.body as {
          limit: number;
          offset: number;
        };
        if (offset === 0) await firstPage.promise;
        return {
          data: many.slice(offset, offset + limit),
          total: many.length,
          limit,
          offset,
        };
      },
    });
    const router = renderBoard("/p/8");
    await waitFor(() => expect(searchBodies()).toHaveLength(1));
    await act(async () => {
      await router.navigate("/elsewhere");
    });
    await act(async () => firstPage.resolve());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(searchBodies()).toHaveLength(1);
  });

  // NOTE: verifier on #79 measured a 28px button beside a 32px field in the same row. The toolbar's
  // controls share the control height (h-8) so the row lines up (#81: fewer of them, same rule).
  test("the toolbar's buttons and fields share one height", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    for (const name of [
      "Mine and unassigned ones I created",
      "Display",
      "Filter this list",
    ]) {
      expect(screen.getByRole("button", { name })).toHaveClass("h-8");
    }
    expect(searchBox().parentElement?.parentElement?.parentElement).toHaveClass(
      "h-8",
    );
    expect(searchBox()).toHaveClass("h-8");
  });

  test("in a narrow panel the open search gives way first, then Only mine; the layout switch and Display never shrink", async () => {
    // NOTE: the open search was a fixed 14rem from `sm` up: with a 400 px sidebar in an 800 px
    // window it pushed Display out of the panel (R7 review). Measured in Chromium at 768, 800 and
    // 900 px; happy-dom lays nothing out, so this pins the classes that do it.
    renderBoard("/p/8?q=DNS");
    await waitFor(() => expect(searchBox()).toHaveValue("DNS"));
    const field = searchBox().parentElement?.parentElement
      ?.parentElement as HTMLElement;
    expect(field).toHaveClass(
      "grow",
      "basis-56",
      "shrink-[10000]",
      "min-w-24",
      "max-w-56",
    );
    expect(field.className).not.toMatch(/sm:w-56|sm:flex-none/);
    const toolbar = screen.getByRole("toolbar");
    expect(toolbar).toHaveClass("min-w-0", "flex-nowrap");
    const mine = screen.getByRole("button", {
      name: "Mine and unassigned ones I created",
    });
    expect(mine).toHaveClass("min-w-0", "truncate");
    expect(mine.className).not.toMatch(/(^|\s)shrink-/);
    expect(screen.getByRole("radiogroup", { name: "Layout" })).toHaveClass(
      "shrink-0",
    );
    expect(screen.getByRole("button", { name: "Display" })).toHaveClass(
      "shrink-0",
    );
  });

  // NOTE: fazer-ai/projects#1057. The toolbar's "N tasks" sat loose among the controls and repeated
  // what the groups' chips already said; a board with no groups (the flat list, the Gantt) says it
  // in a header of its own over the tasks instead, never in the toolbar.
  const listHeader = () =>
    screen
      .queryByRole("heading", { name: "Tasks", level: 3 })
      ?.closest("header");

  test("the toolbar carries no task count: a grouped board counts in its groups' chips, with no list header over them", async () => {
    renderBoard("/p/8?layout=list&group=status");
    await waitFor(() =>
      expect(
        document.querySelectorAll("section[data-drop-region]").length,
      ).toBeGreaterThan(0),
    );
    const toolbar = screen.getByRole("toolbar");
    expect(toolbar.textContent).not.toMatch(/\btasks?\b|No tasks/);
    expect(toolbar.querySelector("[aria-live]")).toBeNull();
    expect(listHeader()).toBeFalsy();
    const chips = [
      ...document.querySelectorAll("section[data-drop-region] header"),
    ].map((header) => header.querySelector(".sr-only")?.textContent);
    expect(
      chips.every((chip) => /^(\d+ tasks?|no tasks)$/.test(chip ?? "")),
    ).toBe(true);
  });

  // NOTE: fazer-ai/projects#686.
  test("v goes to the next layout and writes it to the address, and two quick presses move two", async () => {
    const router = renderBoard("/p/8?layout=list&q=a");
    await screen.findByRole("radio", { name: "List" });
    const layout = () =>
      new URLSearchParams(router.state.location.search).get("layout");
    const press = () => fireEvent.keyDown(document.body, { key: "v" });
    press();
    await waitFor(() => expect(layout()).toBe("kanban"));
    expect(screen.getByRole("radio", { name: "Kanban" })).toBeChecked();
    act(() => {
      press();
      press();
    });
    await waitFor(() => expect(layout()).toBe("list"));
    expect(router.state.location.search).toContain("q=a");
  });

  test("v leaves the layout alone while typing, with a modifier or inside a dialog", async () => {
    const router = renderBoard(
      "/p/8?layout=list",
      <div role="dialog" aria-label="Task">
        <button type="button">Inside</button>
      </div>,
    );
    await screen.findByRole("radio", { name: "List" });
    fireEvent.keyDown(searchBox(), { key: "v" });
    fireEvent.keyDown(document.body, { key: "v", metaKey: true });
    fireEvent.keyDown(screen.getByRole("button", { name: "Inside" }), {
      key: "v",
    });
    await act(async () => {});
    expect(router.state.location.search).toBe("?layout=list");
  });

  test("the layout switch says its key", async () => {
    renderBoard("/p/8?layout=list");
    const group = await screen.findByRole("radiogroup", { name: "Layout" });
    expect(group).toHaveAttribute("aria-keyshortcuts", "v");
    fireEvent.focus(within(group).getByRole("radio", { name: "Kanban" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      /Kanban.*V.*Next layout/,
    );
  });

  test("a flat list says how many tasks it holds in a header over the list, not in the toolbar", async () => {
    renderBoard("/p/8?layout=list");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const header = listHeader() as HTMLElement;
    expect(header).toBeTruthy();
    expect(
      within(header).getByText("4", { selector: "[aria-hidden]" }),
    ).toBeInTheDocument();
    expect(header.querySelector(".sr-only")).toHaveTextContent(/^4 tasks$/);
    expect(screen.getByRole("toolbar").textContent).not.toMatch(/\btasks?\b/);
  });

  test("the Gantt says how many tasks it draws in a header over the chart, not in the toolbar", async () => {
    server = server.map((item) =>
      item.id === "1" ? { ...item, dueAt: "2026-09-10T12:00:00.000Z" } : item,
    );
    renderBoard("/p/8?layout=gantt");
    await waitFor(() => expect(listHeader()).toBeTruthy());
    const header = listHeader() as HTMLElement;
    expect(header.querySelector(".sr-only")).toHaveTextContent(/^4 tasks$/);
    expect(screen.getByRole("toolbar").textContent).not.toMatch(/\btasks?\b/);
  });

  test("the total is still read out, out of sight, when a search settles, zero included", async () => {
    renderBoard("/p/8?layout=list&group=status");
    const total = () =>
      document.querySelector("[data-board-total]") as HTMLElement;
    await waitFor(() => expect(total()).toHaveTextContent(/^4 tasks$/));
    expect(total()).toHaveClass("sr-only");
    expect(total()).toHaveAttribute("aria-live", "polite");
    expect(screen.getByRole("toolbar").contains(total())).toBe(false);
    fireEvent.change(searchBox(), { target: { value: "nada-casa-com-isto" } });
    await waitFor(() => expect(total()).toHaveTextContent(/^No tasks$/));
  });

  // NOTE: fazer-ai/projects#1343. "Tasks 4" over "No date (4)" said the same number twice.
  test("a Gantt with no dated task is only its No date list, with no header repeating its count", async () => {
    renderBoard("/p/8?layout=gantt");
    const undated = await screen.findByRole("region", { name: "No date" });
    expect(within(undated).getByRole("heading").textContent).toBe(
      "No date (4)",
    );
    expect(listHeader()).toBeFalsy();
    expect(columnTitles("No date")).toHaveLength(4);
  });

  for (const url of [
    "/p/8?layout=gantt&q=nada-casa-com-isto",
    "/p/8?layout=kanban&group=project&q=nada-casa-com-isto",
  ]) {
    test(`a search that matches nothing says so in ${url.includes("gantt") ? "the Gantt" : "a Kanban grouped by project"}`, async () => {
      renderBoard(url);
      await waitFor(() =>
        expect(screen.getByText("No task matches")).toBeInTheDocument(),
      );
      expect(screen.queryByRole("region", { name: "No date" })).toBeNull();
      expect(listHeader()).toBeFalsy();
    });
  }

  // NOTE: fazer-ai/projects#1343. The New task rows stay where they are with tasks on the board, and
  // the empty state follows them.
  for (const url of [
    "/p/8?layout=list",
    "/p/8?layout=list&group=status",
    "/p/8?layout=kanban",
  ]) {
    for (const [why, query, title] of [
      ["no open task", "", "No open tasks"],
      ["a search with no match", "&q=nada-casa-com-isto", "No task matches"],
    ] as const) {
      test(`${url} with ${why}: the empty state comes after every New task row`, async () => {
        if (query === "") server = [];
        renderBoard(`${url}${query}`);
        const state = expectEmptyState(await screen.findByText(title));
        const rows = screen.getAllByRole("button", { name: "New task" });
        expect(rows.length).toBe(url.includes("kanban") ? 3 : 1);
        for (const row of rows) expect(comesAfter(state, row)).toBe(true);
      });
    }
  }

  test("an empty Kanban column is its header and its New task row, and shows where to drop only while a card is held", async () => {
    server = server.filter((item) => item.id !== "4");
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const list = () =>
      column("Em progresso").querySelector("ul") as HTMLElement;
    const classes = () => list().className.split(" ");
    expect(classes()).toContain("hidden");
    expect(classes()).not.toContain("border-dashed");
    const handle = screen.getByRole("button", { name: "Move Contadores" });
    handle.focus();
    fireEvent.keyDown(handle, { code: "Space", key: " " });
    await tick();
    expect(classes()).not.toContain("hidden");
    expect(classes()).toEqual(
      expect.arrayContaining(["border-dashed", "min-h-16"]),
    );
    fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
    await tick(50);
    expect(classes()).toContain("hidden");
    await keyboardMove("Contadores", ["ArrowRight"]);
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Contadores"]),
    );
    expect(classes()).not.toContain("hidden");
  });

  test("an empty flat list says so in its empty line and draws no header with a zero", async () => {
    renderBoard("/p/8?layout=list&q=nada-casa-com-isto");
    await waitFor(() =>
      expect(screen.getByText("No task matches")).toBeInTheDocument(),
    );
    // NOTE: fazer-ai/projects#1343. The empty state, whose way out of the filter is its action.
    const state = expectEmptyState(screen.getByText("No task matches"));
    // NOTE: an action button carries an icon and its label (AGENTS.md).
    expect(
      within(state)
        .getByRole("button", { name: "Clear filters" })
        .querySelector("svg"),
    ).not.toBeNull();
    expect(listHeader()).toBeFalsy();
  });

  test("the quick filters narrow the same search and live in the URL", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    await toggleShowCompleted();
    await waitFor(() => expect(columnTitles("Tasks")).toContain("Já feita"));
    expect(screen.getByTestId("location")).toHaveTextContent("show=all");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    );
    // NOTE: mine is assigned to me, or created by me and assigned to nobody (Teclado).
    await waitFor(() =>
      expect(columnTitles("Tasks")).toEqual([
        "Kanban",
        "Contadores",
        "Teclado",
        "Já feita",
      ]),
    );
    expect(screen.getByTestId("location")).toHaveTextContent("mine=1");

    fireEvent.change(searchBox(), {
      target: { value: "cont" },
    });
    await waitFor(() => expect(columnTitles("Tasks")).toEqual(["Contadores"]), {
      timeout: 2000,
    });
    expect(screen.getByTestId("location")).toHaveTextContent("q=cont");
  });

  test("two rapid clicks on different quick filters both land, neither losing the other", async () => {
    // NOTE: verifier round (r39 review-loop) — `useSearchParams`'s functional-updater form
    // closes over the render-scoped `searchParams` it was created with (react-router's own
    // `lib.js`), not a queue like React's `setState` updater; two clicks in the same tick both
    // read the SAME pre-click URL, so the second one's `navigate()` overwrites the first one's own
    // change instead of building on it. This fires both clicks with no `waitFor` between them, the
    // shape a fast manual double-click actually has, to catch the race the sequential-click test
    // above (which awaits between clicks) cannot.
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const panel = await openDisplay();
    const showCompleted = within(panel).getByRole("switch", {
      name: "Show completed",
    });
    const onlyMine = screen.getByRole("button", {
      name: "Mine and unassigned ones I created",
    });
    // NOTE: both clicks inside ONE `act()`, not two separate `fireEvent.click` statements: a
    // plain `fireEvent.click` synchronously flushes React's update before returning, which would
    // let the second click's render see the first one's already-committed URL and hide this race
    // entirely. Batching both inside one `act()` is what actually models two events landing in the
    // same tick, before either commits.
    act(() => {
      fireEvent.click(showCompleted);
      fireEvent.click(onlyMine);
    });
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent("show=all");
      expect(screen.getByTestId("location")).toHaveTextContent("mine=1");
    });
    expect(
      within(panel).getByRole("switch", { name: "Show completed" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  test("a quick-filter click immediately followed by a layout tab click keeps both", async () => {
    // NOTE: same race as above, named explicitly in the verifier's report: "Só as minhas... ou a
    // aba Kanban" — the layout `<Tabs>` built its own next URL off the render-scoped `params`
    // rather than the same up-to-date source `update()` uses, so it was vulnerable even after
    // fixing `update()` alone.
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const onlyMine = screen.getByRole("button", {
      name: "Mine and unassigned ones I created",
    });
    const kanbanTab = screen.getByRole("radio", { name: "Kanban" });
    act(() => {
      fireEvent.click(onlyMine);
      fireEvent.click(kanbanTab);
    });
    await waitFor(() => {
      expect(screen.getByTestId("location")).toHaveTextContent("mine=1");
      expect(screen.getByTestId("location")).toHaveTextContent("layout=kanban");
    });
  });

  test("the search box refuses more than the filter DSL's own text limit", async () => {
    // NOTE: round 26 review (r39 review-loop) — `boardFilter` sends this text straight as the
    // DSL's own `text` op, which refuses anything past `FILTER_TEXT_MAX_LENGTH`; pasting a whole
    // task title (up to 500 characters, `TITLE_MAX` in ProjectPage.tsx) into this field used to
    // turn the board into a load-error screen instead of a search. The browser enforces
    // `maxLength` on both typing and paste, so this is the one input-level assertion; the URL's
    // own `?q=` clamp is pinned directly on `parseBoardQuery` in taskBoard.test.ts.
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    expect(searchBox()).toHaveAttribute("maxLength", "200");
  });

  test("reopening a task, then searching for something else, does not resurrect it under the new query", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    await toggleShowCompleted();
    await waitFor(() => expect(columnTitles("Tasks")).toContain("Já feita"));

    await act(async () => {
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Reopen Já feita" }),
      );
    });
    await waitFor(() =>
      expect(writes()).toContain("POST /api/v1/tasks/5/reopen"),
    );

    // NOTE: "zzz" matches nothing, "Já feita" included: a query the reopened task cannot possibly
    // satisfy, so any appearance of it here is the stale `kept` snapshot, not a real result.
    fireEvent.change(searchBox(), {
      target: { value: "zzz" },
    });
    await waitFor(
      () => expect(screen.getByText("No task matches")).toBeInTheDocument(),
      {
        timeout: 2000,
      },
    );
    expect(columnTitles("Tasks")).toEqual([]);
  });

  test("list and board show the same tasks and the same total, and the layout survives in the URL", async () => {
    const router = renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    expect(columnTitles("A fazer")).toEqual(["Kanban", "Contadores", "Visões"]);
    expect(columnTitles("Em progresso")).toEqual(["Teclado"]);
    // NOTE: a done column is there to drop on, empty under "open".
    expect(columnTitles("Concluído")).toEqual([]);
    expect(within(column("A fazer")).getByText("3 tasks")).toBeInTheDocument();
    expect(
      within(column("Concluído")).getByText("no tasks"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    expect(
      within(listHeader() as HTMLElement).getByText("4 tasks"),
    ).toBeInTheDocument();
    expect(router.state.location.search).toBe("?layout=list");
    const [first, second] = searchBodies();
    expect(second ?? first).toEqual(first);
  });

  test("a grouped list's header sticks at the scroller's edge, never above it, with an opaque strip over the gap", async () => {
    // NOTE: a negative inset (-top-3/-top-4) put the header 12/16 px above the scrollport's edge
    // where the engine measures it from the padding box, cutting its title and count (R5 review).
    renderBoard("/p/8?group=status");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const header = column("A fazer").querySelector("header");
    const classes = (header?.className ?? "").split(/\s+/);
    expect(classes).toContain("sticky");
    expect(classes).toContain("top-0");
    expect(classes.some((c) => /^(md:)?-top-/.test(c))).toBe(false);
    expect(classes).toContain("bg-bg-secondary");
    expect(classes).toContain("before:bg-bg-secondary");
  });

  test("an explicit grouping chosen in list survives switching to kanban and back", async () => {
    // NOTE: `writeBoardQuery` used to compare `group` against a layout-adjusted default (kanban's
    // own implicit "status"), so an explicit `group=status` picked in list matched kanban's own
    // fallback there and was silently dropped from the URL; switching back to list then read as
    // ungrouped, since nothing on the URL said otherwise (round 12 review).
    const router = renderBoard("/p/8?group=status");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    expect(await displayChoice("Group by")).toBe("status");

    fireEvent.click(screen.getByRole("radio", { name: "Kanban" }));
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    expect(router.state.location.search).toContain("group=status");

    fireEvent.click(screen.getByRole("radio", { name: "List" }));
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    expect(router.state.location.search).toContain("group=status");
    expect(await displayChoice("Group by")).toBe("status");
  });

  // NOTE: fazer-ai/projects#70. The Kanban's DndContext gets an auto-scroll band of 48 px measured on
  // its own horizontal scroller when a drag starts, not dnd-kit's 20% of it (225 px of a 288 px column
  // at 1440x900, where a pause in the middle of the last column in view scrolled the board).
  test("the Kanban hands DndContext a 48 px auto-scroll band measured on its scroller", async () => {
    // NOTE: DndContext is a memo object, not a function, so the spy renders the real one itself.
    const RealDndContext = dndCore.DndContext;
    const context = spyOn(dndCore, "DndContext").mockImplementation(((
      props: ComponentProps<typeof RealDndContext>,
    ) => <RealDndContext {...props} />) as never);
    try {
      renderBoard("/p/8?layout=kanban");
      await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
      const scroller = column("A fazer").parentElement as HTMLElement;
      Object.defineProperty(scroller, "clientWidth", { value: 1126 });
      const handle = screen.getByRole("button", { name: "Move Contadores" });
      handle.focus();
      fireEvent.keyDown(handle, { code: "Space", key: " " });
      await tick();
      const props = context.mock.calls.at(-1)?.[0];
      expect(
        (props?.autoScroll as dndCore.AutoScrollOptions | undefined)?.threshold
          ?.x,
      ).toBeCloseTo(48 / 1126, 6);
      fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
      await tick();
    } finally {
      context.mockRestore();
    }
  });

  test("a card moved by keyboard to the next column changes status through a single-task patch, announced as it goes", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight"]);

    // NOTE: round 39, "adapt the board to taskMutations" — a status-column drop of a single task
    // (nothing swept alongside it) is now a `patchFields` PATCH, not a `/reorder` call (see
    // `planDrop`): the destination column's order comes from the reread `/tasks/search` answers
    // with, not a client-directed reorder.
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Contadores", "Teclado"]),
    );
    expect(columnTitles("A fazer")).toEqual(["Kanban", "Visões"]);
    const patch = api.calls.find(
      (call) => call.path === "/api/v1/tasks/2" && call.method === "PATCH",
    );
    expect(patch?.body).toEqual({ statusId: "4" });
    expect(patch?.headers["idempotency-key"]).toBeTruthy();
    expect(
      api.calls.find((call) => call.path === "/api/v1/tasks/reorder"),
    ).toBeUndefined();
    expect(server.find((t) => t.id === "2")?.statusId).toBe("4");
    expect(
      within(column("Em progresso")).getByText("2 tasks"),
    ).toBeInTheDocument();
    expect(document.body).toHaveTextContent(
      "Contadores was dropped in Em progresso.",
    );
  });

  test("a card dragged by pointer past another card's bottom lands after it", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const handle = within(column("A fazer")).getByRole("button", {
      name: "Move Contadores",
    });
    const at = (clientX: number, clientY: number) => ({
      clientX,
      clientY,
      isPrimary: true,
      button: 0,
    });
    // NOTE: the moves and the release go to the document, which bubbles them to the sensor: the
    // handle leaves the DOM once the card changes column.
    fireEvent.pointerDown(handle, at(10, 170));
    fireEvent.pointerMove(document, at(20, 175));
    await tick();
    // NOTE: Teclado spans 110 to 150 in the next column; the card's top (160) ends near 220, past it.
    fireEvent.pointerMove(document, at(310, 230));
    await tick();
    fireEvent.pointerMove(document, at(312, 232));
    await tick();
    // NOTE: while held, the card already shows where it will land.
    expect(columnTitles("Em progresso")).toEqual(["Teclado", "Contadores"]);
    fireEvent.pointerUp(document, at(312, 232));
    await tick(50);
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Teclado", "Contadores"]),
    );
    // NOTE: round 39, "adapt the board to taskMutations" — sweeping Teclado ("4") into the block
    // now splits into a single-task `patchFields` PATCH for the dragged task's own status and a
    // POSITION-ONLY `/reorder` for the whole block, which never carries a `statusId` on any branch
    // (see `planDrop`): Teclado's real status is structurally untouched by this write.
    const patch = api.calls.find(
      (call) => call.path === "/api/v1/tasks/2" && call.method === "PATCH",
    );
    expect(patch?.body).toEqual({ statusId: "4" });
    const reorder = api.calls.find(
      (call) => call.path === "/api/v1/tasks/reorder",
    );
    expect(reorder?.body).toEqual({ ids: ["4", "2"] });
  });

  // NOTE: fazer-ai/projects#60, verifier. Released over the toolbar above the board, the pointer is
  // in no column: the card goes back where it was, with nothing written.
  test("a card released above the board, over no column, is put back without a write", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const before = columnTitles("A fazer");
    const handle = within(column("A fazer")).getByRole("button", {
      name: "Move Contadores",
    });
    const at = (clientX: number, clientY: number) => ({
      clientX,
      clientY,
      isPrimary: true,
      button: 0,
    });
    fireEvent.pointerDown(handle, at(10, 170));
    fireEvent.pointerMove(document, at(20, 175));
    await tick();
    for (const [x, y] of [
      [140, 30],
      [310, 40],
      [312, 42],
    ] as const) {
      fireEvent.pointerMove(document, at(x, y));
      await tick();
    }
    fireEvent.pointerUp(document, at(312, 42));
    await tick(50);
    expect(columnTitles("A fazer")).toEqual(before);
    expect(columnTitles("Em progresso")).toEqual(["Teclado"]);
    expect(writes()).toEqual([]);
  });

  test("a card released on a column's header, above its list, lands in that column", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const handle = within(column("A fazer")).getByRole("button", {
      name: "Move Contadores",
    });
    const at = (clientX: number, clientY: number) => ({
      clientX,
      clientY,
      isPrimary: true,
      button: 0,
    });
    fireEvent.pointerDown(handle, at(10, 170));
    fireEvent.pointerMove(document, at(20, 175));
    await tick();
    // NOTE: the section starts at 72, its list at 100: 85 is on the header.
    for (const [x, y] of [
      [310, 85],
      [312, 86],
    ] as const) {
      fireEvent.pointerMove(document, at(x, y));
      await tick();
    }
    fireEvent.pointerUp(document, at(312, 86));
    await tick(50);
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toContain("Contadores"),
    );
  });

  test("moving down within a column persists the order", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Kanban", ["ArrowDown", "ArrowDown"]);
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual([
        "Contadores",
        "Visões",
        "Kanban",
      ]),
    );
    const reorder = api.calls.find(
      (call) => call.path === "/api/v1/tasks/reorder",
    );
    expect(reorder?.body).toEqual({ ids: ["2", "3", "1"] });
    expect(
      [...server]
        .filter((t) => t.statusId === "2" && t.projectId === "8")
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((t) => t.title),
    ).toEqual(["Contadores", "Visões", "Kanban"]);
  });

  // NOTE: fazer-ai/projects#54. A position-only reorder took no lock, so a second drag made before
  // the first `/reorder` answered went out at once; when it reached the server first, the first
  // (older) order landed after it and replaced the reader's later choice. The list and the Kanban
  // drop through the same `onDrop`.
  const racing = (failFirst: boolean) => {
    const firstReorder = deferred();
    const secondReorder = deferred();
    const thirdReorder = deferred();
    const base = routes();
    const reorderRoute = base["POST /api/v1/tasks/reorder"] as (
      call: FakeCall,
    ) => unknown;
    let reorders = 0;
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/tasks/reorder": async (call: FakeCall) => {
        reorders += 1;
        if (reorders === 1) {
          await firstReorder.promise;
          if (failFirst) return reply(422, { error: "Não deu." });
        }
        if (reorders === 2) await secondReorder.promise;
        if (reorders === 3) await thirdReorder.promise;
        return reorderRoute(call);
      },
    });
    const sent = () =>
      api.calls
        .filter((call) => call.path === "/api/v1/tasks/reorder")
        .map((call) => call.body);
    const searches = () =>
      api.calls.filter((call) => call.path === "/api/v1/tasks/search").length;
    const serverOrder = () =>
      [...server]
        .filter((t) => t.statusId === "2" && t.projectId === "8")
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((t) => t.title);
    return {
      firstReorder,
      secondReorder,
      thirdReorder,
      sent,
      searches,
      serverOrder,
    };
  };

  for (const [layout, url] of [
    ["Kanban", "/p/8?layout=kanban"],
    ["list", "/p/8?group=status"],
  ] as const) {
    test(`two manual reorders in a row reach the server in order, so the later one stays (${layout})`, async () => {
      const race = racing(false);
      renderBoard(url);
      await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
      await keyboardMove("Kanban", ["ArrowDown", "ArrowDown"]);
      await waitFor(() =>
        expect(columnTitles("A fazer")).toEqual([
          "Contadores",
          "Visões",
          "Kanban",
        ]),
      );
      await keyboardMove("Kanban", ["ArrowUp", "ArrowUp"]);
      await waitFor(() =>
        expect(columnTitles("A fazer")).toEqual([
          "Kanban",
          "Contadores",
          "Visões",
        ]),
      );
      expect(race.sent()).toEqual([{ ids: ["2", "3", "1"] }]);
      await act(async () => {
        race.firstReorder.resolve();
      });
      await waitFor(() =>
        expect(race.sent()).toEqual([
          { ids: ["2", "3", "1"] },
          { ids: ["1", "2", "3"] },
        ]),
      );
      // NOTE: the board is not read again while the second reorder is still on its way: a read in
      // between showed the older order until the second one landed.
      const searchesBefore = race.searches();
      await tick(100);
      expect(race.searches()).toBe(searchesBefore);
      expect(columnTitles("A fazer")).toEqual([
        "Kanban",
        "Contadores",
        "Visões",
      ]);
      await act(async () => {
        race.secondReorder.resolve();
      });
      await waitFor(() =>
        expect(race.searches()).toBeGreaterThan(searchesBefore),
      );
      await waitFor(() =>
        expect(race.serverOrder()).toEqual(["Kanban", "Contadores", "Visões"]),
      );
      await waitFor(() =>
        expect(columnTitles("A fazer")).toEqual(race.serverOrder()),
      );
    });
  }

  test("a drag queued behind a reorder that fails is not sent on the order that never happened, and the board ends as the server has it", async () => {
    // NOTE: the second drag was planned on the order the first one showed. Sent anyway, its block
    // landed where its earliest id sat on the order the server really kept, which put the task
    // somewhere the reader never dropped it (#150, s3). It is dropped instead, the board is read
    // again and the reader is told.
    const race = racing(true);
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Kanban", ["ArrowDown", "ArrowDown"]);
    await keyboardMove("Kanban", ["ArrowUp"]);
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual([
        "Contadores",
        "Kanban",
        "Visões",
      ]),
    );
    await act(async () => {
      race.firstReorder.resolve();
    });
    expect(
      await findToast("Could not move “Kanban”. Não deu."),
    ).toBeInTheDocument();
    expect(
      await findToast(
        "Could not move “Kanban”. An earlier move failed, so the board was put back as saved.",
      ),
    ).toBeInTheDocument();
    // NOTE: #61 on top of #150: the discarded drag's outcome is read out once, by its toast.
    await tick(100);
    expect(liveTexts(/earlier move failed/)).toHaveLength(1);
    // NOTE: nothing puts the second drag's own snapshot back: it still held the failed order.
    expect(columnTitles("A fazer")).toEqual(["Kanban", "Contadores", "Visões"]);
    await tick(100);
    expect(race.sent()).toEqual([{ ids: ["2", "3", "1"] }]);
    expect(race.serverOrder()).toEqual(["Kanban", "Contadores", "Visões"]);
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual(race.serverOrder()),
    );
  });

  test("a drag made after the failure settled plans on the order put back, and goes out", async () => {
    const race = racing(true);
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Kanban", ["ArrowDown", "ArrowDown"]);
    await act(async () => {
      race.firstReorder.resolve();
    });
    expect(
      await findToast("Could not move “Kanban”. Não deu."),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual([
        "Kanban",
        "Contadores",
        "Visões",
      ]),
    );
    await keyboardMove("Kanban", ["ArrowDown"]);
    await act(async () => {
      race.secondReorder.resolve();
    });
    await waitFor(() =>
      expect(race.serverOrder()).toEqual(["Contadores", "Kanban", "Visões"]),
    );
    expect(race.sent()[1]).toEqual({ ids: ["2", "1"] });
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual(race.serverOrder()),
    );
  });

  test("a reread from outside the drop waits for the reorder on its way instead of showing the older order", async () => {
    const race = racing(false);
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Kanban", ["ArrowDown", "ArrowDown"]);
    const intended = ["Contadores", "Visões", "Kanban"];
    await waitFor(() => expect(columnTitles("A fazer")).toEqual(intended));
    const searchesBefore = race.searches();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await tick(LIVE_DEBOUNCE_MS + 100);
    expect(race.searches()).toBe(searchesBefore);
    expect(columnTitles("A fazer")).toEqual(intended);
    await act(async () => {
      race.firstReorder.resolve();
    });
    await waitFor(() => expect(race.serverOrder()).toEqual(intended));
    await waitFor(() =>
      expect(race.searches()).toBeGreaterThan(searchesBefore),
    );
    expect(columnTitles("A fazer")).toEqual(intended);
  });

  test("three drags in a row: the board never goes back to an older order while a later reorder is on its way", async () => {
    // NOTE: #150, s4. The first drop waited only for the reorders queued when its own answered, so
    // a third drag made after that read the board once the second landed, and the board showed the
    // second's order over the third until the third landed. Every read of the board now waits for
    // the queue to empty.
    const race = racing(false);
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Kanban", ["ArrowDown", "ArrowDown"]);
    await keyboardMove("Kanban", ["ArrowUp"]);
    await act(async () => {
      race.firstReorder.resolve();
    });
    await waitFor(() => expect(race.sent()).toHaveLength(2));
    await keyboardMove("Kanban", ["ArrowUp"]);
    const intended = ["Kanban", "Contadores", "Visões"];
    await waitFor(() => expect(columnTitles("A fazer")).toEqual(intended));
    await act(async () => {
      race.secondReorder.resolve();
    });
    await waitFor(() => expect(race.sent()).toHaveLength(3));
    for (let sample = 0; sample < 10; sample++) {
      await tick(20);
      expect(columnTitles("A fazer")).toEqual(intended);
    }
    await act(async () => {
      race.thirdReorder.resolve();
    });
    await waitFor(() => expect(race.serverOrder()).toEqual(intended));
    for (let sample = 0; sample < 10; sample++) {
      await tick(20);
      expect(columnTitles("A fazer")).toEqual(intended);
    }
  });

  test("a locked task swept into a same-group manual reorder is only repositioned, never re-statused (family sweep)", async () => {
    // NOTE: round 17/18 named the status-column path specifically (a swept task's real status
    // silently forced by `statusId`). This pins the OTHER branch a manual reorder can take --
    // staying within one column (`sameGroup` in planDrop) -- which never sends a `statusId` at
    // all, so a locked/stale task swept into its block by the SAME `reorderBlock` mechanism can
    // only have its POSITION changed, never its real status, structurally, with no `isLocked`
    // filter needed on this branch. Completing "Contadores" here with the reread permanently
    // stuck (same technique as the "leaves the row checked and disabled" test) leaves it visible,
    // locked, and stale in "A fazer" while an unrelated task ("Visões") is dragged past it.
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/tasks/:id/complete": () => {
        searchGate = new Promise(() => {});
        const done = inStatus(server.find((t) => t.id === "2") as Task, "6");
        server = server.map((t) => (t.id === "2" ? done : t));
        return { task: done, rolled: null };
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Complete Contadores" }),
      );
    });
    expect(columnTitles("A fazer")).toEqual(["Kanban", "Contadores", "Visões"]);
    await keyboardMove("Visões", ["ArrowUp", "ArrowUp"]);
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual([
        "Visões",
        "Kanban",
        "Contadores",
      ]),
    );
    const reorder = api.calls.find(
      (call) => call.path === "/api/v1/tasks/reorder",
    );
    expect(reorder?.body).toEqual({ ids: ["3", "1", "2"] });
    expect(server.find((t) => t.id === "2")?.statusId).toBe("6");
  });

  // NOTE: fazer-ai/projects#1488. The server has no such task: its place cannot be saved.
  test("a task not saved yet does not move, which a toast says, and one dragged past it and another is saved without it", async () => {
    server = [{ ...(server[0] as Task), id: "offline-k1" }, ...server.slice(1)];
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const sent = () =>
      api.calls.filter((call) => call.path === "/api/v1/tasks/reorder");
    await keyboardMove("Kanban", ["ArrowDown"]);
    expect(
      await findToast(
        "Could not move “Kanban”. A task that is not saved yet stays at the top until it is.",
      ),
    ).toBeInTheDocument();
    await keyboardMove("Contadores", ["ArrowUp"]);
    expect(
      await findToast(
        "Could not move “Contadores”. A task that is not saved yet stays at the top until it is.",
      ),
    ).toBeInTheDocument();
    expect(columnTitles("A fazer")).toEqual(["Kanban", "Contadores", "Visões"]);
    expect(sent()).toEqual([]);
    await keyboardMove("Visões", ["ArrowUp", "ArrowUp"]);
    await waitFor(() =>
      expect(sent().map((call) => call.body)).toEqual([{ ids: ["3", "2"] }]),
    );
  });

  test("a filter change during a failing assignee drop also skips the stale rollback (family sweep)", async () => {
    // NOTE: round 18's own fix lives in the ONE shared catch block every branch of onDrop goes
    // through (patch-only, patch+reorder, reorder-only), so the query-key guard already covers a
    // patch-carrying drop (assignee/label/priority), not just a status-column one. This pins that
    // generalization instead of asserting it from the status-only test alone.
    const gate = deferred();
    // NOTE: Lucas holds "Visões", or he gets no column to drop on (#57: the assignee columns are
    // the people this board's tasks name).
    server = server.map((t) =>
      t.id === "3"
        ? {
            ...t,
            assignees: [
              {
                id: "7",
                handle: "lucas",
                name: "Lucas",
                kind: "HUMAN",
                avatarUrl: null,
              },
            ],
          }
        : t,
    );
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": async () => {
        await gate.promise;
        return reply(422, { error: "Não deu." });
      },
    });
    renderBoard("/p/8?layout=kanban&group=assignee");
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Lucas" })).toBeInTheDocument(),
    );
    // NOTE: "Já feita" (id 5) carries no assignees, so revealing it lands it in "No assignee",
    // not a column this grouping even has a "Concluído" region for. "Teclado" (id 4) has no
    // assignees either, and grouping is independent of status, so it belongs here too.
    expect(columnTitles("No assignee")).toEqual(["Contadores", "Teclado"]);
    await keyboardMove("Kanban", ["ArrowRight"]);
    await toggleShowCompleted();
    await waitFor(() =>
      expect(columnTitles("No assignee")).toEqual([
        "Contadores",
        "Teclado",
        "Já feita",
      ]),
    );
    searchGate = new Promise(() => {});
    await act(async () => {
      gate.resolve();
    });
    expect(
      await findToast("Could not move “Kanban”. Não deu."),
    ).toBeInTheDocument();
    expect(columnTitles("No assignee")).toEqual([
      "Contadores",
      "Teclado",
      "Já feita",
    ]);
  });

  test("a failed move puts the card back and says why", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    failWrites = true;
    // NOTE: the reread after the failure never answers: putting the card back is the board's job.
    searchGate = new Promise(() => {});
    await keyboardMove("Contadores", ["ArrowRight"]);
    expect(
      await findToast("Could not move “Contadores”. Não deu."),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual([
        "Kanban",
        "Contadores",
        "Visões",
      ]),
    );
    expect(columnTitles("Em progresso")).toEqual(["Teclado"]);
  });

  // NOTE: fazer-ai/projects#61. dnd-kit said "dropped in" the moment the key let go, and nothing said
  // otherwise when the write failed and the card went back. A drop that lands is now read out by the
  // board's region once its write answered; one that does not is read out once, by its toast, with
  // the reason, and never as dropped (#61, Codex r6: the toast is a plain Radix toast again).
  test.each([
    [
      "a failed move",
      () => {
        failWrites = true;
      },
      ["ArrowRight"],
      "Could not move “Contadores”. Não deu.",
    ],
    [
      "a move whose position did not save",
      () => {
        const base = routes();
        api.restore();
        api = installFakeApi({
          ...base,
          "POST /api/v1/tasks/reorder": () =>
            reply(500, { error: "Something went wrong" }),
        });
      },
      ["ArrowRight", "ArrowDown"],
      "Moved “Contadores”, but could not save its position. Something went wrong on the server. Try again in a few moments.",
    ],
  ])(
    "%s is read out once, by its toast, and never as dropped",
    async (_label, arrange, keys, toast) => {
      arrange();
      renderBoard("/p/8?layout=kanban");
      await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
      searchGate = new Promise(() => {});
      await keyboardMove("Contadores", keys);
      expect(await findToast(toast)).toBeInTheDocument();
      // NOTE: Radix renders a toast's announcement a frame after the toast itself.
      await tick(100);
      const heard = liveTexts(/could not/i);
      expect(heard).toHaveLength(1);
      expect(heard[0]).toContain(toast);
      // NOTE: neither the board's "was dropped in" nor dnd-kit's own "was dropped over", and nothing
      // else from the board's region.
      expect(document.body).not.toHaveTextContent(/dropped/i);
      expect(document.body).not.toHaveTextContent(/was saved/);
    },
  );

  test("a move that lands is read out as dropped only after its write answered", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const gate = deferred<void>();
    const base = routes();
    const patch = base["PATCH /api/v1/tasks/:id"];
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": async (call) => {
        await gate.promise;
        return patch?.(call);
      },
    });
    await keyboardMove("Contadores", ["ArrowRight"]);
    expect(document.body).not.toHaveTextContent(
      "Contadores was dropped in Em progresso.",
    );
    gate.resolve();
    const said = await screen.findByText(
      "Contadores was dropped in Em progresso.",
    );
    expect(said.closest('[aria-live="polite"]')).not.toBeNull();
  });

  // NOTE: #61, Codex r1. A drop into another column past a card there is a PATCH (the status) and
  // then a reorder (the place): with the PATCH through and the reorder refused, the task is in the
  // new column, and saying it stayed in the old one was false.
  test("a move whose status saved but whose position did not stays where it was dropped, and says so", async () => {
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/tasks/reorder": () =>
        reply(500, { error: "Something went wrong" }),
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    searchGate = new Promise(() => {});
    await keyboardMove("Contadores", ["ArrowRight", "ArrowDown"]);
    expect(writes()).toEqual([
      "PATCH /api/v1/tasks/2",
      "POST /api/v1/tasks/reorder",
    ]);
    expect(
      await findToast(
        /^Moved “Contadores”, but could not save its position\. \S/,
      ),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("Could not move “Contadores”");
    expect(columnTitles("Em progresso")).toContain("Contadores");
    expect(columnTitles("A fazer")).not.toContain("Contadores");
  });

  // NOTE: #61, Codex r6. After a drop that did not end clean, what the board shows is an order the
  // server did not take (with the server at [A,B,C,D] and the screen at [B,C,D,A], moving A up sent
  // [A,D]). No drag starts until the board is read again and shows the server's order.
  test("after a move whose position did not save, no drag starts until the board is read again", async () => {
    const base = routes();
    let failReorder = true;
    const reorder = base["POST /api/v1/tasks/reorder"];
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/tasks/reorder": (call: FakeCall) =>
        failReorder
          ? reply(500, { error: "Something went wrong" })
          : reorder?.(call),
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const reread = deferred<void>();
    searchGate = reread.promise;
    await keyboardMove("Contadores", ["ArrowRight", "ArrowDown"]);
    await screen.findByText(/^Moved “Contadores”, but could not save/);
    const handle = screen.getByRole("button", { name: "Move Visões" });
    expect(handle).toHaveAttribute("aria-disabled", "true");
    await keyboardMove("Visões", ["ArrowUp"]);
    expect(writes()).toEqual([
      "PATCH /api/v1/tasks/2",
      "POST /api/v1/tasks/reorder",
    ]);
    failReorder = false;
    await act(async () => {
      reread.resolve();
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Move Visões" }),
      ).toHaveAttribute("aria-disabled", "false"),
    );
    await keyboardMove("Visões", ["ArrowUp"]);
    await waitFor(() =>
      expect(writes()).toEqual([
        "PATCH /api/v1/tasks/2",
        "POST /api/v1/tasks/reorder",
        "POST /api/v1/tasks/reorder",
      ]),
    );
  });

  test("after a failed move, no drag starts until the board is read again, and the task is back in its own column meanwhile", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    failWrites = true;
    const reread = deferred<void>();
    searchGate = reread.promise;
    await keyboardMove("Contadores", ["ArrowRight"]);
    await findToast("Could not move “Contadores”. Não deu.");
    expect(columnTitles("A fazer")).toContain("Contadores");
    expect(columnTitles("Em progresso")).toEqual(["Teclado"]);
    await keyboardMove("Kanban", ["ArrowRight"]);
    expect(writes()).toEqual(["PATCH /api/v1/tasks/2"]);
    await act(async () => {
      reread.resolve();
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Move Kanban" }),
      ).toHaveAttribute("aria-disabled", "false"),
    );
  });

  // NOTE: #61, Codex r8. The lock only stops new drags: one already under way when the reconciliation
  // began was dropped on the order the board showed then, and its reorder sent a block the server
  // never had ([A,D] with the server at [A,B,C,D]). A drop that ends while the board reconciles
  // writes nothing, goes back, and says so.
  test("a drag already under way when the reconciliation begins writes nothing when dropped, and is put back", async () => {
    const gate = deferred<void>();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/tasks/reorder": async () => {
        await gate.promise;
        return reply(500, { error: "Something went wrong" });
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Kanban", ["ArrowDown", "ArrowDown"]);
    expect(writes()).toEqual(["POST /api/v1/tasks/reorder"]);
    const reread = deferred<void>();
    searchGate = reread.promise;
    const handle = screen.getByRole("button", { name: "Move Contadores" });
    handle.focus();
    fireEvent.keyDown(handle, { code: "Space", key: " " });
    await tick();
    fireEvent.keyDown(document, { code: "ArrowDown", key: "ArrowDown" });
    await tick();
    await act(async () => {
      gate.resolve();
    });
    await screen.findByText(/^Could not move “Kanban”/);
    fireEvent.keyDown(document, { code: "Space", key: " " });
    await tick(50);
    expect(writes()).toEqual(["POST /api/v1/tasks/reorder"]);
    // NOTE: #1363. On the screen, and not said a second time by the board's region.
    await findToast("Could not move “Contadores”. Try again in a moment.");
    expect(
      screen.queryByText("Could not move Contadores. It stayed in A fazer."),
    ).toBeNull();
    await act(async () => {
      reread.resolve();
    });
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual([
        "Kanban",
        "Contadores",
        "Visões",
      ]),
    );
  });

  // NOTE: #1363. The task began to be saved with its card already in the air.
  for (const { keys, toast } of [
    { keys: ["ArrowRight"], toast: true },
    { keys: [], toast: false },
  ]) {
    test(`a card dropped ${toast ? "elsewhere" : "where it was"} while its task is being saved ${toast ? "says on the screen it was not moved" : "shows no toast"}`, async () => {
      const gate = deferred<void>();
      const base = routes();
      const patch = base["PATCH /api/v1/tasks/:id"];
      api.restore();
      api = installFakeApi({
        ...base,
        "PATCH /api/v1/tasks/:id": async (call) => {
          await gate.promise;
          return patch?.(call);
        },
      });
      renderBoard("/p/8?layout=kanban");
      await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
      const handle = screen.getByRole("button", { name: "Move Contadores" });
      handle.focus();
      fireEvent.keyDown(handle, { code: "Space", key: " " });
      await tick();
      for (const key of keys) {
        fireEvent.keyDown(document, { code: key, key });
        await tick();
      }
      let saving: Promise<unknown> = Promise.resolve();
      act(() => {
        saving = patchFields("2", { priority: 3 });
      });
      fireEvent.keyDown(document, { code: "Space", key: " " });
      await tick(50);
      expect(writes()).toEqual(["PATCH /api/v1/tasks/2"]);
      expect(columnTitles("A fazer")).toContain("Contadores");
      expect(toastTexts()).toEqual(
        toast ? ["Could not move “Contadores”. Try again in a moment."] : [],
      );
      await act(async () => {
        gate.resolve();
        await saving;
      });
    });
  }

  // NOTE: #61, Codex r7. A live reread started during the reconciliation (a socket event, a focus)
  // aborts the reconciliation's own read, which then settles having applied nothing: the drag stays
  // off until a read that applies data lands.
  test("a live reread in the middle of the reconciliation keeps the drag off until a read applies", async () => {
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/tasks/reorder": () =>
        reply(500, { error: "Something went wrong" }),
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const first = deferred<void>();
    searchGate = first.promise;
    await keyboardMove("Contadores", ["ArrowRight", "ArrowDown"]);
    await screen.findByText(/^Moved “Contadores”, but could not save/);
    const second = deferred<void>();
    searchGate = second.promise;
    act(() => {
      void live();
    });
    await tick(50);
    await act(async () => {
      first.resolve();
    });
    await tick(50);
    expect(
      screen
        .getByRole("button", { name: "Move Visões" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    await act(async () => {
      second.resolve();
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Move Visões" }),
      ).toHaveAttribute("aria-disabled", "false"),
    );
  });

  // NOTE: the second failure's reread replaces the first's, which then settles without having read
  // anything: the lock holds until the read that counts lands.
  test("two failed moves in a row keep the drag off until the last reread lands", async () => {
    const gate = deferred<void>();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": async () => {
        await gate.promise;
        return reply(422, { error: "Não deu." });
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight"]);
    await keyboardMove("Visões", ["ArrowRight"]);
    const reread = deferred<void>();
    searchGate = reread.promise;
    await act(async () => {
      gate.resolve();
    });
    await findToast("Could not move “Visões”. Não deu.");
    await tick(50);
    expect(screen.getByRole("button", { name: "Move Kanban" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await act(async () => {
      reread.resolve();
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Move Kanban" }),
      ).toHaveAttribute("aria-disabled", "false"),
    );
  });

  // NOTE: #61, Codex r2. The outcome waited on `invalidate`, which waits on every live read: one that
  // never answered kept a saved drop from being read out at all.
  test("a saved move is read out even while the reread after it never answers", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    searchGate = new Promise(() => {});
    await keyboardMove("Contadores", ["ArrowRight"]);
    const said = await screen.findByText(
      "Contadores was dropped in Em progresso.",
    );
    expect(said.closest('[aria-live="polite"]')).not.toBeNull();
    expect(writes()).toEqual(["PATCH /api/v1/tasks/2"]);
  });

  // NOTE: #61, Codex r2. A recurring task dropped in DONE rolls to its next date and stays open
  // (docs/recurrence.md): the PATCH answers 200 with the task still in its own status. The drop said
  // it landed in DONE and the card sat there until the reread.
  function rollingPatch(gate?: Promise<void>) {
    const base = routes();
    const patch = base["PATCH /api/v1/tasks/:id"];
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": async (call: FakeCall) => {
        const id = call.path.split("/").pop() as string;
        const body = call.body as { statusId?: string };
        if (body.statusId !== "6") return patch?.(call);
        await gate;
        server = server.map((t) =>
          t.id === id ? { ...t, dueAt: "2026-09-30T15:00:00.000Z" } : t,
        );
        return server.find((t) => t.id === id);
      },
      "POST /api/v1/tasks/reorder": () =>
        reply(500, { error: "Something went wrong" }),
    });
  }

  test("a recurring task dropped in a done column is read out where it really is, and shown there", async () => {
    rollingPatch();
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    searchGate = new Promise(() => {});
    await keyboardMove("Contadores", ["ArrowRight", "ArrowRight"]);
    const said = await screen.findByText(
      "Contadores was saved, and is in A fazer.",
    );
    expect(said.closest('[aria-live="polite"]')).not.toBeNull();
    expect(document.body).not.toHaveTextContent(
      "Contadores was dropped in Concluído.",
    );
    expect(columnTitles("A fazer")).toContain("Contadores");
    expect(columnTitles("Concluído")).toEqual([]);
  });

  // NOTE: #61, Codex r5 and r6. The drop's optimistic order is not the server's after the roll (its
  // reorder was never sent), so no drag starts until the board is read again, which puts the order
  // back as saved. Putting the whole snapshot back instead undid other drops (Codex r6).
  test("a recurring task dropped before a done task: no drag starts on the order the drop showed, and the reread puts it back", async () => {
    rollingPatch();
    server = server.map((t) => (t.id === "5" ? { ...t, sortOrder: 512 } : t));
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await toggleShowCompleted();
    await waitFor(() =>
      expect(columnTitles("Concluído")).toEqual(["Já feita"]),
    );
    expect(columnTitles("A fazer")).toEqual(["Kanban", "Contadores", "Visões"]);
    const reread = deferred<void>();
    searchGate = reread.promise;
    await keyboardMove("Visões", ["ArrowRight", "ArrowRight", "ArrowUp"]);
    expect(
      await screen.findByText("Visões was saved, and is in A fazer."),
    ).toBeInTheDocument();
    expect(writes()).toEqual(["PATCH /api/v1/tasks/3"]);
    expect(columnTitles("Concluído")).toEqual(["Já feita"]);
    // NOTE: shown as the answer has it, with the next date the roll gave it (it had none).
    expect(
      within(column("A fazer"))
        .getByRole("link", { name: "Visões" })
        .closest("li")?.textContent,
    ).not.toBe("Visões");
    await keyboardMove("Kanban", ["ArrowDown"]);
    expect(writes()).toEqual(["PATCH /api/v1/tasks/3"]);
    await act(async () => {
      reread.resolve();
    });
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual([
        "Kanban",
        "Contadores",
        "Visões",
      ]),
    );
  });

  test("a recurring task dropped in a done column among others sends no reorder, and is not reported as moved there", async () => {
    rollingPatch();
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await toggleShowCompleted();
    await waitFor(() =>
      expect(columnTitles("Concluído")).toEqual(["Já feita"]),
    );
    searchGate = new Promise(() => {});
    await keyboardMove("Contadores", ["ArrowRight", "ArrowRight", "ArrowDown"]);
    expect(
      await screen.findByText("Contadores was saved, and is in A fazer."),
    ).toBeInTheDocument();
    expect(writes()).toEqual(["PATCH /api/v1/tasks/2"]);
    expect(document.body).not.toHaveTextContent(/could not save its position/);
    expect(document.body).not.toHaveTextContent("Could not move");
    expect(columnTitles("A fazer")).toContain("Contadores");
    expect(columnTitles("Concluído")).toEqual(["Já feita"]);
  });

  // NOTE: #61, Codex r6. The roll put the snapshot taken when its drop started back, which undid a
  // drop of another task made while its PATCH was on.
  test("a drop of another task made while a recurring task's PATCH was on stays when that task rolls", async () => {
    const gate = deferred<void>();
    rollingPatch(gate.promise);
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    searchGate = new Promise(() => {});
    await keyboardMove("Contadores", ["ArrowRight", "ArrowRight"]);
    await keyboardMove("Visões", ["ArrowRight"]);
    await screen.findByText("Visões was dropped in Em progresso.");
    expect(columnTitles("Em progresso")).toContain("Visões");
    await act(async () => {
      gate.resolve();
    });
    await screen.findByText("Contadores was saved, and is in A fazer.");
    expect(columnTitles("Em progresso")).toContain("Visões");
    expect(columnTitles("A fazer")).toContain("Contadores");
    expect(columnTitles("A fazer")).not.toContain("Visões");
  });

  // NOTE: #61, Codex r4. A drop whose answer comes after the reader left the page is still read out,
  // by its toast, exactly once.
  test("a failed drop answered after the board is gone is read out by its toast", async () => {
    const gate = deferred();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": async () => {
        await gate.promise;
        return reply(422, { error: "Não deu." });
      },
    });
    const router = renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight"]);
    await act(async () => {
      await router.navigate("/elsewhere");
    });
    expect(screen.queryByRole("list", { name: "A fazer" })).toBeNull();
    await act(async () => {
      gate.resolve();
    });
    expect(
      await findToast("Could not move “Contadores”. Não deu."),
    ).toBeInTheDocument();
    await tick(100);
    const said = liveTexts(/could not/i);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Could not move “Contadores”. Não deu.");
  });

  // NOTE: #61, Codex r1. The region the outcome is read in used to sit inside the DataBoundary, so a
  // filter changed while the write was on (the board loading again, its skeleton in place of the
  // columns) unmounted it, and the outcome was never read.
  test("a drop's outcome is still read out when the board is loading again under a new filter", async () => {
    const gate = deferred();
    const base = routes();
    const patch = base["PATCH /api/v1/tasks/:id"];
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": async (call: FakeCall) => {
        await gate.promise;
        return patch?.(call);
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight"]);
    searchGate = new Promise(() => {});
    await toggleShowCompleted();
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "A fazer" })).toBeNull(),
    );
    await act(async () => {
      gate.resolve();
    });
    const said = await screen.findByText(
      "Contadores was dropped in Em progresso.",
    );
    expect(said.closest('[aria-live="polite"]')).not.toBeNull();
  });

  // NOTE: fazer-ai/projects#62. A 503 with no body, a proxy's 502 page or a request nobody answered
  // used to put "HTTP 503" (or the English body of a 5xx) after the colon.
  test.each([
    ["an empty 503", () => reply(503, "")],
    [
      "a 500 with the server's English body",
      () => reply(500, { error: "Something went wrong" }),
    ],
    [
      "a request nobody answered",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])(
    "a move that fails with %s says what to do, never the status or the body",
    async (_label, fail) => {
      const base = routes();
      api.restore();
      api = installFakeApi({
        ...base,
        "PATCH /api/v1/tasks/:id": fail,
        "POST /api/v1/tasks/reorder": fail,
      });
      renderBoard("/p/8?layout=kanban");
      await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
      searchGate = new Promise(() => {});
      await keyboardMove("Contadores", ["ArrowRight"]);
      const toast = await findToast(
        /^Could not move “Contadores”\. .*(Try again in a few moments|Check your connection and try again)\.$/,
      );
      expect(toast.textContent).not.toMatch(
        /HTTP \d|Something went wrong$|Failed to fetch/,
      );
    },
  );

  test("a filter change while a drop is failing keeps the new query's own results, not the old snapshot", async () => {
    // NOTE: `previous` (the snapshot the catch block restores on failure) belongs to the query the
    // drop STARTED under. Switching "Show completed" mid-flight makes `useResource` clear
    // `board.data` and start a fresh read for the NEW query (its own effect keys on
    // filterKey/sortKey); blindly restoring `previous` on the later failure would stomp that fresh
    // state with the OLD query's stale one, and `setData` itself would also silently cancel
    // whatever the new query's own read was about to deliver via `useResource`'s seq guard (round
    // 18 review). "Já feita" (id 5, already DONE) is invisible under the default `show=open` and
    // only appears once "Show completed" switches the query to `show=all`.
    const gate = deferred();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      // NOTE: round 39, "adapt the board to taskMutations" — a single-task status-column move
      // (nothing swept alongside it, see `planDrop`) is now a `patchFields` PATCH, never a
      // `/reorder` call.
      "PATCH /api/v1/tasks/:id": async () => {
        await gate.promise;
        return reply(422, { error: "Não deu." });
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    expect(columnTitles("Concluído")).toEqual([]);
    await keyboardMove("Contadores", ["ArrowRight"]);
    await toggleShowCompleted();
    await waitFor(() =>
      expect(columnTitles("Concluído")).toEqual(["Já feita"]),
    );
    // NOTE: same technique as "a failed move puts the card back and says why" above: the failing
    // write's own reread must never answer, so what is on screen right after the catch runs is
    // purely the catch's own doing.
    searchGate = new Promise(() => {});
    await act(async () => {
      gate.resolve();
    });
    expect(
      await findToast("Could not move “Contadores”. Não deu."),
    ).toBeInTheDocument();
    expect(columnTitles("Concluído")).toEqual(["Já feita"]);
  });

  test("grouped by assignee: nobody's column and one per person; dropping on Lucas makes him the only assignee", async () => {
    // NOTE: Lucas holds "Visões", or he gets no column to drop on (#57: the assignee columns are
    // the people this board's tasks name).
    server = server.map((t) =>
      t.id === "3"
        ? {
            ...t,
            assignees: [
              {
                id: "7",
                handle: "lucas",
                name: "Lucas",
                kind: "HUMAN",
                avatarUrl: null,
              },
            ],
          }
        : t,
    );
    renderBoard("/p/8?layout=kanban&group=assignee");
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Lucas" })).toBeInTheDocument(),
    );
    expect(
      screen
        .getAllByRole("region")
        .filter((region) => region.tagName === "SECTION")
        .map((region) => region.getAttribute("aria-label")),
    ).toEqual(["No assignee", "Gabriel", "Lucas"]);
    expect(columnTitles("No assignee")).toEqual(["Contadores", "Teclado"]);
    expect(columnTitles("Gabriel")).toEqual(["Kanban"]);
    expect(columnTitles("Lucas")).toEqual(["Visões"]);

    await keyboardMove("Kanban", ["ArrowRight"]);
    await waitFor(() =>
      expect(columnTitles("Lucas")).toEqual(["Kanban", "Visões"]),
    );
    const patch = api.calls.find((call) => call.method === "PATCH");
    expect(patch?.path).toBe("/api/v1/tasks/1");
    expect(patch?.body).toEqual({ assigneeIds: ["7"] });
  });

  test("a task created in a column lands in it", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    fireEvent.click(
      within(column("Em progresso")).getByRole("button", { name: "New task" }),
    );
    const input = screen.getByRole("textbox", {
      name: "New task in Em progresso",
    });
    fireEvent.change(input, { target: { value: "Criada na coluna" } });
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual([
        "Teclado",
        "Criada na coluna",
      ]),
    );
    const post = api.calls.find(
      (call) => call.method === "POST" && call.path === "/api/v1/tasks",
    );
    expect(post?.body).toEqual({
      projectId: "8",
      statusId: "4",
      title: "Criada na coluna",
    });
    // NOTE: the field stays open for the next one.
    expect(
      screen.getByRole("textbox", { name: "New task in Em progresso" }),
    ).toHaveValue("");
  });

  test("an untyped inline task title warns before a refresh discards it (round 22)", async () => {
    // NOTE: this field lives outside any <Modal>, so `useUnsavedChanges` here only arms the
    // native unload prompt (refresh/tab close/external navigation) -- there is no in-app close
    // path to intercept. Without it, typing a title and refreshing before pressing Enter
    // silently dropped the draft with no warning (round 22 review).
    function beforeUnloadPrevented() {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    expect(beforeUnloadPrevented()).toBe(false);
    fireEvent.click(
      within(column("Em progresso")).getByRole("button", { name: "New task" }),
    );
    const input = screen.getByRole("textbox", {
      name: "New task in Em progresso",
    });
    fireEvent.change(input, { target: { value: "Rascunho" } });
    expect(beforeUnloadPrevented()).toBe(true);
    fireEvent.change(input, { target: { value: "" } });
    expect(beforeUnloadPrevented()).toBe(false);
  });

  test("a change made elsewhere shows up when the live feed says so", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    server = server.map((t) => (t.id === "3" ? inStatus(t, "4") : t));
    await act(async () => {
      await live();
    });
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Visões", "Teclado"]),
    );
    expect(within(column("A fazer")).getByText("2 tasks")).toBeInTheDocument();
  });

  test("saving the current filters as a view posts them and opens the view", async () => {
    renderBoard("/p/8?mine=1");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(3));
    await clickSaveAsView();
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Minhas abertas" },
    });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Save view" }),
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/views/minhas-abertas",
      ),
    );
    const post = api.calls.find(
      (call) => call.path === "/api/v1/saved-views" && call.method === "POST",
    );
    expect(post?.body).toEqual({
      name: "Minhas abertas",
      filter: {
        and: [
          { field: "project", op: "eq", value: "8" },
          { field: "done", op: "eq", value: false },
          {
            or: [
              { field: "assignee", op: "eq", value: "me" },
              {
                and: [
                  { field: "creator", op: "eq", value: "me" },
                  { field: "assignee", op: "empty" },
                ],
              },
            ],
          },
        ],
      },
      groupBy: null,
      layout: "list",
    });
  });

  test("the save-view name field is disabled while the create is in flight, so a later edit is not silently dropped", async () => {
    // NOTE: the name already went into `createSavedView`'s request by the time this await is in
    // flight, so typing while it's pending changes only the input, not what was submitted; a
    // successful save then closes the modal, discarding that edit as if it had been saved (round
    // 10 review, same class as round 9's ProjectSharingModal finding).
    const gate = deferred<void>();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/saved-views": async (call: FakeCall) => {
        await gate.promise;
        return base["POST /api/v1/saved-views"](call);
      },
    });
    renderBoard("/p/8?mine=1");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(3));
    await clickSaveAsView();
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "Minhas abertas" } });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Save view" }),
      );
    });
    await waitFor(() => expect(name).toBeDisabled());
    fireEvent.change(name, { target: { value: "Nunca enviado" } });
    await act(async () => {
      gate.resolve();
    });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/views/minhas-abertas",
      ),
    );
    const post = api.calls.find(
      (call) => call.path === "/api/v1/saved-views" && call.method === "POST",
    );
    expect((post?.body as { name: string } | undefined)?.name).toBe(
      "Minhas abertas",
    );
  });

  test("the save-as-view dialog's Cancel button closes it without throwing", async () => {
    // NOTE: `onClick={requestClose}` (bare) hands the click's SyntheticEvent through as
    // `requestClose`'s `action` argument, which is truthy but not callable — `requestClose`
    // would try to call the event itself and throw. Fixed to `onClick={() => requestClose()}`
    // across all five modals that had it (round 12 review); this pins the one behind
    // `SaveViewModal`'s own Cancel button.
    renderBoard("/p/8?mine=1");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(3));
    await clickSaveAsView();
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Save as view" })).toBeNull(),
    );
  });

  // NOTE: fazer-ai/projects#334. Radix's `hideOthers` leaves alone every element carrying
  // `aria-live`, so the board's total and its drop announcer stayed exposed behind a modal.
  test("the board's live regions are out of the accessibility tree behind a modal, and back after it", async () => {
    renderBoard("/p/8?mine=1");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(3));
    const count = document.querySelector("[data-board-total]") as HTMLElement;
    const announcer = document.querySelector(
      '.sr-only[aria-live="polite"][aria-atomic="true"]',
    ) as HTMLElement;
    const hidden = (element: Element) =>
      element.closest('[aria-hidden="true"]') !== null;
    expect(hidden(count)).toBe(false);
    expect(hidden(announcer)).toBe(false);

    await clickSaveAsView();
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    expect(hidden(count)).toBe(true);
    expect(hidden(announcer)).toBe(true);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Save as view" })).toBeNull(),
    );
    expect(hidden(count)).toBe(false);
    expect(hidden(announcer)).toBe(false);
  });

  test("a saved view still resolves right after creating it, even when the follow-up reload fails", async () => {
    // NOTE: `useResource`'s `reload()` swallows its own error and keeps the PREVIOUS data, so a
    // reload failing right after the create used to navigate straight into a saved-views list
    // that still didn't include the one just made — `SavedViewPage` resolves only against that
    // shared list, so this read as "View not found" with no retry, moments after a save that had
    // just succeeded (round 7 review).
    let reloadShouldFail = false;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/saved-views": () =>
        reloadShouldFail ? reply(500, { error: "boom" }) : { data: [] },
    });
    renderBoard("/p/8?mine=1");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(3));
    reloadShouldFail = true;
    await clickSaveAsView();
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Minhas abertas" },
    });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Save view" }),
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/views/minhas-abertas",
      ),
    );
    expect(screen.getByTestId("view-found")).toHaveTextContent("true");
  });

  test("a move shows at once, ahead of the write, and the board rereads once it lands", async () => {
    // NOTE: round 39, "adapt the board to taskMutations" — a single-task status-column move
    // (nothing swept alongside it, see `planDrop`) is a `patchFields` PATCH, not a `/reorder` call.
    const gate = deferred();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": async (call: FakeCall) => {
        await gate.promise;
        return base["PATCH /api/v1/tasks/:id"](call);
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight"]);
    expect(columnTitles("Em progresso")).toEqual(["Contadores", "Teclado"]);
    expect(
      within(column("Em progresso")).getByText("2 tasks"),
    ).toBeInTheDocument();
    const searches = searchBodies().length;
    await act(async () => gate.resolve());
    await waitFor(() =>
      expect(searchBodies().length).toBeGreaterThan(searches),
    );
    expect(columnTitles("Em progresso")).toEqual(["Contadores", "Teclado"]);
  });

  test("a task completed on the board disables at once, then shows checked and leaves its column once the reread lands", async () => {
    // NOTE: team review after rounds 9-11 replaced the board's own hide-ahead-of-confirmation
    // (`hidden`/`kept`, via `TaskListContext`) with one rule: the shown list is always `board`'s
    // last successful read. The row stays through the write itself — the shared `useTaskBusy`
    // signal (`taskMutations.ts`) is what reads as accepted — and only the reread that follows
    // actually moves it to its new column. Round 39 review, "adapt the board to taskMutations":
    // there is no more optimistic "checked" latch, so the checkbox reads the server's own,
    // still-open state (disabled, unchecked) until that reread lands.
    const gate = deferred();
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks/:id/complete": async () => {
        await gate.promise;
        const done = inStatus(server.find((t) => t.id === "2") as Task, "6");
        server = server.map((t) => (t.id === "2" ? done : t));
        return { task: done, rolled: null };
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const checkbox = screen.getByRole("checkbox", {
      name: "Complete Contadores",
    });
    fireEvent.click(checkbox);
    expect(columnTitles("A fazer")).toEqual(["Kanban", "Contadores", "Visões"]);
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toBeDisabled();
    await act(async () => gate.resolve());
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual(["Kanban", "Visões"]),
    );
    expect(within(column("A fazer")).getByText("2 tasks")).toBeInTheDocument();
  });

  test("a failed reread after completing still shows the row done, from the write's own snapshot", async () => {
    // NOTE: same family as the round 13/14 finding this replaces (a registered refetch that always
    // reported success masked a failed reread and unhid a row over stale, still-open data), now
    // under the new model: there is no more board-level hide/unhide to defeat, and no per-row lock
    // either (round 39 review, "adapt the board to taskMutations": `taskRowLock.ts`'s own
    // `lockedClosed` deleted). What covers this gap now is `taskMutations.ts`'s own shared
    // `taskSnapshots` cache (`useTaskSnapshot`, round 42 review): `completeOccurrence` writes the
    // server's response there before the caller's own `await` resolves, and `TaskRow` reads it
    // merged over the (here, stale) `board.data` task prop whenever it is at least as fresh — the
    // write genuinely succeeded, so the row correctly reads done regardless of whether the reread
    // that would also update `board.data` ever lands. `busy` (`useTaskBusy`) clears the moment the
    // write itself settles, without waiting for that reread (same reasoning as
    // `useTaskActions.complete`'s own fire-and-forget `invalidate()`), so the checkbox is
    // clickable again too — a second click from here is the server's to recognize as a no-op by
    // the recurrence rule's `rollSeq` (docs/recurrence.md, exercised directly in
    // `taskMutations.test.ts`), not this row's job to block.
    let searchShouldFail = false;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks/search": async (call: FakeCall) => {
        if (searchShouldFail) return reply(503, { error: "boom" });
        const body = call.body as { filter?: FilterNode };
        const found = [...server]
          .filter((t) => (body.filter ? matches(t, body.filter) : true))
          .sort((a, b) => a.sortOrder - b.sortOrder);
        return { data: found, total: found.length, limit: 200, offset: 0 };
      },
      "POST /api/v1/tasks/:id/complete": () => {
        searchShouldFail = true;
        const done = inStatus(server.find((t) => t.id === "2") as Task, "6");
        server = server.map((t) => (t.id === "2" ? done : t));
        return { task: done, rolled: null };
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const checkbox = screen.getByRole("checkbox", {
      name: "Complete Contadores",
    });
    await act(async () => {
      fireEvent.click(checkbox);
    });
    expect(checkbox).toBeChecked();
    expect(checkbox).not.toBeDisabled();
  });

  test("a completed task whose reread never lands can be dragged again; a stale drop is the server's to recognize as a no-op", async () => {
    // NOTE: round 39 review, "adapt the board to taskMutations" — `taskRowLock.ts`'s own lock used
    // to keep the drag handle disabled here too, past the point `busy` itself clears, specifically
    // to stop a drop from re-completing whatever the server already rolled the occurrence to (round
    // 17 review). That guard is gone along with the rest of this module's client-side
    // reproduction of server-owned eligibility: the handle re-enables the moment the write itself
    // settles, same as the checkbox in the test just above, and a drop from here sends whatever
    // `planDrop` asks for with the row's own (possibly stale) `occurrence` identity — which the
    // server recognizes as no longer current and answers gracefully instead of rolling twice
    // (docs/recurrence.md, exercised directly in `taskMutations.test.ts`), not this row's job to
    // pre-empt.
    let searchShouldFail = false;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks/search": async (call: FakeCall) => {
        if (searchShouldFail) return reply(503, { error: "boom" });
        const body = call.body as { filter?: FilterNode };
        const found = [...server]
          .filter((t) => (body.filter ? matches(t, body.filter) : true))
          .sort((a, b) => a.sortOrder - b.sortOrder);
        return { data: found, total: found.length, limit: 200, offset: 0 };
      },
      "POST /api/v1/tasks/:id/complete": () => {
        searchShouldFail = true;
        const done = inStatus(server.find((t) => t.id === "2") as Task, "6");
        server = server.map((t) => (t.id === "2" ? done : t));
        return { task: done, rolled: null };
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const checkbox = screen.getByRole("checkbox", {
      name: "Complete Contadores",
    });
    await act(async () => {
      fireEvent.click(checkbox);
    });
    expect(checkbox).toBeChecked();
    expect(checkbox).not.toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Move Contadores" }),
    ).toBeInTheDocument();
    expect(
      api.calls.filter((call) => call.path === "/api/v1/tasks/reorder"),
    ).toHaveLength(0);
  });

  test("a slow reread after reopening leaves the row unchecked, instead of reverting to closed", async () => {
    // NOTE: round 39 review, "adapt the board to taskMutations" — `TaskRow`'s own lock used to
    // cover this gap (achado 1, "server as source of truth" refactor: without it, the row falls
    // back to `!task.isOpen` on the STALE `board.data` the instant the reopen's own write resolves
    // and before its reread lands, flashing back to checked/closed in between). The lock is gone;
    // `useTaskSnapshot` (`taskMutations.ts`, round 42 review) closes the same gap now — every
    // write updates that shared cache with the server's own response before the caller's `await`
    // resolves, and `TaskRow` reads it merged over the (here, stale) `task` prop whenever it is at
    // least as fresh (caught by this round's own mutation battery, not by this test's mere
    // presence — the fake board's list-provider reread is otherwise fast enough that the gap this
    // covers never has room to show without gating the search explicitly). `busy` itself clears the
    // moment the write settles, same as everywhere else in this module (round 35/38 team
    // decision): there is no reason left to keep the checkbox disabled past that point, only to
    // keep it correctly unchecked.
    const gate = deferred();
    let gateSearches = false;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks/search": async (call: FakeCall) => {
        if (gateSearches) await gate.promise;
        const body = call.body as { filter?: FilterNode };
        const found = [...server]
          .filter((t) => (body.filter ? matches(t, body.filter) : true))
          .sort((a, b) => a.sortOrder - b.sortOrder);
        return { data: found, total: found.length, limit: 200, offset: 0 };
      },
      "POST /api/v1/tasks/:id/reopen": (call: FakeCall) => {
        const id = call.path.split("/")[4] as string;
        const reopened = {
          ...inStatus(server.find((t) => t.id === id) as Task, "2"),
          isOpen: true,
          doneAt: null,
        };
        server = server.map((t) => (t.id === id ? reopened : t));
        return reopened;
      },
    });
    renderBoard("/p/8?layout=list&show=all");
    const checkbox = await screen.findByRole("checkbox", {
      name: "Reopen Já feita",
    });
    gateSearches = true;
    await act(async () => {
      fireEvent.click(checkbox);
    });
    // The write itself has resolved (the task really is reopened), but the search that would
    // confirm it on `board.data` is still gated: the row must stay exactly as the write's own
    // answer left it, not revert to closed over the stale board data in between.
    expect(checkbox).not.toBeChecked();
    await act(async () => {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  test("a failed statuses reload does not block completing on an ungrouped list", async () => {
    // NOTE: `statuses.reload()` used to join the invalidate() aggregate unconditionally, even on a
    // board that never groups by status and never reads it. An unrelated statuses-directory
    // hiccup then failed the aggregate and left the completed task stuck hidden, even though the
    // task search itself came back fine (round 14 review — the fix that made round 13's aggregate
    // meaningful also had to gate it the same way `needsLabels`/`needsPeople` already are).
    let statusesShouldFail = false;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/statuses": () =>
        statusesShouldFail ? reply(503, { error: "boom" }) : { data: STATUSES },
      "POST /api/v1/tasks/:id/complete": () => {
        statusesShouldFail = true;
        const done = inStatus(server.find((t) => t.id === "2") as Task, "6");
        server = server.map((t) => (t.id === "2" ? done : t));
        return { task: done, rolled: null };
      },
    });
    renderBoard("/p/8?layout=list&show=all");
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", { name: "Complete Contadores" }),
      ).toBeInTheDocument(),
    );
    await act(async () => {
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Complete Contadores" }),
      );
    });
    expect(
      screen.getByRole("checkbox", { name: "Reopen Contadores" }),
    ).toBeInTheDocument();
  });

  // NOTE: `useTaskActions` outside any `<TaskListProvider>` (the task panel, in the real app) falls
  // back to the DETACHED list state (only `openMove` is a no-op there; `complete` never touched a
  // list's own state to begin with), matching TaskRow.test.tsx's `<DetachedComplete>` reproduction
  // of the same class.
  function DetachedComplete({ task }: { task: Task }) {
    const actions = useTaskActions();
    return (
      <button type="button" onClick={() => void actions.complete(task)}>
        Complete elsewhere
      </button>
    );
  }

  test("completing from outside the board's own provider works the same as completing from within it", async () => {
    // NOTE: since neither `complete()` nor the board itself keeps any state of its own anymore
    // (team review dropped `hidden`/`kept`, see `TaskListContext.tsx`), a completion from outside
    // the board's own provider (the task panel, in the real app) reaches the board exactly the same
    // way one from inside it would: through the shared `invalidate()` registry, once the reread it
    // triggers lands.
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks/:id/complete": () => {
        const done = inStatus(server.find((t) => t.id === "2") as Task, "6");
        server = server.map((t) => (t.id === "2" ? done : t));
        return { task: done, rolled: null };
      },
    });
    const task2 = task("2", "Contadores");
    renderBoard("/p/8", <DetachedComplete task={task2} />);
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));

    await act(async () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Complete elsewhere" }),
      ),
    );
    await waitFor(() =>
      expect(columnTitles("Tasks")).not.toContain("Contadores"),
    );
  });

  test("completing a recurring task on the board leaves the pre-roll row through the write, and lets the reread's own empty answer show", async () => {
    // NOTE: a date-filtered saved view is exactly this shape in production: the roll takes the
    // occurrence outside the filter, so the server's own next answer for it is genuinely empty.
    // The `kept` overlay this used to require (round 6 review) is gone: team review after rounds
    // 9-11 accepted losing the "shows the rolled row until its own reread lands" polish (see
    // `TaskListContext.tsx`) in exchange for dropping the state machine that kept finding new
    // gaps. The row now simply stays exactly as the last successful read showed it — checked and
    // disabled, via `TaskRow`'s own `completing`/`locked` state — until the reread confirms
    // whatever the server actually has, empty answer included.
    server = [task("2", "Contadores")];
    let rolled = false;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks/:id/complete": () => {
        rolled = true;
        return {
          task: {
            ...(server.find((t) => t.id === "2") as Task),
            title: "Contadores (mês seguinte)",
            updatedAt: "2026-09-23T12:00:00.000Z",
          },
          rolled: {
            previousDueAt: "2026-09-01T12:00:00.000Z",
            nextDueAt: "2026-10-01T12:00:00.000Z",
          },
        };
      },
      "POST /api/v1/tasks/search": async () =>
        rolled
          ? { data: [], total: 0, limit: 200, offset: 0 }
          : { data: server, total: server.length, limit: 200, offset: 0 },
    });
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toEqual(["Contadores"]));

    const checkbox = screen.getByRole("checkbox", {
      name: "Complete Contadores",
    });
    await act(async () => {
      fireEvent.click(checkbox);
    });
    // The reread's own answer is genuinely empty (the roll takes the occurrence outside this
    // filtered view): the board shows exactly that, its own empty state included, rather than
    // guessing at a row the server no longer lists.
    // NOTE: the board's default query is `show: "open"` (PROJECT_BOARD_DEFAULTS), whose empty
    // title is "No open tasks", not the unfiltered "No tasks yet".
    expectEmptyState(await screen.findByText("No open tasks"));
  });

  test("the list offers a drag handle under the manual order only", async () => {
    renderBoard("/p/8?sort=due");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    expect(screen.queryAllByRole("button", { name: /^Move / })).toEqual([]);
    const panel = await openDisplay();
    fireEvent.click(
      within(within(panel).getByRole("radiogroup", { name: "Sort" })).getByRole(
        "radio",
        { name: "Manual" },
      ),
    );
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^Move / })).toHaveLength(4),
    );
  });

  test("in a grouped list a task moves within its own group, never into the next", async () => {
    renderBoard("/p/8?group=status");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Visões", ["ArrowDown"]);
    expect(columnTitles("A fazer")).toEqual(["Kanban", "Contadores", "Visões"]);
    expect(columnTitles("Em progresso")).toEqual(["Teclado"]);
    expect(writes()).toEqual([]);
  });

  test("a completed task dragged into an open status column reads as open at once, even while the reload after it is still blocked", async () => {
    // NOTE: `applyDropToTask`'s optimistic guess only sets `statusId`/`status` on a status-column
    // drop, never `isOpen`, so "Já feita" kept rendering checked and struck through (and its
    // checkbox would reopen it, not complete it) until the reload landed. `plan.reorder`'s own
    // response already carries the authoritative `isOpen` (reorder with a `statusId` completes or
    // reopens a task exactly like PATCH would); gating the search that `invalidate()` triggers
    // proves the fix reconciles from THAT response, not from the reload (round 11 review).
    renderBoard("/p/8?layout=kanban&group=status&show=all");
    await waitFor(() =>
      expect(columnTitles("Concluído")).toContain("Já feita"),
    );
    expect(
      screen.getByRole("checkbox", { name: "Reopen Já feita" }),
    ).toBeInTheDocument();
    searchGate = new Promise(() => {});
    await keyboardMove("Já feita", ["ArrowLeft", "ArrowLeft"], "Concluído");
    await waitFor(() => expect(columnTitles("A fazer")).toContain("Já feita"));
    expect(
      screen.getByRole("checkbox", { name: "Complete Já feita" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: "Reopen Já feita" }),
    ).toBeNull();
  });

  test("a status-column drop disables the checkbox until the patch settles, and a click meanwhile does not go through", async () => {
    // NOTE: the optimistic guess `onDrop` applies ahead of the answer sets `statusId`/`status` but
    // never `isOpen`/`doneAt` (see the round 11 note above), so the checkbox kept reading the
    // STALE, pre-drop open/closed state and stayed fully clickable through the whole write — a
    // click there while a drop into (or out of) a DONE column was still in flight sent a genuine
    // second completion/reopen for whatever the drop was also about to do (round 16 review). Round
    // 39, "adapt the board to taskMutations": a status-column drop of a single task (nothing swept
    // alongside it) is now a `patchFields` PATCH, not a `/reorder` call (see `planDrop`), and the
    // row reads the SAME shared `useTaskBusy` signal every other write in the app sets — clicking
    // it while that PATCH is in flight must not go through at all.
    const gate = deferred();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": async (call: FakeCall) => {
        await gate.promise;
        return base["PATCH /api/v1/tasks/:id"](call);
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight", "ArrowRight"]);
    const checkbox = screen.getByRole("checkbox", {
      name: "Complete Contadores",
    });
    expect(checkbox).toBeDisabled();
    fireEvent.click(checkbox);
    await act(async () => gate.resolve());
    expect(
      api.calls.filter((call) => call.path === "/api/v1/tasks/2/complete"),
    ).toHaveLength(0);
  });

  test("a task only swept into a status-changing drop keeps its own status and stays freely clickable (round 20, round 39)", async () => {
    // NOTE: round 20 review found that the OLD `/reorder` call, which carried `statusId` and moved
    // EVERY listed id to it (completing or reopening each one exactly like a PATCH would), could
    // undo a real, concurrent completion of a merely-SWEPT task (dragging Contadores past Teclado's
    // bottom sweeps Teclado into the same reorder block) the moment its own answer arrived and
    // reopened it back. The fix at the time was a lock held over every swept id for the write's
    // duration. Round 39, "adapt the board to taskMutations", removes the bug class itself instead:
    // a status change is now always a single-task `patchFields` PATCH (see `planDrop`), and
    // `reorderTasks` here never carries a `statusId` on any branch, so a swept id like Teclado can
    // only be repositioned by this drop, never re-statused — there is nothing left for a lock to
    // guard against, and Teclado's own checkbox is free to complete normally, concurrently, with no
    // risk of the drop's own response undoing it.
    const gate = deferred();
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "POST /api/v1/tasks/reorder": async (call: FakeCall) => {
        await gate.promise;
        return base["POST /api/v1/tasks/reorder"](call);
      },
      "POST /api/v1/tasks/:id/complete": (call: FakeCall) => {
        const id = call.path.split("/")[4] as string;
        const done = inStatus(server.find((t) => t.id === id) as Task, "6");
        server = server.map((t) => (t.id === id ? done : t));
        return { task: done, rolled: null };
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const handle = within(column("A fazer")).getByRole("button", {
      name: "Move Contadores",
    });
    const at = (clientX: number, clientY: number) => ({
      clientX,
      clientY,
      isPrimary: true,
      button: 0,
    });
    fireEvent.pointerDown(handle, at(10, 170));
    fireEvent.pointerMove(document, at(20, 175));
    await tick();
    fireEvent.pointerMove(document, at(310, 230));
    await tick();
    fireEvent.pointerMove(document, at(312, 232));
    await tick();
    fireEvent.pointerUp(document, at(312, 232));
    await tick(50);
    const tecladoCheckbox = await screen.findByRole("checkbox", {
      name: "Complete Teclado",
    });
    expect(tecladoCheckbox).not.toBeDisabled();
    await act(async () => {
      fireEvent.click(tecladoCheckbox);
    });
    expect(
      api.calls.filter((call) => call.path === "/api/v1/tasks/4/complete"),
    ).toHaveLength(1);
    expect(tecladoCheckbox).toBeChecked();
    await act(async () => gate.resolve());
    // NOTE: the reorder's own response is position-only and never merged into `board.data` as a
    // full task object anymore (round 39) — only the ordinary reread `invalidate()` triggers can
    // update it, so Teclado's just-completed state cannot be stomped by this response no matter
    // when it lands.
    expect(tecladoCheckbox).toBeChecked();
  });

  test("the filters replace the entry and keep the state the task panel rides on", async () => {
    const router = renderBoard({
      pathname: "/p/8",
      state: { background: "kept" },
    });
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    await toggleShowCompleted();
    await waitFor(() =>
      expect(router.state.location.search).toBe("?layout=list&show=all"),
    );
    expect(router.state.historyAction).toBe(NavigationType.Replace);
    expect(router.state.location.state).toEqual({ background: "kept" });
  });

  const sections = () =>
    screen
      .getAllByRole("region")
      .filter((region) => region.tagName === "SECTION")
      .map((region) => region.getAttribute("aria-label"));

  // NOTE: #57. A label or assignee column used to be made for every label or person in the
  // workspace's directory, so a project using one label of many showed a wall of empty columns.
  test("grouped by label: no label first, then only the labels this board's tasks carry", async () => {
    const ux = { id: "31", title: "ux", color: null };
    server = server.map((t) => (t.id === "2" ? { ...t, labels: [ux] } : t));
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/labels": () => ({
        data: [{ id: "30", title: "bug", color: "#ef4444" }, ux],
      }),
    });
    renderBoard("/p/8?layout=kanban&group=label");
    await waitFor(() => expect(column("ux")).toBeInTheDocument());
    expect(sections()).toEqual(["No label", "ux"]);
    expect(columnTitles("ux")).toEqual(["Contadores"]);
    expect(columnTitles("No label")).toHaveLength(3);
    expect(
      api.calls.filter((call) => call.path === "/api/v1/labels"),
    ).toHaveLength(0);
  });

  test("grouped by assignee: nobody first, then only the people this board's tasks name", async () => {
    renderBoard("/p/8?layout=kanban&group=assignee");
    await waitFor(() => expect(column("Gabriel")).toBeInTheDocument());
    expect(sections()).toEqual(["No assignee", "Gabriel"]);
    expect(columnTitles("Gabriel")).toEqual(["Kanban"]);
    expect(
      api.calls.filter((call) => call.path === "/api/v1/people"),
    ).toHaveLength(0);
  });

  test("grouped by label, the list and the Kanban show the same groups with the same counts", async () => {
    const ux = { id: "31", title: "ux", color: null };
    server = server.map((t) =>
      t.id === "2" || t.id === "3" ? { ...t, labels: [ux] } : t,
    );
    const router = renderBoard("/p/8?layout=kanban&group=label");
    await waitFor(() => expect(columnTitles("ux")).toHaveLength(2));
    const kanban = sections().map((name) => [
      name,
      columnTitles(name as string).length,
    ]);
    await act(async () => {
      await router.navigate("/p/8?layout=list&group=label");
    });
    await waitFor(() =>
      expect(document.querySelector("[data-column-index]")).toBeNull(),
    );
    const list = screen
      .getAllByRole("list")
      .filter((list) => list.hasAttribute("data-group"))
      .map((list) => [
        list.getAttribute("aria-label"),
        within(list).queryAllByRole("link").length,
      ]);
    expect(list).toEqual(kanban);
    expect(kanban).toEqual([
      ["No label", 2],
      ["ux", 2],
    ]);
  });

  test("a task with two people gets no second copy in a column it is already in", async () => {
    server = server.map((t) =>
      t.id === "1"
        ? {
            ...t,
            assignees: [
              {
                id: ME,
                handle: "gabriel",
                name: "Gabriel",
                kind: "HUMAN",
                avatarUrl: null,
              },
              {
                id: "7",
                handle: "lucas",
                name: "Lucas",
                kind: "HUMAN",
                avatarUrl: null,
              },
            ],
          }
        : t,
    );
    renderBoard("/p/8?layout=kanban&group=assignee");
    await waitFor(() => expect(columnTitles("Lucas")).toEqual(["Kanban"]));
    expect(columnTitles("Gabriel")).toEqual(["Kanban"]);
    await keyboardMove("Kanban", ["ArrowRight"], "Gabriel");
    expect(columnTitles("Gabriel")).toEqual(["Kanban"]);
    expect(columnTitles("Lucas")).toEqual(["Kanban"]);
    expect(writes()).toEqual([]);
  });

  test("reordering within the same assignee column keeps a task's other assignees", async () => {
    // NOTE: `planDrop` returns only `{ reorder }` (no `patch`) for a same-group move, but
    // `onDrop` used to call `applyDropToTask` unconditionally, which for an assignee-grouped
    // board always sets the DESTINATION column's person as the task's ONLY assignee — wiping
    // "Kanban"'s other assignee (Gabriel) from a reorder that never touched assignment at all
    // (round 7 review).
    server = server.map((t) =>
      t.id === "1"
        ? {
            ...t,
            assignees: [
              {
                id: ME,
                handle: "gabriel",
                name: "Gabriel",
                kind: "HUMAN",
                avatarUrl: null,
              },
              {
                id: "7",
                handle: "lucas",
                name: "Lucas",
                kind: "HUMAN",
                avatarUrl: null,
              },
            ],
          }
        : t.id === "3"
          ? {
              ...t,
              assignees: [
                {
                  id: "7",
                  handle: "lucas",
                  name: "Lucas",
                  kind: "HUMAN",
                  avatarUrl: null,
                },
              ],
            }
          : t,
    );
    renderBoard("/p/8?layout=kanban&group=assignee");
    await waitFor(() =>
      expect(columnTitles("Lucas")).toEqual(["Kanban", "Visões"]),
    );
    expect(columnTitles("Gabriel")).toEqual(["Kanban"]);

    // NOTE: the reload after the reorder answers with the server's own, untouched assignees, which
    // would paper over the optimistic bug before this assertion ever saw it — block it so what
    // renders here is only the client's own optimistic guess.
    searchGate = new Promise(() => {});
    await keyboardMove("Kanban", ["ArrowDown"], "Lucas");
    await waitFor(() =>
      expect(columnTitles("Lucas")).toEqual(["Visões", "Kanban"]),
    );
    // The reorder within Lucas's own column must not touch "Kanban"'s assignment: it still
    // belongs in Gabriel's column too, and the write is a plain reorder, not a patch.
    expect(columnTitles("Gabriel")).toEqual(["Kanban"]);
    expect(api.calls.find((call) => call.method === "PATCH")).toBeUndefined();
  });

  // NOTE: fazer-ai/projects#29, Codex r1 on #162: the ghost row keeps the native prompt only. Its
  // page guard's Back trap sat under the task panel a row opens, and Back then left the panel
  // without the panel's own confirmation.
  test("a typed ghost row draft does not hold the reader on the page: a link goes at once", async () => {
    // NOTE: the page's address, as a BrowserRouter keeps it: the guard reads it from `location`.
    const happyDom = (
      window as unknown as { happyDOM: { setURL(url: string): void } }
    ).happyDOM;
    happyDom.setURL("http://localhost:3000/p/8");
    try {
      renderBoard("/p/8", <Link to="/minhas">My tasks</Link>);
      await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
      fireEvent.click(screen.getByRole("button", { name: "New task" }));
      fireEvent.change(screen.getByRole("textbox", { name: "New task" }), {
        target: { value: "Comprar café" },
      });
      fireEvent.click(screen.getByRole("link", { name: "My tasks" }));
      expect(
        screen.queryByRole("dialog", { name: "Discard changes?" }),
      ).toBeNull();
      await waitFor(() =>
        expect(screen.getByTestId("location")).toHaveTextContent("/minhas"),
      );
    } finally {
      happyDom.setURL("about:blank");
    }
  });

  test("a blank title creates nothing", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    fireEvent.click(screen.getByRole("button", { name: "New task" }));
    const input = screen.getByRole("textbox", { name: "New task" });
    fireEvent.change(input, { target: { value: "   " } });
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    expect(writes()).toEqual([]);
  });

  test("a view saved from the board keeps its layout and grouping, and the sidebar list rereads", async () => {
    renderBoard("/p/8?layout=kanban&group=priority");
    await waitFor(() =>
      expect(screen.getAllByRole("region").length).toBeGreaterThan(3),
    );
    await clickSaveAsView();
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Por prioridade" },
    });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Save view" }),
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent("/views/"),
    );
    const post = api.calls.find(
      (call) => call.path === "/api/v1/saved-views" && call.method === "POST",
    );
    expect(post?.body).toMatchObject({
      name: "Por prioridade",
      groupBy: "priority",
      layout: "kanban",
    });
    expect(
      api.calls.filter(
        (call) => call.path === "/api/v1/saved-views" && call.method === "GET",
      ),
    ).toHaveLength(2);
  });

  test("a name already taken says so and keeps the dialog open", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/saved-views": () => reply(409, { error: "Conflict" }),
    });
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    await clickSaveAsView();
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Minhas abertas" },
    });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Save view" }),
      );
    });
    expect(
      await within(dialog).findByText(
        "You already have a view at this address. Pick another name.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("/p/8");
  });

  test("a failed statuses load reports as an error on a status-grouped Kanban, and retry reloads only what failed", async () => {
    let failStatuses = true;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/statuses": () =>
        failStatuses ? reply(500, { error: "boom" }) : { data: STATUSES },
    });
    renderBoard("/p/8?layout=kanban");
    expect(
      await screen.findByText("Could not load the tasks."),
    ).toBeInTheDocument();
    // NOTE: the board's own search succeeded; only statuses failed, so the retry must not be a
    // silent, columnless board — it has to surface the failure and offer a way out. Columns carry
    // `data-column-index`; `role="region"` alone would also match the toast viewport.
    expect(document.querySelector("[data-column-index]")).toBeNull();

    failStatuses = false;
    const statusesBefore = api.calls.filter(
      (call) => call.path === "/api/v1/statuses",
    ).length;
    const searchesBefore = api.calls.filter(
      (call) => call.path === "/api/v1/tasks/search",
    ).length;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(document.querySelector("[data-column-index]")).not.toBeNull(),
    );
    // NOTE: the board's own data already loaded; retry reloads the piece that failed, not
    // everything indiscriminately.
    expect(
      api.calls.filter((call) => call.path === "/api/v1/statuses").length,
    ).toBeGreaterThan(statusesBefore);
    expect(
      api.calls.filter((call) => call.path === "/api/v1/tasks/search").length,
    ).toBe(searchesBefore);
  });

  test("a failed statuses load does not block a plain list, which never groups by status", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/statuses": () => reply(500, { error: "boom" }),
    });
    renderBoard("/p/8?layout=list");
    await waitFor(() =>
      expect(screen.getByRole("list", { name: "Tasks" })).toBeInTheDocument(),
    );
    expect(screen.queryByText("Could not load the tasks.")).toBeNull();
  });

  for (const [group, directory] of [
    ["label", "/api/v1/labels"],
    ["assignee", "/api/v1/people"],
  ] as const) {
    test(`a ${group}-grouped Kanban does not depend on ${directory}: a failing directory never blocks it`, async () => {
      api.restore();
      api = installFakeApi({
        ...routes(),
        [`GET ${directory}`]: () => reply(500, { error: "boom" }),
      });
      renderBoard(`/p/8?layout=kanban&group=${group}`);
      await waitFor(() =>
        expect(document.querySelector("[data-column-index]")).not.toBeNull(),
      );
      expect(screen.queryByText("Could not load the tasks.")).toBeNull();
      expect(api.calls.filter((call) => call.path === directory)).toHaveLength(
        0,
      );
    });
  }

  test("a failed labels load does not block a board grouped by something else", async () => {
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/labels": () => reply(500, { error: "boom" }),
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() =>
      expect(document.querySelector("[data-column-index]")).not.toBeNull(),
    );
    expect(screen.queryByText("Could not load the tasks.")).toBeNull();
  });

  test("a live reread that gives a task a label it did not have opens that label's column", async () => {
    renderBoard("/p/8?layout=kanban&group=label");
    await waitFor(() => expect(column("No label")).toBeInTheDocument());
    expect(screen.queryByRole("region", { name: "bug" })).toBeNull();
    server = server.map((t) =>
      t.id === "3"
        ? { ...t, labels: [{ id: "30", title: "bug", color: "#ef4444" }] }
        : t,
    );
    await act(async () => {
      await live();
    });
    await waitFor(() => expect(columnTitles("bug")).toEqual(["Visões"]));
  });

  test("a live reread that assigns someone new opens that person's column", async () => {
    renderBoard("/p/8?layout=kanban&group=assignee");
    await waitFor(() => expect(column("Gabriel")).toBeInTheDocument());
    expect(screen.queryByRole("region", { name: "Lucas" })).toBeNull();
    server = server.map((t) =>
      t.id === "2"
        ? {
            ...t,
            assignees: [
              {
                id: "7",
                handle: "lucas",
                name: "Lucas",
                kind: "HUMAN",
                avatarUrl: null,
              },
            ],
          }
        : t,
    );
    await act(async () => {
      await live();
    });
    await waitFor(() => expect(columnTitles("Lucas")).toEqual(["Contadores"]));
  });
});

describe("the compact board (#81)", () => {
  async function createIn(group: string, title: string) {
    fireEvent.click(
      within(column(group)).getByRole("button", { name: "New task" }),
    );
    const input = screen.getByRole("textbox", {
      name: `New task in ${group}`,
    });
    fireEvent.change(input, { target: { value: title } });
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    return api.calls.filter(
      (call) => call.method === "POST" && call.path === "/api/v1/tasks",
    );
  }

  test("a ghost row at the end of each list group creates the task in that group, and nobody's group sets nobody", async () => {
    renderBoard("/p/8?group=assignee");
    await waitFor(() => expect(columnTitles("Gabriel")).toEqual(["Kanban"]));
    const [first] = await createIn("Gabriel", "Para o Gabriel");
    expect(first?.body).toEqual({
      projectId: "8",
      assigneeIds: [ME],
      title: "Para o Gabriel",
    });
    const posts = await createIn("No assignee", "Sem dono");
    expect(posts[1]?.body).toEqual({ projectId: "8", title: "Sem dono" });
  });

  test("grouped by status, the list's ghost row sets that status", async () => {
    renderBoard("/p/8?group=status");
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Teclado"]),
    );
    const [post] = await createIn("Em progresso", "Já começada");
    expect(post?.body).toEqual({
      projectId: "8",
      statusId: "4",
      title: "Já começada",
    });
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Teclado", "Já começada"]),
    );
  });

  test("a group that loses its last task while a title is typed in its ghost row stays, draft and all", async () => {
    renderBoard("/p/8?group=status");
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Teclado"]),
    );
    fireEvent.click(
      within(column("Em progresso")).getByRole("button", { name: "New task" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "New task in Em progresso" }),
      { target: { value: "Rascunho" } },
    );
    server = server.map((item) =>
      item.title === "Teclado" ? inStatus(item, "2") : item,
    );
    await act(async () => {
      await live();
    });
    await waitFor(() => expect(columnTitles("A fazer")).toContain("Teclado"));
    const input = screen.getByRole("textbox", {
      name: "New task in Em progresso",
    });
    expect(input).toHaveValue("Rascunho");
    expect(columnTitles("Em progresso")).toEqual([]);
    // NOTE: once the field closes, the empty group goes back to hidden.
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Em progresso" }),
      ).not.toBeInTheDocument(),
    );
  });

  describe("the ghost row draft survives every remount of its group", () => {
    async function draftInProgress(url = "/p/8?group=status") {
      const router = renderBoard(url);
      await waitFor(() =>
        expect(columnTitles("Em progresso")).toEqual(["Teclado"]),
      );
      fireEvent.click(
        within(column("Em progresso")).getByRole("button", {
          name: "New task",
        }),
      );
      fireEvent.change(
        screen.getByRole("textbox", { name: "New task in Em progresso" }),
        { target: { value: "Rascunho" } },
      );
      return router;
    }
    const field = (group: string) =>
      screen.getByRole("textbox", { name: `New task in ${group}` });

    test("regrouping in Display moves it to the first group with tasks, without the old group's fields", async () => {
      await draftInProgress();
      const panel = await openDisplay();
      fireEvent.click(
        within(
          within(panel).getByRole("radiogroup", { name: "Group by" }),
        ).getByRole("radio", { name: "Assignee" }),
      );
      await closeDisplay();
      await waitFor(() => expect(field("No assignee")).toHaveValue("Rascunho"));
      // NOTE: the reader was in the popover: the moved field does not take the focus back.
      expect(document.activeElement).not.toBe(field("No assignee"));
      await act(async () => {
        fireEvent.submit(
          field("No assignee").closest("form") as HTMLFormElement,
        );
      });
      const post = api.calls.find(
        (call) => call.method === "POST" && call.path === "/api/v1/tasks",
      );
      // NOTE: no `statusId: "4"` from the group it was typed in.
      expect(post?.body).toEqual({ projectId: "8", title: "Rascunho" });
    });

    test("sorting keeps it in its group", async () => {
      await draftInProgress();
      const panel = await openDisplay();
      fireEvent.click(
        within(
          within(panel).getByRole("radiogroup", { name: "Sort" }),
        ).getByRole("radio", { name: "Title" }),
      );
      await closeDisplay();
      await waitFor(() =>
        expect(screen.getByTestId("location")).toHaveTextContent("sort=title"),
      );
      expect(field("Em progresso")).toHaveValue("Rascunho");
    });

    test("showing completed tasks keeps it", async () => {
      await draftInProgress();
      await toggleShowCompleted();
      await waitFor(() =>
        expect(columnTitles("Concluído")).toEqual(["Já feita"]),
      );
      expect(field("Em progresso")).toHaveValue("Rascunho");
    });

    test("a search that empties its group keeps the group on screen for it", async () => {
      await draftInProgress();
      fireEvent.change(searchBox(), { target: { value: "Kanban" } });
      await waitFor(() => expect(columnTitles("A fazer")).toEqual(["Kanban"]));
      expect(columnTitles("Em progresso")).toEqual([]);
      expect(field("Em progresso")).toHaveValue("Rascunho");
    });

    test("only mine keeps it, with its group emptied", async () => {
      server = server.map((item) =>
        item.title === "Teclado" ? { ...item, createdById: "7" } : item,
      );
      await draftInProgress();
      fireEvent.click(
        screen.getByRole("button", {
          name: "Mine and unassigned ones I created",
        }),
      );
      await waitFor(() =>
        expect(screen.getByTestId("location")).toHaveTextContent("mine=1"),
      );
      await waitFor(() => expect(columnTitles("Em progresso")).toEqual([]));
      expect(field("Em progresso")).toHaveValue("Rascunho");
    });

    test("switching to Kanban and back keeps it in the same column", async () => {
      await draftInProgress();
      fireEvent.click(screen.getByRole("radio", { name: "Kanban" }));
      await waitFor(() =>
        expect(screen.getByTestId("location")).toHaveTextContent(
          "layout=kanban",
        ),
      );
      await waitFor(() =>
        expect(field("Em progresso")).toHaveValue("Rascunho"),
      );
      fireEvent.click(screen.getByRole("radio", { name: "List" }));
      await waitFor(() =>
        expect(field("Em progresso")).toHaveValue("Rascunho"),
      );
    });

    test("while a create is on its way no other ghost row opens, and the draft cannot be closed", async () => {
      const gate = deferred();
      createGate = gate.promise;
      await draftInProgress();
      await act(async () => {
        fireEvent.submit(
          field("Em progresso").closest("form") as HTMLFormElement,
        );
      });
      expect(field("Em progresso")).toHaveAttribute("readonly");
      const other = within(column("A fazer")).getByRole("button", {
        name: "New task",
      });
      expect(other).toHaveAttribute("aria-disabled", "true");
      expect(other).toHaveAccessibleDescription("Creating task…");
      fireEvent.click(other);
      expect(
        screen.queryByRole("textbox", { name: "New task in A fazer" }),
      ).toBeNull();
      fireEvent.keyDown(field("Em progresso"), { key: "Escape" });
      expect(field("Em progresso")).toHaveValue("Rascunho");
      await act(async () => {
        gate.resolve();
        await gate.promise;
      });
      await waitFor(() => expect(field("Em progresso")).toHaveValue(""));
      const reopened = within(column("A fazer")).getByRole("button", {
        name: "New task",
      });
      expect(reopened).not.toHaveAttribute("aria-disabled");
      expect(
        api.calls.filter(
          (call) => call.method === "POST" && call.path === "/api/v1/tasks",
        ),
      ).toHaveLength(1);
    });

    test("a late failure gives the text back to its draft, editable", async () => {
      const gate = deferred();
      createGate = gate.promise;
      failCreate = true;
      await draftInProgress();
      await act(async () => {
        fireEvent.submit(
          field("Em progresso").closest("form") as HTMLFormElement,
        );
      });
      fireEvent.click(
        within(column("A fazer")).getByRole("button", { name: "New task" }),
      );
      await act(async () => {
        gate.resolve();
        await gate.promise;
      });
      await waitFor(() => expect(toastTexts()).toContain(SERVER_ERROR));
      expect(field("Em progresso")).toHaveValue("Rascunho");
      expect(field("Em progresso")).not.toHaveAttribute("readonly");
    });

    test("a create that fails with its draft still there keeps the text and makes it editable again", async () => {
      failCreate = true;
      await draftInProgress();
      await act(async () => {
        fireEvent.submit(
          field("Em progresso").closest("form") as HTMLFormElement,
        );
      });
      await waitFor(() => expect(toastTexts()).toContain(SERVER_ERROR));
      expect(field("Em progresso")).toHaveValue("Rascunho");
      expect(field("Em progresso")).not.toHaveAttribute("readonly");
    });

    test("a create that fails rereads the board, since it may have committed with its answer lost", async () => {
      // NOTE: #103 r3. Its echo is no longer dropped for a reread that merely came near it, so the
      // create's own failure path has to reread, or a task that did land waits for another trigger.
      failCreate = true;
      await draftInProgress();
      const before = searchBodies().length;
      await act(async () => {
        fireEvent.submit(
          field("Em progresso").closest("form") as HTMLFormElement,
        );
      });
      await waitFor(() => expect(toastTexts()).toContain(SERVER_ERROR));
      await waitFor(() => expect(searchBodies()).toHaveLength(before + 1));
    });

    test("a create answered while its draft is still there clears it and keeps the field open", async () => {
      const gate = deferred();
      createGate = gate.promise;
      await draftInProgress();
      await act(async () => {
        fireEvent.submit(
          field("Em progresso").closest("form") as HTMLFormElement,
        );
      });
      await act(async () => {
        gate.resolve();
        await gate.promise;
      });
      await waitFor(() => expect(field("Em progresso")).toHaveValue(""));
      expect(field("Em progresso")).not.toHaveAttribute("readonly");
    });

    test("opening another ghost row takes the draft there instead of dropping it", async () => {
      await draftInProgress();
      fireEvent.click(
        within(column("A fazer")).getByRole("button", { name: "New task" }),
      );
      expect(field("A fazer")).toHaveValue("Rascunho");
      expect(
        screen.queryByRole("textbox", { name: "New task in Em progresso" }),
      ).toBeNull();
    });
  });

  test("the ungrouped list ends in a ghost row too", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const list = screen.getByRole("list", { name: "Tasks" });
    fireEvent.click(within(list).getByRole("button", { name: "New task" }));
    const input = within(list).getByRole("textbox", { name: "New task" });
    fireEvent.change(input, { target: { value: "No fim" } });
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    const post = api.calls.find(
      (call) => call.method === "POST" && call.path === "/api/v1/tasks",
    );
    expect(post?.body).toEqual({ projectId: "8", title: "No fim" });
  });

  test("one labelled toolbar with no select; Display holds group, sort, show completed and save as view", async () => {
    const router = renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const toolbar = screen.getByRole("toolbar", { name: "Board controls" });
    expect(within(toolbar).queryAllByRole("combobox")).toEqual([]);
    const trigger = within(toolbar).getByRole("button", { name: "Display" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).not.toHaveAttribute("data-modified");

    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog", { name: "Display" });
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const group = within(panel).getByRole("radiogroup", { name: "Group by" });
    // NOTE: focus lands on the chosen grouping, not on the first segment, which Space would pick.
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(group).getByRole("radio", { name: "None" }),
      ),
    );
    expect(
      within(group)
        .getAllByRole("radio")
        .map((radio) => radio.closest("label")?.textContent),
    ).toEqual(["Status", "Assignee", "Priority", "Label", "None"]);
    const sort = within(panel).getByRole("radiogroup", { name: "Sort" });
    expect(
      within(sort)
        .getAllByRole("radio")
        .map((radio) => radio.closest("label")?.textContent),
    ).toEqual(["Manual", "Due", "Priority", "Recent", "Title"]);
    expect(
      within(panel).getByRole("switch", { name: "Show completed" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(
      within(panel).getByRole("button", { name: "Save as view" }),
    ).toBeInTheDocument();

    fireEvent.click(within(group).getByRole("radio", { name: "Priority" }));
    await waitFor(() =>
      expect(router.state.location.search).toContain("group=priority"),
    );
    expect(
      screen.getByRole("button", { name: "Display, changed from default" }),
    ).toHaveAttribute("data-modified", "true");

    fireEvent.click(
      within(panel).getByRole("switch", { name: "Show completed" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toContain("show=all"),
    );
  });

  test("the sort direction flips and is written to the URL; manual has none", async () => {
    const router = renderBoard("/p/8?sort=due");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    fireEvent.click(screen.getByRole("button", { name: /^Display/ }));
    const panel = await screen.findByRole("dialog", { name: "Display" });
    const direction = within(panel).getByRole("radiogroup", {
      name: "Direction",
    });
    fireEvent.click(
      within(direction).getByRole("radio", { name: "Descending" }),
    );
    await waitFor(() =>
      expect(router.state.location.search).toContain("dir=desc"),
    );
    await waitFor(() =>
      expect(searchBodies().at(-1)).toMatchObject({
        sort: [{ field: "dueAt", dir: "desc" }],
      }),
    );
    fireEvent.click(
      within(within(panel).getByRole("radiogroup", { name: "Sort" })).getByRole(
        "radio",
        { name: "Manual" },
      ),
    );
    await waitFor(() =>
      expect(
        within(panel).queryByRole("radiogroup", { name: "Direction" }),
      ).toBeNull(),
    );
  });

  test("Recent is newest first, and its Changed choice sorts by the last change; both keep their own URL", async () => {
    const router = renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const panel = await openDisplay();
    fireEvent.click(
      within(within(panel).getByRole("radiogroup", { name: "Sort" })).getByRole(
        "radio",
        { name: "Recent" },
      ),
    );
    await waitFor(() =>
      expect(router.state.location.search).toContain("sort=created"),
    );
    fireEvent.click(within(panel).getByRole("radio", { name: "Changed" }));
    await waitFor(() =>
      expect(router.state.location.search).toContain("sort=updated"),
    );
    await waitFor(() =>
      expect(searchBodies().at(-1)).toMatchObject({
        sort: [{ field: "updatedAt", dir: "desc" }],
      }),
    );
  });

  test("Kanban always has columns, so its Group by offers no None", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    const panel = await openDisplay();
    const group = within(panel).getByRole("radiogroup", { name: "Group by" });
    expect(within(group).queryByRole("radio", { name: "None" })).toBeNull();
    expect(within(group).getByRole("radio", { name: "Status" })).toBeChecked();
  });

  test("Escape closes Display and gives the focus back to its trigger", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const trigger = screen.getByRole("button", { name: "Display" });
    fireEvent.click(trigger);
    const panel = await screen.findByRole("dialog", { name: "Display" });
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Display" })).toBeNull(),
    );
    expect(document.activeElement).toBe(trigger);
  });

  test("Display closed by a press on an empty area gives the focus back to its button; a press on a control keeps it there", async () => {
    // NOTE: Radix left the focus on the body after a press outside (holdout UNDECIDED).
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const trigger = screen.getByRole("button", { name: /^Display/ });
    await openDisplay();
    await pressOutside(document.body, false);
    expect(screen.queryByRole("dialog", { name: "Display" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await openDisplay();
    const mine = screen.getByRole("button", {
      name: "Mine and unassigned ones I created",
    });
    await pressOutside(mine, true);
    expect(screen.queryByRole("dialog", { name: "Display" })).toBeNull();
    expect(document.activeElement).toBe(mine);

    // A control that does not take the focus on click (a button in Safari) is still the user's
    // target: the focus is not pulled back to Display under the press.
    await openDisplay();
    await pressOutside(mine, false);
    expect(screen.queryByRole("dialog", { name: "Display" })).toBeNull();
    expect(document.activeElement).toBe(document.body);

    // A press on something outside the tab order that still takes the focus on click (a region
    // with tabindex -1) keeps it there too.
    const region = document.createElement("div");
    region.tabIndex = -1;
    document.body.append(region);
    await openDisplay();
    await pressOutside(region, true);
    expect(screen.queryByRole("dialog", { name: "Display" })).toBeNull();
    expect(document.activeElement).toBe(region);
    region.remove();
  });

  test("search is an icon that opens into the field, and Escape on an empty field folds it back onto the button", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    expect(screen.queryByRole("searchbox")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Filter this list" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    const field = screen.getByRole("searchbox", { name: "Filter this list" });
    expect(document.activeElement).toBe(field);
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("searchbox")).toBeNull());
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Filter this list" }),
    );
  });

  test("a press on Display with the search open and empty lands: the field folds only after the click", async () => {
    // NOTE: the blur at pointerdown folded the field at once, Display slid out from under the
    // pointer and the click landed on nothing (R8 review).
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    fireEvent.click(screen.getByRole("button", { name: "Filter this list" }));
    const field = screen.getByRole("searchbox", { name: "Filter this list" });
    const display = screen.getByRole("button", { name: "Display" });
    fireEvent.pointerDown(display);
    act(() => field.blur());
    expect(
      screen.getByRole("searchbox", { name: "Filter this list" }),
    ).toBeInTheDocument();
    fireEvent.pointerUp(display);
    fireEvent.click(display);
    // NOTE: folded on the click itself, not on a later tick.
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(
      await screen.findByRole("dialog", { name: "Display" }),
    ).toBeInTheDocument();
  });

  test("a press that ends back in the empty search keeps it open", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    fireEvent.click(screen.getByRole("button", { name: "Filter this list" }));
    const field = screen.getByRole("searchbox", { name: "Filter this list" });
    fireEvent.pointerDown(document.body);
    act(() => field.blur());
    act(() => field.focus());
    fireEvent.pointerUp(field);
    fireEvent.click(field);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(
      screen.getByRole("searchbox", { name: "Filter this list" }),
    ).toBeInTheDocument();
  });

  test("an empty search that loses the focus with no press (Tab) folds at once", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    // NOTE: an earlier press, released, leaves nothing pressed.
    fireEvent.pointerDown(document.body);
    fireEvent.pointerUp(document.body);
    fireEvent.click(screen.getByRole("button", { name: "Filter this list" }));
    const field = screen.getByRole("searchbox", { name: "Filter this list" });
    act(() => field.blur());
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  test("a search opened by the URL and emptied by typing stays open and focused, and the next keystrokes filter", async () => {
    // NOTE: the field was open only because of its text, so emptying it folded it under the focus
    // and what was typed next went nowhere (holdout FAIL).
    const router = renderBoard("/p/8?q=DNS");
    const field = await screen.findByRole("searchbox", {
      name: "Filter this list",
    });
    act(() => field.focus());
    fireEvent.change(field, { target: { value: "" } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    const still = screen.getByRole("searchbox", { name: "Filter this list" });
    expect(still).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(field).toHaveValue("");
    expect(router.state.location.search).not.toContain("q=");
    fireEvent.change(field, { target: { value: "Pagar" } });
    await waitFor(() =>
      expect(router.state.location.search).toContain("q=Pagar"),
    );
    expect(document.activeElement).toBe(field);
  });

  test("a search opened by the URL clears in two steps too: Escape clears and keeps the field focused, the next one folds it", async () => {
    renderBoard("/p/8?q=cont");
    await waitFor(() => expect(columnTitles("Tasks")).toEqual(["Contadores"]));
    const field = screen.getByRole("searchbox", { name: "Filter this list" });
    field.focus();
    fireEvent.keyDown(field, { key: "Escape" });
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const still = screen.getByRole("searchbox", { name: "Filter this list" });
    expect(still).toHaveValue("");
    expect(document.activeElement).toBe(still);
    fireEvent.keyDown(still, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("searchbox")).toBeNull());
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Filter this list" }),
    );
  });

  test("the clear button on a search opened by the URL keeps the field open and focused", async () => {
    renderBoard("/p/8?q=cont");
    await waitFor(() => expect(columnTitles("Tasks")).toEqual(["Contadores"]));
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const field = screen.getByRole("searchbox", { name: "Filter this list" });
    expect(field).toHaveValue("");
    expect(document.activeElement).toBe(field);
  });

  test("a group's ghost row being typed in survives the list's last task going away", async () => {
    server = [inStatus(task("4", "Teclado"), "4")];
    renderBoard("/p/8?group=status");
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Teclado"]),
    );
    fireEvent.click(
      within(column("Em progresso")).getByRole("button", { name: "New task" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "New task in Em progresso" }),
      { target: { value: "Rascunho" } },
    );
    server = [];
    await act(async () => {
      await live();
    });
    await waitFor(() => expect(columnTitles("Em progresso")).toEqual([]));
    expect(
      screen.getByRole("textbox", { name: "New task in Em progresso" }),
    ).toHaveValue("Rascunho");
  });

  test("an empty grouped list keeps the ghost row being typed in when a task arrives from elsewhere", async () => {
    server = [];
    renderBoard("/p/8?group=status");
    const list = await screen.findByRole("list", { name: "Tasks" });
    fireEvent.click(within(list).getByRole("button", { name: "New task" }));
    fireEvent.change(within(list).getByRole("textbox", { name: "New task" }), {
      target: { value: "Rascunho" },
    });
    server = [task("9", "De outro cliente")];
    await act(async () => {
      await live();
    });
    await waitFor(() =>
      expect(columnTitles("A fazer")).toEqual(["De outro cliente"]),
    );
    // NOTE: the flat list is gone, so the draft moves to the end of the first group, text and
    // focus with it.
    const moved = screen.getByRole("textbox", { name: "New task in A fazer" });
    expect(moved).toHaveValue("Rascunho");
    expect(document.activeElement).toBe(moved);
  });

  test("a search in the URL opens with the field showing it, not folded away", async () => {
    renderBoard("/p/8?q=cont");
    await waitFor(() => expect(columnTitles("Tasks")).toEqual(["Contadores"]));
    expect(
      screen.getByRole("searchbox", { name: "Filter this list" }),
    ).toHaveValue("cont");
  });
});

// fazer-ai/projects#67: the ghost row's create minted a new Idempotency-Key on every call, so a
// retry after a lost answer (the draft keeps its text and the reader presses Enter again) was a new
// request, and a create the server had already made came back as a second task. The draft now keeps
// one key while its title and fields stay the same: a retry of the same draft reuses it, and a
// success, a final 4xx or a different title or column gets a new one. The fake below keeps a ledger
// like the API's: a key it has recorded answers the recorded task without creating another.
describe("an inline create retried after a lost answer reuses its Idempotency-Key (#67)", () => {
  type Answer = "ok" | "cut" | "unreadable" | "drop" | "500" | "422";
  let answers: Answer[] = [];
  let ledger = new Map<string, { body: string; task: Task }>();
  let created = 0;
  let hold: Promise<void> | null = null;

  beforeEach(() => {
    hold = null;
    answers = [];
    ledger = new Map();
    created = 0;
    api.restore();
    api = installFakeApi({
      ...routes(),
      "POST /api/v1/tasks": async (call: FakeCall) => {
        await hold;
        const answer = answers.shift() ?? "ok";
        if (answer === "drop") throw new TypeError("Failed to fetch");
        if (answer === "500") return reply(500, { error: "boom" });
        if (answer === "422") return reply(422, { error: "Recusado." });
        const key = call.headers["idempotency-key"];
        const body = JSON.stringify(call.body);
        const recorded = key ? ledger.get(key) : undefined;
        if (recorded && recorded.body !== body)
          return reply(422, { error: "Idempotency-Key reused" });
        let made = recorded?.task;
        if (!made) {
          const { title, statusId } = call.body as {
            title: string;
            statusId?: string;
          };
          made = inStatus(
            task(String(100 + server.length), title),
            statusId ?? "2",
          );
          server.push(made);
          created++;
          if (key) ledger.set(key, { body, task: made });
        }
        if (answer === "cut") return cutMidBody(201, made);
        // NOTE: a 2xx that arrived but is not what the API writes (#124): the task was made.
        if (answer === "unreadable")
          return new Response("ok", {
            status: 201,
            headers: { "content-type": "text/plain" },
          });
        return reply(201, made);
      },
    });
  });

  const field = (group: string) =>
    screen.getByRole("textbox", { name: `New task in ${group}` });
  async function open(group: string) {
    fireEvent.click(
      within(column(group)).getByRole("button", { name: "New task" }),
    );
    return field(group);
  }
  async function send(group: string, title: string) {
    fireEvent.change(field(group), { target: { value: title } });
    await act(async () => {
      fireEvent.submit(field(group).closest("form") as HTMLFormElement);
    });
    await waitFor(() => expect(field(group)).not.toHaveAttribute("readonly"));
  }
  const keys = () =>
    api.calls
      .filter((c) => c.method === "POST" && c.path === "/api/v1/tasks")
      .map((c) => c.headers["idempotency-key"]);
  async function board() {
    renderBoard("/p/8?group=status");
    await waitFor(() =>
      expect(columnTitles("Em progresso")).toEqual(["Teclado"]),
    );
    await open("Em progresso");
  }

  const lostAnswers = {
    cut: "an answer cut mid-body",
    unreadable: "an unreadable 2xx",
    drop: "no answer at all",
  } as const;
  for (const [lost, what] of Object.entries(lostAnswers) as Array<
    [keyof typeof lostAnswers, string]
  >) {
    test(`a retry after ${what} reuses the key, and the task is created once`, async () => {
      answers = [lost];
      await board();
      await send("Em progresso", "Rascunho");
      expect(field("Em progresso")).toHaveValue("Rascunho");
      await send("Em progresso", "Rascunho");
      const [first, second] = keys();
      expect(first).toBeTruthy();
      expect(second).toBe(first);
      expect(created).toBe(1);
      await waitFor(() => expect(field("Em progresso")).toHaveValue(""));
      await waitFor(() =>
        expect(
          columnTitles("Em progresso").filter((t) => t === "Rascunho"),
        ).toHaveLength(1),
      );
    });
  }

  test("a 5xx keeps the key for the retry; a 4xx refusal retires it", async () => {
    answers = ["500", "422", "ok"];
    await board();
    await send("Em progresso", "Rascunho");
    await send("Em progresso", "Rascunho");
    await send("Em progresso", "Rascunho");
    const [a, b, c] = keys();
    expect(b).toBe(a);
    expect(c).not.toBe(b);
    expect(created).toBe(1);
  });

  test("an edited title after a lost answer is a new create, with a new key", async () => {
    answers = ["cut"];
    await board();
    await send("Em progresso", "Rascunho");
    await send("Em progresso", "Rascunho 2");
    const [a, b] = keys();
    expect(b).not.toBe(a);
  });

  test("the same title in another column is a new create, with a new key", async () => {
    answers = ["cut"];
    await board();
    await send("Em progresso", "Rascunho");
    await open("A fazer");
    await send("A fazer", "Rascunho");
    const [a, b] = keys();
    expect(b).not.toBe(a);
  });

  test("a draft closed after a lost answer drops its key: the same title sent again is a second task", async () => {
    answers = ["cut"];
    await board();
    await send("Em progresso", "Rascunho");
    expect(created).toBe(1);
    fireEvent.keyDown(field("Em progresso"), { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "New task in Em progresso" }),
      ).toBeNull(),
    );
    await open("Em progresso");
    await send("Em progresso", "Rascunho");
    const [a, b] = keys();
    expect(b).not.toBe(a);
    expect(created).toBe(2);
  });

  test("Escape while the create is on its way keeps the key for the retry", async () => {
    const gate = deferred();
    hold = gate.promise;
    answers = ["cut"];
    await board();
    fireEvent.change(field("Em progresso"), { target: { value: "Rascunho" } });
    await act(async () => {
      fireEvent.submit(
        field("Em progresso").closest("form") as HTMLFormElement,
      );
    });
    fireEvent.keyDown(field("Em progresso"), { key: "Escape" });
    await act(async () => {
      gate.resolve();
      await gate.promise;
    });
    await waitFor(() =>
      expect(field("Em progresso")).not.toHaveAttribute("readonly"),
    );
    await send("Em progresso", "Rascunho");
    const [a, b] = keys();
    expect(b).toBe(a);
    expect(created).toBe(1);
  });

  test("the same title typed again after a success is a second task, with a new key", async () => {
    await board();
    await send("Em progresso", "Rascunho");
    await waitFor(() => expect(field("Em progresso")).toHaveValue(""));
    await send("Em progresso", "Rascunho");
    const [a, b] = keys();
    expect(a).toBeTruthy();
    expect(b).not.toBe(a);
    expect(created).toBe(2);
  });
});

// NOTE: fazer-ai/projects#226. A task with two assignees (or two labels) is in both groups, so the
// groups' chips, which count rows, add up to more than the toolbar's count of tasks. The board says
// so where it happens; and "Only mine" was never only mine: it is `mineFilter`, the same rule My
// tasks uses, which takes in the tasks I created with nobody assigned, so the board says that.
describe("groups a task can be in more than once (#226)", () => {
  const GABRIEL = {
    id: ME,
    handle: "gabriel",
    name: "Gabriel",
    kind: "HUMAN" as const,
    avatarUrl: null,
  };
  const LUCAS = {
    id: "7",
    handle: "lucas",
    name: "Lucas",
    kind: "HUMAN" as const,
    avatarUrl: null,
  };
  const BUG = { id: "30", title: "bug", color: "#ef4444" };
  const DOCS = { id: "31", title: "docs", color: null };
  const OVERLAP = /more than one assignee|more than one label/;
  const note = () =>
    screen
      .queryAllByRole("note")
      .find((element) => OVERLAP.test(element.textContent ?? ""));

  beforeEach(() => {
    server = [
      task("1", "Kanban", { assignees: [GABRIEL, LUCAS], labels: [BUG, DOCS] }),
      task("2", "Contadores", { assignees: [LUCAS], labels: [BUG] }),
    ] as Task[];
  });

  test("grouped by assignee, it says a task with more than one assignee is in each of their groups", async () => {
    renderBoard("/p/8?group=assignee");
    await waitFor(() => expect(columnTitles("Lucas")).toHaveLength(2));
    expect(columnTitles("Gabriel")).toEqual(["Kanban"]);

    expect(note()?.textContent).toMatch(
      /more than one assignee is in each of their groups/,
    );
  });

  test("grouped by label, it says a task with more than one label is in each of their groups", async () => {
    renderBoard("/p/8?group=label");
    await waitFor(() => expect(columnTitles("bug")).toHaveLength(2));

    expect(note()?.textContent).toMatch(
      /more than one label is in each of their groups/,
    );
  });

  test("grouped any other way, or not at all, it says nothing", async () => {
    renderBoard("/p/8?group=status");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(2));
    expect(note()).toBeUndefined();
    cleanup();
    renderBoard("/p/8");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(2));
    expect(note()).toBeUndefined();
  });

  test("the note describes the Display trigger and its grouping control, so the keyboard reaches it", async () => {
    renderBoard("/p/8?group=label");
    await waitFor(() => expect(columnTitles("bug")).toHaveLength(2));
    const display = screen.getByRole("button", { name: /^Display/ });
    const described = () =>
      document.getElementById(display.getAttribute("aria-describedby") ?? "");
    expect(described()?.textContent).toMatch(
      /more than one label is in each of their groups/,
    );
    expect(described()).toBe(note() ?? null);

    const panel = await openDisplay();
    const grouping = within(panel).getByRole("radiogroup", {
      name: "Group by",
    });
    expect(grouping.getAttribute("aria-describedby")).toBe(
      display.getAttribute("aria-describedby"),
    );
    await closeDisplay();
    cleanup();

    renderBoard("/p/8?group=status");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(2));
    expect(
      screen.getByRole("button", { name: /^Display/ }),
    ).not.toHaveAttribute("aria-describedby");
  });

  test("in the Gantt, which draws no groups, and while the board is still loading, it says nothing", async () => {
    let release = () => {};
    searchGate = new Promise<void>((r) => {
      release = r;
    });
    renderBoard("/p/8?group=assignee&mine=1");
    await waitFor(() => expect(searchBodies()).toHaveLength(1));
    expect(note()).toBeUndefined();
    // NOTE: the Mine rule is there for the toggle to point at, but not on screen yet.
    const rule = screen.getByText(
      /created by you or your agents with nobody assigned/,
    );
    expect(rule).toHaveClass("sr-only");
    expect(rule).not.toHaveAttribute("role");
    await act(async () => release());
    await waitFor(() => expect(rule).not.toHaveClass("sr-only"));
    await waitFor(() => expect(note()).toBeDefined());
    cleanup();
    searchGate = null;
    renderBoard("/p/8?layout=gantt&group=assignee");
    await waitFor(() => expect(searchBodies().length).toBeGreaterThan(1));
    await act(async () => {});
    expect(note()).toBeUndefined();
  });

  test("turned on, the Mine toggle says it takes in the unassigned tasks I created, and narrows with the same rule as My tasks", async () => {
    // NOTE: `creator` `me` is the person and their agents in the API (`tasks.filter.ts`), so the
    // note names the agents too; the search side of that is held by `integration-tests/my-tasks`
    // ("criada pelo meu agente"), and the toggle sends that same `mineFilter`.
    const MINE_NOTE =
      "Mine: assigned to you, or created by you or your agents with nobody assigned.";
    renderBoard("/p/8");
    await waitFor(() => expect(searchBodies()).toHaveLength(1));
    // NOTE: off, the rule is not on screen, and still describes the toggle and is its tooltip.
    const toggle = screen.getByRole("button", {
      name: "Mine and unassigned ones I created",
    });
    // NOTE: its name says both halves of the rule; from `sm` up the text is that name, below it
    // the first word, which the name starts with.
    expect(toggle).toHaveAccessibleName("Mine and unassigned ones I created");
    const [full, short] = Array.from(toggle.querySelectorAll("span"));
    expect(full?.textContent).toBe("Mine and unassigned ones I created");
    expect(full).toHaveClass("max-sm:hidden");
    expect(short?.textContent).toBe("Mine");
    expect(short).toHaveClass("sm:hidden");
    expect(ptBR.board.filters.mineFull).toBe(
      "Minhas e criadas por mim sem responsável",
    );
    const rule = document.getElementById(
      toggle.getAttribute("aria-describedby") ?? "",
    );
    expect(rule?.textContent).toBe(MINE_NOTE);
    expect(rule).toHaveClass("sr-only");
    expect(rule).not.toHaveAttribute("role");
    fireEvent.focus(toggle);
    expect((await screen.findByRole("tooltip")).textContent).toBe(MINE_NOTE);
    fireEvent.blur(toggle);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    );

    await waitFor(() => expect(searchBodies()).toHaveLength(2));
    expect(JSON.stringify(searchBodies()[1])).toContain(
      JSON.stringify(mineFilter()),
    );
    expect(screen.getByText(MINE_NOTE)).toHaveAttribute("role", "note");
    expect(screen.getByText(MINE_NOTE)).not.toHaveClass("sr-only");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Mine and unassigned ones I created",
      }),
    );
    // NOTE: off again, the rule leaves the screen and stays the toggle's description.
    await waitFor(() => expect(rule).toHaveClass("sr-only"));
    expect(rule).not.toHaveAttribute("role");
    expect(rule?.isConnected).toBe(true);
    // NOTE: the same rule in the other catalog, agents included.
    expect(ptBR.board.filters.mineNote).toBe(
      "Minhas: atribuídas a você ou criadas por você ou seus agentes sem responsável.",
    );
  });
});

// NOTE: fazer-ai/projects#313. A comment count read after the board's own read shows on the task's
// row, and gives way to the board's own count once a reread of the board started after it.
describe("a comment count laid over a board's rows (#313)", () => {
  afterEach(() => resetCommentCountsForTests());

  test("shows on the row until a reread of the board that started after it brings the task's own", async () => {
    renderBoard();
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const comments = () =>
      document.querySelector('[data-task-id="1"] [data-comments]');
    expect(comments()).toBeNull();
    act(() => offerCommentsCount("1", 3, partsTick()));
    expect(comments()).toHaveTextContent("3");
    await act(async () => {
      await live();
    });
    await waitFor(() => expect(comments()).toBeNull());
  });
});

// NOTE: fazer-ai/projects#378. Dropping an open task in a DONE column completes it on the server
// exactly as the checkbox does (docs/recurrence.md), and now on screen too: the checkbox's toast,
// an Undo bound to the completion the answer named, and "the task changed" for an occurrence no
// longer current. A failure is still the drop's own, and every other drop stays a plain PATCH.
describe("a drop in a DONE column completes like the checkbox (#378)", () => {
  const RULE = {
    rrule: "FREQ=DAILY",
    shorthand: "daily",
  } as Task["recurrence"];
  const DUE = "2026-09-29T15:00:00.000Z";
  const NEXT = "2026-09-30T15:00:00.000Z";
  // NOTE: "Contadores" recurs; the PATCH into DONE rolls it (`rolls`) or, its occurrence no longer
  // current, answers it untouched with nothing recorded.
  function recurring(rolls: boolean) {
    server = server.map((t) =>
      t.id === "2" ? { ...t, recurrence: RULE, dueAt: DUE } : t,
    );
    const base = routes();
    api.restore();
    api = installFakeApi({
      ...base,
      "PATCH /api/v1/tasks/:id": (call: FakeCall) => {
        const id = call.path.split("/").pop() as string;
        if ((call.body as { statusId?: string }).statusId !== "6")
          return base["PATCH /api/v1/tasks/:id"](call);
        const current = server.find((t) => t.id === id) as Task;
        if (!rolls) return current;
        const rolled = {
          ...current,
          dueAt: NEXT,
          updatedAt: new Date(
            Date.parse(current.updatedAt) + 1000,
          ).toISOString(),
        };
        server = server.map((t) => (t.id === id ? rolled : t));
        return {
          ...rolled,
          completionId: "77",
          rolled: { previousDueAt: DUE, nextDueAt: NEXT },
        };
      },
    });
  }
  const patchBody = () =>
    api.calls.find((call) => call.method === "PATCH")?.body as Record<
      string,
      unknown
    >;
  const undoButton = () => screen.queryByRole("button", { name: "Undo" });

  test("a plain task says it was completed, with an Undo that reopens it", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight", "ArrowRight"]);
    expect(
      await screen.findByText("Completed #2 “Contadores”"),
    ).toBeInTheDocument();
    expect(patchBody()).toEqual({ statusId: "6", occurrence: null });
    fireEvent.click(undoButton() as HTMLElement);
    await waitFor(() =>
      expect(writes()).toContain("POST /api/v1/tasks/2/reopen"),
    );
  });

  test("a recurring task that rolls says when it is next, and its Undo names that completion", async () => {
    recurring(true);
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight", "ArrowRight"]);
    expect(
      await screen.findByText(/^Completed #2 “Contadores”\. Next: /),
    ).toBeInTheDocument();
    expect(patchBody()).toEqual({ statusId: "6", occurrence: DUE });
    expect(columnTitles("Concluído")).toEqual([]);
    fireEvent.click(undoButton() as HTMLElement);
    await waitFor(() =>
      expect(writes()).toContain("POST /api/v1/tasks/2/reopen"),
    );
    const reopen = api.calls.find((call) => call.path.endsWith("/reopen"));
    expect(reopen?.body).toEqual({ undoCompletionId: "77" });
  });

  test("an occurrence no longer current says the task changed, and offers no Undo", async () => {
    recurring(false);
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight", "ArrowRight"]);
    expect(
      await findToast("The task changed. Complete it again to record it."),
    ).toBeInTheDocument();
    expect(undoButton()).toBeNull();
    expect(screen.queryByText(/^Completed #\d+ “/)).toBeNull();
    expect(columnTitles("A fazer")).toContain("Contadores");
  });

  test("a refused drop in DONE is the drop's own failure: the card goes back, and nothing says it was completed", async () => {
    failWrites = true;
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight", "ArrowRight"]);
    expect(
      await screen.findByText(/^Could not move “Contadores”/),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(columnTitles("A fazer")).toContain("Contadores"),
    );
    expect(screen.queryByText(/^Completed #\d+ “/)).toBeNull();
    expect(undoButton()).toBeNull();
  });

  test("a drop in an open column is a plain status change, with no completion toast", async () => {
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await keyboardMove("Contadores", ["ArrowRight"]);
    expect(
      await screen.findByText("Contadores was dropped in Em progresso."),
    ).toBeInTheDocument();
    expect(patchBody()).toEqual({ statusId: "4" });
    expect(screen.queryByText(/^Completed #\d+ “/)).toBeNull();
  });

  test("a done task moved to another DONE column is a plain status change bound to the occurrence on screen, with no completion", async () => {
    server = server.map((t) => (t.id === "5" ? { ...t, dueAt: DUE } : t));
    const statuses = [...STATUSES, status("8", "Entregue", "DONE")];
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/statuses": () => ({ data: statuses }),
      // NOTE: the server moves the done task to "Entregue" and leaves it done; it records no
      // completion, since nothing was completed.
      "PATCH /api/v1/tasks/:id": () => {
        const moved = {
          ...(server.find((t) => t.id === "5") as Task),
          statusId: "8",
          status: { id: "8", name: "Entregue", category: "DONE", color: null },
        } as Task;
        server = server.map((t) => (t.id === "5" ? moved : t));
        return moved;
      },
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await toggleShowCompleted();
    await waitFor(() =>
      expect(columnTitles("Concluído")).toEqual(["Já feita"]),
    );
    await keyboardMove("Já feita", ["ArrowRight"], "Concluído");
    await waitFor(() => expect(writes()).toEqual(["PATCH /api/v1/tasks/5"]));
    expect(patchBody()).toEqual({ statusId: "8", occurrence: DUE });
    expect(
      await screen.findByText("Já feita was dropped in Entregue."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Completed #\d+ “/)).toBeNull();
    expect(screen.queryByText(/^Could not move/)).toBeNull();
    expect(undoButton()).toBeNull();
  });

  test("a done task moved within its DONE column is a reorder, with no completion", async () => {
    server.push({
      ...inStatus(task("7", "Também feita"), "6"),
      isOpen: false,
      doneAt: "2026-09-02T12:00:00.000Z",
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() => expect(columnTitles("A fazer")).toHaveLength(3));
    await toggleShowCompleted();
    await waitFor(() =>
      expect(columnTitles("Concluído")).toEqual(["Já feita", "Também feita"]),
    );
    await keyboardMove("Já feita", ["ArrowDown"], "Concluído");
    await waitFor(() =>
      expect(writes()).toEqual(["POST /api/v1/tasks/reorder"]),
    );
    expect(screen.queryByText(/^Completed #\d+ “/)).toBeNull();
    expect(undoButton()).toBeNull();
  });
});

// NOTE: fazer-ai/projects#1236. A board over project 8 with its sub-projects in, grouped by
// sub-project: a card dropped on another column moves the task to that project, alone (no reorder),
// and when the destination's workflow gave it another status, a toast says which.
const { ProjectTreeProvider } = await import(
  "@/client/contexts/ProjectTreeContext"
);
const { subtreeFilter } = await import("@/client/lib/taskBoard");

describe("dropping on a sub-project column", () => {
  const node = (id: string, title: string, parentId: string | null) => ({
    id,
    title,
    kind: "STANDARD",
    parentId,
    color: null,
    icon: { kind: "color" },
    isPrivate: false,
    access: parentId ? "INHERIT" : "PUBLIC",
    visibility: "public",
    parentVisibility: parentId ? "public" : null,
    accessFromId: null,
    archivedAt: null,
    mergedIntoId: null as string | null,
    merged: false,
    workflowId: "1",
    sortOrder: Number(id),
    openCount: 0,
    hasClosedTasks: false,
    memberIds: [],
    canManage: true,
    subtreeOpenCount: 0,
  });
  const inProject = (t: Task, id: string, title: string): Task => ({
    ...t,
    projectId: id,
    project: { id, title, kind: "STANDARD" },
  });

  // NOTE: with the sub-projects in, each card also links its project; only the task titles count.
  const PROJECT_NAMES = ["Projetos", "YouTube", "Ideias", "Edição"];
  const cardTitles = (name: string) =>
    columnTitles(name).filter((text) => !PROJECT_NAMES.includes(text));

  let tree = () => [
    node("8", "YouTube", null),
    node("81", "Ideias", "8"),
    node("82", "Edição", "8"),
  ];

  function renderSubtree(
    url: string,
    toStatus: string | null,
    { saved = false, empty = false }: { saved?: boolean; empty?: boolean } = {},
  ) {
    api.restore();
    server = empty
      ? []
      : [
          task("1", "Roteiro do vídeo"),
          inProject(task("2", "Corte"), "82", "Edição"),
        ];
    const base = routes();
    api = installFakeApi({
      ...base,
      "GET /api/v1/projects/tree": () => ({ data: tree() }),
      "POST /api/v1/tasks/search": () => {
        const found = [...server].sort((a, b) => a.sortOrder - b.sortOrder);
        return { data: found, total: found.length, limit: 200, offset: 0 };
      },
      "POST /api/v1/tasks/:id/move": (call: FakeCall) => {
        const id = call.path.split("/")[4] as string;
        const { projectId } = call.body as { projectId: string };
        const title = projectId === "81" ? "Ideias" : "YouTube";
        server = server.map((t) => {
          if (t.id !== id) return t;
          const moved = inProject(t, projectId, title);
          return toStatus ? inStatus(moved, toStatus) : moved;
        });
        return server.find((t) => t.id === id);
      },
    });
    const router = createMemoryRouter(
      [
        {
          path: "/p/:id",
          element: (
            <TaskBoard
              baseFilter={projectFilter("8")}
              defaults={PROJECT_BOARD_DEFAULTS}
              projectId={saved ? undefined : "8"}
              showProject={false}
              subprojects={{ rootId: "8", switchable: !saved }}
            />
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
            <TasksLiveProvider enabled socket={null}>
              <ProjectTreeProvider>
                <SavedViewsProvider>
                  <RouterProvider router={router} />
                </SavedViewsProvider>
              </ProjectTreeProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </ToastProvider>
      </TooltipPrimitive.Provider>,
    );
    return router;
  }

  test("the card goes to the next column's project through a move, with no reorder", async () => {
    renderSubtree("/p/8?layout=kanban&sub=1&group=subproject", null);
    await waitFor(() =>
      expect(cardTitles("YouTube")).toEqual(["Roteiro do vídeo"]),
    );
    expect(cardTitles("Ideias")).toEqual([]);
    expect(
      api.calls
        .filter((call) => call.path === "/api/v1/tasks/search")
        .every(
          (call) =>
            JSON.stringify((call.body as { filter?: FilterNode }).filter) !==
              undefined &&
            JSON.stringify(
              (call.body as { filter?: FilterNode }).filter,
            ).includes(JSON.stringify(subtreeFilter("8"))),
        ),
    ).toBe(true);
    await keyboardMove("Roteiro do vídeo", ["ArrowRight"]);
    await waitFor(() =>
      expect(cardTitles("Ideias")).toEqual(["Roteiro do vídeo"]),
    );
    expect(cardTitles("YouTube")).toEqual([]);
    const writes = api.calls.filter((call) => call.method !== "GET");
    expect(
      writes
        .filter((call) => call.path !== "/api/v1/tasks/search")
        .map((call) => [call.method, call.path, call.body]),
    ).toEqual([["POST", "/api/v1/tasks/1/move", { projectId: "81" }]]);
    expect(screen.queryByText(/now in/)).toBeNull();
  });

  test("a status the destination's workflow changed is named in a toast", async () => {
    renderSubtree("/p/8?layout=kanban&sub=1&group=subproject", "4");
    await waitFor(() =>
      expect(cardTitles("YouTube")).toEqual(["Roteiro do vídeo"]),
    );
    await keyboardMove("Roteiro do vídeo", ["ArrowRight"]);
    expect(
      await screen.findByText(
        "Moved “Roteiro do vídeo” to Ideias, now in “Em progresso”.",
      ),
    ).toBeInTheDocument();
  });

  test("a draft typed in a sub-project column that goes away waits, never moving to another project", async () => {
    const full = tree;
    try {
      renderSubtree("/p/8?layout=kanban&sub=1&group=subproject", null);
      await waitFor(() => expect(cardTitles("Ideias")).toEqual([]));
      fireEvent.click(
        within(column("Ideias")).getByRole("button", { name: "New task" }),
      );
      fireEvent.change(
        screen.getByRole("textbox", { name: "New task in Ideias" }),
        { target: { value: "Pauta restrita" } },
      );
      tree = () => full().filter((n) => n.id !== "81");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await waitFor(() =>
        expect(screen.queryByRole("region", { name: "Ideias" })).toBeNull(),
      );
      expect(screen.queryByDisplayValue("Pauta restrita")).toBeNull();
      expect(
        api.calls.some(
          (call) => call.method === "POST" && call.path === "/api/v1/tasks",
        ),
      ).toBe(false);
    } finally {
      tree = full;
    }
  });

  test("a merged sub-project gets no column, and a saved view offers no ghost row", async () => {
    const full = tree;
    try {
      tree = () => [
        ...full(),
        { ...node("83", "Antigo", "8"), merged: true, mergedIntoId: "82" },
      ];
      renderSubtree("/p/8?layout=kanban&sub=1&group=subproject", null, {
        saved: true,
      });
      await waitFor(() => expect(cardTitles("Edição")).toEqual(["Corte"]));
      expect(screen.queryByRole("region", { name: "Antigo" })).toBeNull();
      expect(
        within(column("Ideias")).queryByRole("button", { name: "New task" }),
      ).toBeNull();
      // NOTE: fazer-ai/projects#1343. Empty and with no New task row, the column is its header alone at
      // rest, and shows where to drop while a card is held.
      const list = column("Ideias").querySelector("ul") as HTMLElement;
      expect(list.className.split(" ")).toContain("hidden");
      const handle = screen.getByRole("button", { name: "Move Corte" });
      handle.focus();
      fireEvent.keyDown(handle, { code: "Space", key: " " });
      await tick();
      expect(list.className.split(" ")).not.toContain("hidden");
      expect(list.className.split(" ")).toContain("border-dashed");
      fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
      await tick(50);
      expect(list.className.split(" ")).toContain("hidden");
    } finally {
      tree = full;
    }
  });

  // NOTE: fazer-ai/projects#1343 (Codex r2 on #1351). Every sub-project keeps its section while empty, and
  // there can be many.
  for (const [why, query, title, above] of [
    [
      "a search with no match",
      "&q=nada-casa-com-isto",
      "No task matches",
      true,
    ],
    ["no open task", "", "No open tasks", false],
  ] as const) {
    test(`a list by sub-project with ${why}: the empty state comes ${above ? "above" : "after"} the sections`, async () => {
      renderSubtree(`/p/8?sub=1&group=subproject${query}`, null, {
        empty: true,
      });
      const state = expectEmptyState(await screen.findByText(title));
      const sections = ["YouTube", "Ideias"].map((name) =>
        screen.getByRole("region", { name }),
      );
      for (const section of sections) {
        expect(
          above ? comesAfter(section, state) : comesAfter(state, section),
        ).toBe(true);
      }
    });
  }

  test("a draft typed in the parent's section of an empty subtree stays there when a child's first task arrives", async () => {
    renderSubtree("/p/8?sub=1&group=subproject", null, { empty: true });
    fireEvent.click(
      within(await screen.findByRole("region", { name: "YouTube" })).getByRole(
        "button",
        { name: "New task" },
      ),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "New task in YouTube" }),
      { target: { value: "Pauta do canal" } },
    );
    server = [inProject(task("5", "Ideia nova"), "81", "Ideias")];
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(cardTitles("Ideias")).toEqual(["Ideia nova"]));
    const input = screen.getByDisplayValue("Pauta do canal");
    expect(input).toHaveAccessibleName("New task in YouTube");
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    const post = api.calls.find(
      (call) => call.method === "POST" && call.path === "/api/v1/tasks",
    );
    expect(post?.body).toMatchObject({ projectId: "8" });
  });

  test("a draft typed with the sub-projects out stays in the project when they are switched in", async () => {
    const router = renderSubtree("/p/8", null);
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Roteiro do vídeo" }),
      ).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: "New task" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New task" }), {
      target: { value: "Pauta do canal" },
    });
    await act(async () => {
      await router.navigate("/p/8?sub=1&group=subproject");
    });
    await waitFor(() => expect(cardTitles("Edição")).toEqual(["Corte"]));
    const input = screen.getByDisplayValue("Pauta do canal");
    expect(input).toHaveAccessibleName("New task in YouTube");
    // NOTE: a ghost row opened in a child's slot opens empty: the parent's draft never goes there.
    fireEvent.click(
      within(column("Edição")).getByRole("button", { name: "New task" }),
    );
    expect(
      screen.getByRole("textbox", { name: "New task in Edição" }),
    ).toHaveValue("");
  });
});

// NOTE: fazer-ai/projects#1353. A board over two workflows: "Contadores" lives in one that has only
// "Proposta enviada" and "Concluído" of its columns.
describe("a Kanban across workflows", () => {
  const own = (
    id: string,
    name: string,
    category: Status["category"],
  ): Status => ({ ...status(id, name, category), workflowId: "2" });
  const SALES = [
    own("20", "Proposta enviada", "TODO"),
    own("21", "Concluído", "DONE"),
  ];
  const isDropTarget = (name: string) =>
    column(name).querySelector("ul")?.className.includes("border-dashed");

  async function renderAcrossWorkflows() {
    const [proposal] = SALES as [Status, Status];
    server = [
      task("1", "Kanban"),
      task("2", "Contadores", { statusId: proposal.id, status: proposal }),
    ];
    api.restore();
    api = installFakeApi({
      ...routes(),
      "GET /api/v1/statuses": () => ({ data: [...STATUSES, ...SALES] }),
    });
    renderBoard("/p/8?layout=kanban");
    await waitFor(() =>
      expect(columnTitles("Proposta enviada")).toEqual(["Contadores"]),
    );
  }

  test("only the empty columns the held task can take show as a place to drop", async () => {
    await renderAcrossWorkflows();
    for (const [title, targets] of [
      ["Contadores", { "Em progresso": false, Concluído: true }],
      ["Kanban", { "Em progresso": true, Concluído: true }],
    ] as const) {
      const handle = screen.getByRole("button", { name: `Move ${title}` });
      handle.focus();
      fireEvent.keyDown(handle, { code: "Space", key: " " });
      await tick();
      for (const [name, target] of Object.entries(targets)) {
        expect([title, name, isDropTarget(name)]).toEqual([
          title,
          name,
          target,
        ]);
      }
      fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
      await tick(50);
    }
  });

  test("a task moved within the ungrouped list is read out with its new position", async () => {
    renderBoard("/p/8?layout=list");
    await waitFor(() => expect(columnTitles("Tasks")).toHaveLength(4));
    const handle = screen.getByRole("button", { name: "Move Kanban" });
    handle.focus();
    fireEvent.keyDown(handle, { code: "Space", key: " " });
    await tick();
    fireEvent.keyDown(document, { code: "ArrowDown", key: "ArrowDown" });
    await tick();
    expect(liveTexts(/^Kanban /)).toEqual([
      "Kanban is over Tasks, position 2 of 4.",
    ]);
    fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
    await tick(50);
  });

  test("a drop on a column the task cannot take writes nothing and says why in a toast, read out once", async () => {
    await renderAcrossWorkflows();
    const names = screen
      .getAllByRole("region")
      .map((region) => region.getAttribute("aria-label"));
    const steps = names.indexOf("A fazer") - names.indexOf("Proposta enviada");
    await keyboardMove(
      "Contadores",
      Array.from({ length: Math.abs(steps) }, () =>
        steps < 0 ? "ArrowLeft" : "ArrowRight",
      ),
    );
    expect(
      await findToast(
        "Could not move “Contadores”. The “A fazer” column is not part of this task's workflow.",
      ),
    ).toBeInTheDocument();
    expect(writes()).toEqual([]);
    expect(columnTitles("Proposta enviada")).toEqual(["Contadores"]);
    expect(columnTitles("A fazer")).toEqual(["Kanban"]);
    expect(liveTexts(/could not move|put back/i)).toHaveLength(1);
  });
});
