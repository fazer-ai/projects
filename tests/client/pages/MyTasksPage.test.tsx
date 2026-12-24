/// <reference lib="dom" />

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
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
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { RedirectTo } from "@/client/components/myTasks/RedirectTo";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import { ProjectTreeProvider } from "@/client/contexts/ProjectTreeContext";
import { SavedViewsProvider } from "@/client/contexts/SavedViewsContext";
import {
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import i18n from "@/client/lib/i18n";
import { MY_TASKS_PATHS, MY_TASKS_REDIRECTS } from "@/client/lib/myTasks";
import { addDays, todayIn, zonedIso } from "@/client/lib/taskDates";
import type { Task } from "@/client/lib/tasks";
import { MyTasksPage } from "@/client/pages/MyTasksPage";
import { comesAfter, expectEmptyState } from "@/tests/utils/empty-state";
import {
  deferred,
  type FakeCall,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import { holdMidday, MIDDAY } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

holdMidday();

const TZ = "America/Sao_Paulo";
const today = todayIn(TZ, MIDDAY);
const noon = (date: string) => zonedIso(date, "12:00", TZ);
const COUNTS = {
  overdue: 1,
  today: 1,
  todayTotal: 2,
  inProgress: 0,
  upcoming: 1,
  mine: 5,
  noDate: 2,
  inbox: 1,
};

const ME = { user: { id: "1", handle: "gabriel", timezone: TZ } };

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  localStorage.clear();
});

// NOTE: the live views' reread, which is what the turn of the day runs (`TasksLiveProvider`).
let invalidateLive: (() => Promise<void>) | null = null;
function CaptureInvalidate() {
  invalidateLive = useTasksLive().invalidate;
  return null;
}

function Where() {
  const location = useLocation();
  return (
    <output data-testid="where">{`${location.pathname}${location.search}`}</output>
  );
}

function Passthrough({ children }: { children: ReactNode }) {
  return children;
}

// NOTE: `tree` mounts the project tree the app shell has (`GET /api/v1/projects/tree`), for the
// tests that need to know which projects are archived.
function Shell({ children, tree }: { children: ReactNode; tree?: boolean }) {
  const Tree = tree ? ProjectTreeProvider : Passthrough;
  return (
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MeContext.Provider
          value={{
            me: ME as never,
            timezone: TZ,
            refresh: async () => {},
          }}
        >
          <TasksLiveProvider enabled socket={null} pace={UNPACED}>
            <SavedViewsProvider>
              <Tree>
                {children}
                <Where />
                <CaptureInvalidate />
              </Tree>
            </SavedViewsProvider>
          </TasksLiveProvider>
        </MeContext.Provider>
      </TooltipPrimitive.Provider>
    </ToastProvider>
  );
}

// NOTE: the routes the app declares for My tasks and the views it replaced, with the app's own
// redirects (`MY_TASKS_REDIRECTS`), so a test can start from any address a bookmark could hold.
function show(
  entry: string,
  routes: Parameters<typeof installFakeApi>[0],
  options: { tree?: boolean } = {},
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => COUNTS,
    "GET /api/v1/statuses": () => ({ data: [] }),
    "GET /api/v1/saved-views": () => ({ data: [] }),
    ...routes,
  });
  restore = api.restore;
  const wrap = (node: ReactNode) => <Shell tree={options.tree}>{node}</Shell>;
  const router = createMemoryRouter(
    [
      ...MY_TASKS_REDIRECTS.map(({ from, to }) => ({
        path: from,
        element: wrap(<RedirectTo pathname={to} />),
      })),
      { path: MY_TASKS_PATHS.all, element: wrap(<MyTasksPage scope="all" />) },
      {
        path: MY_TASKS_PATHS.today,
        element: wrap(<MyTasksPage scope="today" />),
      },
      {
        path: MY_TASKS_PATHS.upcoming,
        element: wrap(<MyTasksPage scope="upcoming" />),
      },
    ],
    { initialEntries: [entry] },
  );
  render(<RouterProvider router={router} />);
  return { api, router };
}

type Due = "today" | "next7" | "later" | "noDate";
const mineTask = (
  id: string,
  title: string,
  due: Due,
  extra: Partial<Task> = {},
  overdue = false,
) => ({
  ...makeTask({ id, title, ...extra }),
  due,
  overdue,
});

// NOTE: fazer-ai/projects#220. The overdue task is in Today, marked, as the API gives it.
const MINE = [
  mineTask(
    "1",
    "Revisar contrato",
    "today",
    { dueAt: noon(addDays(today, -3)) },
    true,
  ),
  mineTask("2", "Fechar a folha", "today", { dueAt: noon(today) }),
  mineTask("3", "Página de preços", "next7", {
    dueAt: noon(addDays(today, 1)),
  }),
  mineTask("4", "Renovar a CNH", "noDate"),
  mineTask("5", "Só com início", "noDate", { startAt: noon(today) }),
];

function mineRoute(data = MINE) {
  return () => ({
    data,
    total: data.length,
    limit: 200,
    offset: 0,
    groups: { today: 2, next7: 1, later: 0, noDate: 2 },
    meta: { resolved: {}, tz: TZ },
  });
}

const where = () => screen.getByTestId("where").textContent;

// NOTE: fazer-ai/projects#225, Codex r2 on #249. What All reads and what "Save as view" stores from
// it: one flat conjunction, so the saved view's page finds mine at the top level and opens with
// "Only mine" on (`splitSavedFilter`). Nested as `{ and: [{ and: [mine, active] }, open] }` the pill
// opened off and nothing could lift the restriction.
const FLAT_MINE = {
  and: [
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
    { field: "projectArchived", op: "eq", value: false },
    { field: "done", op: "eq", value: false },
  ],
};

describe("My tasks", () => {
  test("Save as view from All stores mine, outside archived projects and open as one flat conjunction", async () => {
    const { api } = show("/minhas", {
      "GET /api/v1/views/mine": mineRoute(),
      "POST /api/v1/saved-views": (call: FakeCall) => ({
        status: 201,
        body: {
          id: "40",
          ownerId: "1",
          shared: false,
          slug: "minhas",
          groupBy: null,
          layout: "list",
          sort: null,
          externalId: null,
          ...(call.body as object),
        },
      }),
    });
    await screen.findByRole("link", { name: "Revisar contrato" });
    fireEvent.click(await screen.findByRole("button", { name: /^Display/ }));
    const panel = await screen.findByRole("dialog", { name: "Display" });
    fireEvent.click(
      within(panel).getByRole("button", { name: "Save as view" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Minhas" },
    });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Save view" }),
      );
    });
    await waitFor(() =>
      expect(
        api.calls.some(
          (call) =>
            call.path === "/api/v1/saved-views" && call.method === "POST",
        ),
      ).toBe(true),
    );
    const post = api.calls.find(
      (call) => call.path === "/api/v1/saved-views" && call.method === "POST",
    );
    expect((post?.body as { filter?: unknown } | undefined)?.filter).toEqual(
      FLAT_MINE,
    );
  });

  test("the due headers count what the API counted, and a group the loaded page left empty still shows when the API says it has tasks", async () => {
    // NOTE: a list past the cap: the page loaded one task of each of two groups, the API counted
    // many more in each, and some in Later, none of which was loaded.
    show("/minhas", {
      "GET /api/v1/views/mine": (call: FakeCall) => ({
        data: call.query.get("offset") === "0" ? [MINE[1], MINE[3]] : [],
        total: 2143,
        limit: 200,
        offset: 0,
        groups: { today: 1200, next7: 0, later: 12, noDate: 931 },
        meta: { resolved: {}, tz: TZ },
      }),
    });
    await screen.findByRole("link", { name: "Fechar a folha" });
    const region = (name: RegExp) => screen.getByRole("region", { name });
    expect(
      within(region(/^(Today|Hoje)$/)).getByText("1200"),
    ).toBeInTheDocument();
    expect(
      within(region(/^(No due date|Sem prazo)$/)).getByText("931"),
    ).toBeInTheDocument();
    expect(
      within(region(/^(Later|Depois)$/)).getByText("12"),
    ).toBeInTheDocument();
    // NOTE: none loaded and none counted, Next 7 days hides (fazer-ai/projects#290).
    expect(
      screen.queryByRole("region", { name: /^(Next 7 days|Próximos 7 dias)$/ }),
    ).toBeNull();
    expect(
      screen.queryByRole("region", { name: /^(Overdue|Atrasadas)$/ }),
    ).toBeNull();
  });

  test("All lists GET /views/mine grouped by the due group the API gave each task, in order, without the empty group", async () => {
    // NOTE: the overdue task comes after the other one of Today in the list, as a sort may put it;
    // Today still lists it first, in red (fazer-ai/projects#220).
    const [late, ...rest] = MINE;
    const { api } = show("/minhas", {
      "GET /api/v1/views/mine": mineRoute([
        ...rest,
        late as (typeof MINE)[number],
      ]),
    });
    await screen.findByRole("link", { name: "Revisar contrato" });

    const headings = screen
      .getAllByRole("heading", { level: 3 })
      .map((h) => h.textContent);
    expect(headings).toEqual([
      expect.stringMatching(/^(Today|Hoje)/),
      expect.stringMatching(/^(Next 7 days|Próximos 7 dias)/),
      expect.stringMatching(/^(No due date|Sem prazo)/),
    ]);
    const noDate = screen.getByRole("region", {
      name: /^(No due date|Sem prazo)$/,
    });
    expect(
      within(noDate).getByRole("link", { name: "Só com início" }),
    ).toBeInTheDocument();
    const todayRegion = screen.getByRole("region", { name: /^(Today|Hoje)$/ });
    expect(
      within(todayRegion)
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text !== "Financeiro"),
    ).toEqual(["Revisar contrato", "Fechar a folha"]);
    expect(todayRegion.querySelector("header")?.textContent).toMatch(/2/);
    expect(
      within(todayRegion)
        .getByRole("link", { name: "Revisar contrato" })
        .closest("li")
        ?.querySelector('[data-tone="overdue"]'),
    ).not.toBeNull();

    // NOTE: the page reads the view with the board's own sort (due, soonest first) and filter.
    const read = api.calls.find((call) => call.path === "/api/v1/views/mine");
    expect(read?.query.get("sort")).toBe("dueAt");
    // NOTE: mine, outside archived projects (fazer-ai/projects#225) and open, flat (`FLAT_MINE`).
    expect(JSON.parse(read?.query.get("filter") ?? "null")).toEqual(FLAT_MINE);
    // NOTE: every task here is open and mine, so neither quick filter is offered.
    expect(
      screen.queryByRole("button", {
        name: /^(Mine and unassigned ones I created|Minhas e criadas por mim sem responsável)$/,
      }),
    ).toBeNull();
    const display = screen.getByRole("button", {
      name: /^(Display|Exibição)$/,
    });
    expect(display).not.toHaveAttribute("data-modified");
    await waitFor(() => expect(document.title).toMatch(/\(5\)/));
  });

  // NOTE: fazer-ai/projects#222. A task in its group by its start date says so: the chip shows the
  // start, and "Postpone to tomorrow" moves the start, leaving the due date three weeks out alone.
  test("All shows each row's reason: a row in its group by its start shows the start, and Postpone moves the start, not the due date", async () => {
    const due = noon(addDays(today, 21));
    const started = {
      ...mineTask("1", "Começou ontem", "today", {
        startAt: noon(addDays(today, -1)),
        dueAt: due,
      }),
      reason: "start",
    };
    const starts = {
      ...mineTask("2", "Começa em três dias", "next7", {
        startAt: noon(addDays(today, 3)),
        dueAt: due,
      }),
      reason: "start",
    };
    const dueToday = {
      ...mineTask("3", "Vence hoje", "today", { dueAt: noon(today) }),
      reason: "due",
    };
    const { api } = show("/minhas", {
      "GET /api/v1/views/mine": mineRoute([started, dueToday, starts] as never),
      "PATCH /api/v1/tasks/:id": (call: FakeCall) => ({
        ...started,
        ...(call.body as object),
      }),
    });
    const rowOf = async (title: string) =>
      (await screen.findByRole("link", { name: title })).closest(
        "li",
      ) as HTMLElement;
    const chipOf = (row: HTMLElement) =>
      row.querySelector("[data-tone]")?.textContent ?? "";

    expect(chipOf(await rowOf("Começou ontem"))).toMatch(/Started|Começou/);
    expect(chipOf(await rowOf("Começa em três dias"))).toMatch(/Starts|Começa/);
    expect(chipOf(await rowOf("Vence hoje"))).not.toMatch(/Start|Começ/);

    fireEvent.pointerDown(
      screen.getByRole("button", {
        name: /^(Actions for|Ações de) Começou ontem$/,
      }),
      { button: 0, ctrlKey: false },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: /Postpone to tomorrow|Adiar para amanhã/,
      }),
    );
    await waitFor(() =>
      expect(api.writes().map((call) => [call.path, call.body])).toEqual([
        ["/api/v1/tasks/1", { startAt: "tomorrow" }],
      ]),
    );
  });

  test("the scope switch is three links that keep the query string, the current one marked", async () => {
    show("/minhas?group=project", { "GET /api/v1/views/mine": mineRoute() });
    await screen.findByRole("link", { name: "Revisar contrato" });
    const scopes = screen.getByRole("navigation", { name: /^(Scope|Escopo)$/ });
    const links = within(scopes).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/minhas?group=project",
      "/minhas/hoje?group=project",
      "/minhas/proximos?group=project",
    ]);
    expect(links[0]).toHaveAttribute("aria-current", "page");
    expect(links[1]).not.toHaveAttribute("aria-current");
    // NOTE: grouped by project the dot says the Display differs from this page's default.
    expect(
      screen.getByRole("button", { name: /changed from default|alterad/i }),
    ).toHaveAttribute("data-modified", "true");
  });

  test("below sm the scope switch is one button named after the scope, whose menu holds the three links and hands the focus back", async () => {
    show("/minhas?group=project", {
      "GET /api/v1/views/mine": mineRoute(),
      "GET /api/v1/views/today": () => ({
        overdue: [],
        today: [],
        inProgress: [],
        counts: { overdue: 0, today: 0, todayTotal: 0, inProgress: 0 },
      }),
    });
    await screen.findByRole("link", { name: "Revisar contrato" });
    const scopes = screen.getByRole("navigation", { name: /^(Scope|Escopo)$/ });
    // NOTE: the tabs and the button take turns at `sm`, so the toolbar never runs past a phone.
    expect(within(scopes).getAllByRole("link")[0]?.parentElement).toHaveClass(
      "max-sm:hidden",
    );
    const trigger = within(scopes).getByRole("button", {
      name: /^(Scope: All my tasks|Escopo: Todas as minhas tarefas)$/,
    });
    expect(trigger).toHaveClass("sm:hidden");
    expect(trigger).toHaveTextContent(/^(All|Todas)$/);
    const open = (button: HTMLElement) =>
      act(() => {
        fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
        fireEvent.click(button);
      });

    open(trigger);
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.getAttribute("href"))).toEqual([
      "/minhas?group=project",
      "/minhas/hoje?group=project",
      "/minhas/proximos?group=project",
    ]);
    expect(items[0]).toHaveAttribute("aria-current", "page");
    expect(items[1]).not.toHaveAttribute("aria-current");
    act(() => {
      fireEvent.keyDown(items[0] as HTMLElement, { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(trigger).toHaveFocus();

    open(trigger);
    const today = await screen.findByRole("menuitem", {
      name: /^(Today|Hoje)$/,
    });
    act(() => {
      fireEvent.click(today);
    });
    await waitFor(() => expect(where()).toBe("/minhas/hoje?group=project"));
    // NOTE: Today is another page, with its own switch; the focus lands on its button.
    const next = await screen.findByRole("button", {
      name: /^(Scope: Today|Escopo: Hoje)$/,
    });
    await waitFor(() => expect(next).toHaveFocus());
  });

  // NOTE: fazer-ai/projects#220. The overdue bucket is inside Today, first, and Today's number is
  // `todayTotal`; In progress is its own section, on screen only while it holds a task (#290).
  test("Today lists the overdue tasks first inside Today, and the reason on each row, under the same toolbar; an empty In progress hides", async () => {
    show("/minhas/hoje", {
      "GET /api/v1/views/mine/today": () => ({
        overdue: [
          {
            ...makeTask({
              id: "1",
              title: "Relatório",
              dueAt: noon(addDays(today, -2)),
            }),
            reason: "due",
          },
        ],
        today: [
          {
            ...makeTask({
              id: "2",
              title: "Apresentação",
              startAt: noon(today),
            }),
            reason: "start",
          },
        ],
        inProgress: [],
        counts: { overdue: 1, today: 1, todayTotal: 2, inProgress: 0 },
        total: 2,
      }),
    });
    await screen.findByRole("link", { name: "Relatório" });
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual([expect.stringMatching(/^(Today|Hoje)/)]);
    const todayRegion = screen.getByRole("region", { name: /^(Today|Hoje)$/ });
    expect(
      within(todayRegion)
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text !== "Financeiro"),
    ).toEqual(["Relatório", "Apresentação"]);
    expect(todayRegion.querySelector("header")?.textContent).toMatch(/2/);
    await waitFor(() => expect(document.title).toMatch(/\(2\)/));
    const row = screen
      .getByRole("link", { name: "Apresentação" })
      .closest("li");
    expect(row?.querySelector('[data-tone="today"]')?.textContent).toMatch(
      /Starts|Começa/,
    );
    const scopes = screen.getByRole("navigation", { name: /^(Scope|Escopo)$/ });
    expect(
      within(scopes).getByRole("link", { current: "page" }),
    ).toHaveAttribute("href", "/minhas/hoje");
  });

  // NOTE: fazer-ai/projects#259. What waits on my review is a section of its own under the board
  // and part of Today's number; what I wait on is collapsed under it and in no number. The Today
  // section counts its two buckets, never `todayTotal`.
  // NOTE: the same two sections under every layout of the board (fazer-ai/projects#260): the list,
  // and the two that fill the page, where they take a strip under it.
  // NOTE: fazer-ai/projects#260, Codex r8 on #262. Today's search narrows the two review sections
  // with the board: what is on the page under a search is what the search found, in each of its
  // lists, and the number by a narrowed list counts that list. The page's own number (the title,
  // the sidebar) is Today's, whatever is typed.
  test("Today's search narrows the review sections too, asked of the API with the text, and their counts follow", async () => {
    const review = {
      id: "50",
      approver: {
        id: "1",
        handle: "gabriel",
        name: "Gabriel",
        kind: "HUMAN",
        ownerId: null,
        avatarUrl: null,
      },
      requestedBy: {
        id: "2",
        handle: "lucas",
        name: "Lucas",
        kind: "HUMAN",
        ownerId: null,
      },
      requestedAt: new Date(Date.now() - 60_000).toISOString(),
      note: null,
      onApprove: "complete" as const,
      approverToldToday: false,
      nudgeAvailableAt: null,
    };
    const waiting = [
      makeTask({ id: "3", title: "Contrato da obra", review } as Partial<Task>),
      makeTask({ id: "4", title: "Proposta", review } as Partial<Task>),
    ];
    const asked: Array<string | null> = [];
    const askedOfOthers: Array<string | null> = [];
    show("/minhas/hoje?q=contrato", {
      // NOTE: fazer-ai/projects#255. Narrowed by the search, the API counts 1 waiting on me; the
      // sidebar's unnarrowed read still says 2.
      "GET /api/v1/views/counts": (call) =>
        call.query.get("filter")
          ? { ...COUNTS, todayTotal: 1, awaitingReview: 1 }
          : { ...COUNTS, todayTotal: 2, awaitingReview: 2 },
      "GET /api/v1/views/mine/today": () => ({
        overdue: [],
        today: [],
        inProgress: [],
        counts: {
          overdue: 0,
          today: 0,
          todayTotal: 2,
          inProgress: 0,
          awaitingReview: 0,
          waiting: 0,
        },
        total: 0,
      }),
      "GET /api/v1/views/reviews": (call) => {
        if (call.query.get("waitingOn") !== "me") {
          askedOfOthers.push(call.query.get("filter"));
          return { data: [], total: 0, limit: 200, offset: 0 };
        }
        asked.push(call.query.get("filter"));
        const filter = JSON.parse(call.query.get("filter") ?? "null") as {
          field: string;
          op: string;
          value: string;
        } | null;
        const data = waiting.filter(
          (task) => !filter || task.title.toLowerCase().includes(filter.value),
        );
        return { data, total: data.length, limit: 200, offset: 0 };
      },
    });
    const mine = await screen.findByRole("region", {
      name: /^(Waiting on my review|Esperando minha revisão)$/,
    });
    const search = JSON.stringify({
      field: "text",
      op: "contains",
      value: "contrato",
    });
    expect(asked.at(-1)).toBe(search);
    await waitFor(() => expect(askedOfOthers.at(-1)).toBe(search));
    expect(askedOfOthers.every((filter) => filter === search)).toBe(true);
    expect(
      within(mine)
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text !== "Financeiro"),
    ).toEqual(["Contrato da obra"]);
    expect(
      mine.querySelector('header span[aria-hidden="true"]')?.textContent,
    ).toBe("1");
    expect(screen.queryByText("Proposta")).toBeNull();
    // NOTE: the title counts the searched page, as the list beside it does (#255).
    await waitFor(() => expect(document.title).toMatch(/\(1\) ·/));
  });

  // NOTE: fazer-ai/projects#1343 and #1348. Between the review lists the board keeps its fixed height
  // whatever it holds, so the No date list scrolls inside it instead of pushing the list below down.
  test("Today's Kanban and Gantt keep their fixed height between the review lists, empty, undated or dated", async () => {
    const inProgress = (tasks: Partial<Task>[]) => ({
      "GET /api/v1/views/mine/today": () => ({
        overdue: [],
        today: [],
        inProgress: tasks.map((over, index) => ({
          ...makeTask({
            id: String(index + 7),
            title: `Revisar contrato ${index}`,
            ...over,
          }),
          reason: "inProgress",
        })),
        counts: {
          overdue: 0,
          today: 0,
          todayTotal: 0,
          inProgress: tasks.length,
        },
        total: tasks.length,
      }),
      "GET /api/v1/views/reviews": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
    });
    const wrapperOf = (el: Element) =>
      el.closest("div.grow")?.className.split(" ") ?? [];
    const cases = [
      [
        "kanban",
        [],
        () => screen.findByText(/^(No open tasks|Nenhuma tarefa aberta)$/),
      ],
      [
        "gantt",
        [{}],
        () => screen.findByRole("region", { name: /^(No date|Sem data)$/ }),
      ],
      [
        "gantt",
        [{ startAt: noon(today), dueAt: noon(today) }],
        () =>
          screen.findByRole("region", {
            name: /^(Gantt chart|Gráfico de Gantt)$/,
          }),
      ],
    ] as const;
    for (const [layout, tasks, find] of cases) {
      show(`/minhas/hoje?layout=${layout}`, inProgress([...tasks]));
      const wrapper = wrapperOf(await find());
      expect(wrapper).toContain("h-80");
      expect(wrapper).not.toContain("min-h-80");
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#1343. Grouped by project the columns come from the tasks, so with none the
  // empty state stands alone, with no empty strip of columns over it.
  test("a Kanban whose grouping makes no column shows the empty state alone", async () => {
    show("/minhas/hoje?layout=kanban&group=project", {
      "GET /api/v1/views/mine/today": () => ({
        overdue: [],
        today: [],
        inProgress: [],
        counts: { overdue: 0, today: 0, todayTotal: 0, inProgress: 0 },
        total: 0,
      }),
    });
    expectEmptyState(
      await screen.findByText(/^(No open tasks|Nenhuma tarefa aberta)$/),
    );
    expect(document.querySelector("[data-board-columns]")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1343. Today's section stays on an empty list, with its New task row where it
  // always is, and the empty state comes after it.
  test("an empty Today list keeps the Today section first and says so after it", async () => {
    show("/minhas/hoje", {
      "GET /api/v1/views/mine/today": () => ({
        overdue: [],
        today: [],
        inProgress: [],
        counts: { overdue: 0, today: 0, todayTotal: 0, inProgress: 0 },
        total: 0,
      }),
    });
    const state = expectEmptyState(
      await screen.findByText(/^(No open tasks|Nenhuma tarefa aberta)$/),
    );
    const section = screen.getByRole("region", { name: /^(Today|Hoje)$/ });
    const row = within(section).getByRole("button", {
      name: /^(New task|Nova tarefa)$/,
    });
    expect(comesAfter(state, row)).toBe(true);
  });

  // NOTE: fazer-ai/projects#397. All starts with the same section as Today, narrowed by the same
  // search; what I wait on stays Today's.
  test("All lists what waits on my review first, above its groups, and not what I wait on", async () => {
    const { api } = show("/minhas?q=contr", {
      "GET /api/v1/views/mine": mineRoute(MINE),
      "GET /api/v1/views/reviews": (call) => ({
        data:
          call.query.get("waitingOn") === "me"
            ? [makeTask({ id: "30", title: "Contrato da Acme" })]
            : [makeTask({ id: "40", title: "Proposta" })],
        total: 1,
        limit: 200,
        offset: 0,
      }),
    });
    const mine = await screen.findByRole("region", {
      name: /^(Waiting on my review|Esperando minha revisão)$/,
    });
    expect(
      within(mine).getByRole("link", { name: "Contrato da Acme" }),
    ).toBeInTheDocument();
    expect(mine.querySelector("header svg.lucide-user-check")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    await screen.findByRole("link", { name: "Revisar contrato" });
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual([
      expect.stringMatching(/^(Waiting on my review|Esperando minha revisão)/),
      expect.stringMatching(/^(Today|Hoje)/),
      expect.stringMatching(/^(Next 7 days|Próximos 7 dias)/),
      expect.stringMatching(/^(No due date|Sem prazo)/),
    ]);
    expect(screen.queryByText("Proposta")).toBeNull();
    const reads = api.calls.filter(
      (call) => call.path === "/api/v1/views/reviews",
    );
    expect(reads.map((call) => call.query.get("waitingOn"))).toEqual(
      reads.map(() => "me"),
    );
    expect(JSON.parse(reads.at(-1)?.query.get("filter") ?? "null")).toEqual({
      field: "text",
      op: "contains",
      value: "contr",
    });
  });

  for (const layout of ["list", "kanban", "gantt"] as const) {
    test(`${layout}: Today lists what waits on my review first, above the board's groups, counted in the title and not in the Today section, and keeps what I wait on collapsed under the board`, async () => {
      const person = (id: string, name: string) => ({
        id,
        handle: name.toLowerCase(),
        name,
        kind: "HUMAN",
        ownerId: null,
        avatarUrl: null,
      });
      const review = (approver: string, requestedBy: string) => ({
        id: "50",
        approver: person(approver === "Gabriel" ? "1" : "2", approver),
        requestedBy: person(requestedBy === "Gabriel" ? "1" : "2", requestedBy),
        requestedAt: new Date(Date.now() - 60_000).toISOString(),
        note: null,
        onApprove: "complete" as const,
        approverToldToday: false,
        nudgeAvailableAt: null,
      });
      const page = (data: Task[]) => ({
        data,
        total: data.length,
        limit: 200,
        offset: 0,
      });
      show(`/minhas/hoje?layout=${layout}`, {
        "GET /api/v1/views/counts": () => ({
          ...COUNTS,
          todayTotal: 3,
          awaitingReview: 1,
          waitingOnOthers: 1,
        }),
        "GET /api/v1/views/mine/today": () => ({
          overdue: [],
          today: [
            {
              ...makeTask({ id: "1", title: "Relatório", dueAt: noon(today) }),
              reason: "due",
            },
            {
              ...makeTask({ id: "2", title: "Planilha", dueAt: noon(today) }),
              reason: "due",
            },
          ],
          inProgress: [],
          counts: {
            overdue: 0,
            today: 2,
            todayTotal: 3,
            inProgress: 0,
            awaitingReview: 1,
            waiting: 1,
          },
          total: 2,
        }),
        "GET /api/v1/views/reviews": (call) =>
          page(
            call.query.get("waitingOn") === "me"
              ? [
                  makeTask({
                    id: "3",
                    title: "Contrato",
                    review: review("Gabriel", "Lucas"),
                  } as Partial<Task>),
                ]
              : [
                  makeTask({
                    id: "4",
                    title: "Proposta",
                    review: review("Lucas", "Gabriel"),
                  } as Partial<Task>),
                ],
          ),
      });
      const mine = await screen.findByRole("region", {
        name: /^(Waiting on my review|Esperando minha revisão)$/,
      });
      expect(
        within(mine)
          .getAllByRole("link")
          .map((link) => link.textContent)
          .filter((text) => text !== "Financeiro"),
      ).toEqual(["Contrato"]);
      expect(
        mine.querySelector('header span[aria-hidden="true"]')?.textContent,
      ).toBe("1");
      // NOTE: the board lists its own two tasks, and neither of the tasks under review.
      await screen.findAllByText("Relatório");
      expect(screen.getAllByText("Planilha").length).toBeGreaterThan(0);
      expect(screen.getAllByText("Contrato")).toHaveLength(1);
      expect(screen.queryByText("Proposta")).toBeNull();
      await waitFor(() => expect(document.title).toMatch(/\(3\)/));

      const toggle = screen.getByRole("button", {
        name: /^(Waiting on others' review|Aguardando revisão de outros)/,
      });
      expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(toggle.textContent).toMatch(/1/);
      fireEvent.click(toggle);
      const others = screen.getByRole("region", {
        name: /^(Waiting on others' review|Aguardando revisão de outros)$/,
      });
      // NOTE: fazer-ai/projects#397. Each heading carries its icon, decorative, out of its name:
      // what waits on me the "under review" one of the sidebar and the rows, what I wait on an
      // hourglass.
      const mineIcon = mine.querySelector("header svg.lucide-user-check");
      expect(mineIcon).toHaveAttribute("aria-hidden", "true");
      const othersIcon = others.querySelector("header svg.lucide-hourglass");
      expect(othersIcon).toHaveAttribute("aria-hidden", "true");
      expect(mine.querySelectorAll("header svg")).toHaveLength(2);
      // NOTE: and it folds too, open to start with, its icon kept when folded.
      const mineToggle = within(mine).getByRole("button", {
        name: /^(Waiting on my review|Esperando minha revisão)/,
      });
      expect(mineToggle).toHaveAttribute("aria-expanded", "true");
      fireEvent.click(mineToggle);
      expect(mineToggle).toHaveAttribute("aria-expanded", "false");
      expect(within(mine).queryByRole("link", { name: "Contrato" })).toBeNull();
      expect(mine.querySelector("header svg.lucide-user-check")).not.toBeNull();
      fireEvent.click(mineToggle);
      expect(mineToggle).toHaveAttribute("aria-expanded", "true");
      // NOTE: and what waits on me comes before the board's first group, what I wait on after the
      // board, whatever the layout.
      const boardRow = screen.getAllByText("Relatório")[0] as Node;
      expect(
        mine.compareDocumentPosition(boardRow) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        others.compareDocumentPosition(boardRow) &
          Node.DOCUMENT_POSITION_PRECEDING,
      ).toBeTruthy();
      expect(
        within(others)
          .getAllByRole("link")
          .map((link) => link.textContent)
          .filter((text) => text !== "Financeiro"),
      ).toEqual(["Proposta"]);

      if (layout !== "list") return;
      expect(
        screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
      ).toEqual([
        expect.stringMatching(
          /^(Waiting on my review|Esperando minha revisão)/,
        ),
        expect.stringMatching(/^(Today|Hoje)/),
        expect.stringMatching(
          /^(Waiting on others' review|Aguardando revisão de outros)/,
        ),
      ]);
      const todayRegion = screen.getByRole("region", {
        name: /^(Today|Hoje)$/,
      });
      expect(todayRegion.querySelector("header")?.textContent).toMatch(/2/);
      expect(todayRegion.querySelector("header")?.textContent).not.toMatch(/3/);
    });
  }

  test("past midnight, a reread moves every scope to the new day: Today's date, the days of Next 7 days and All's due groups", async () => {
    try {
      setSystemTime(new Date("2026-10-14T23:59:00-03:00"));
      const now = () => todayIn(TZ);
      const task = makeTask({
        id: "1",
        title: "Pagar o DAS",
        dueAt: zonedIso("2026-10-14", "12:00", TZ),
      });
      const routes = {
        "GET /api/v1/views/mine/today": () => ({
          overdue: now() === "2026-10-14" ? [] : [{ ...task, reason: "due" }],
          today: now() === "2026-10-14" ? [{ ...task, reason: "due" }] : [],
          inProgress: [],
          counts: {
            overdue: now() === "2026-10-14" ? 0 : 1,
            today: now() === "2026-10-14" ? 1 : 0,
            todayTotal: 1,
            inProgress: 0,
          },
          total: 1,
        }),
        "GET /api/v1/views/mine/upcoming": () => ({
          days: Array.from({ length: 7 }, (_, i) => ({
            date: addDays(now(), i + 1),
            tasks: [],
          })),
          total: 0,
        }),
        "GET /api/v1/views/mine": () => {
          return {
            data: [{ ...task, due: "today", overdue: now() !== "2026-10-14" }],
            total: 1,
            limit: 200,
            offset: 0,
            groups: {
              today: 1,
              next7: 0,
              later: 0,
              noDate: 0,
            },
            meta: { resolved: {}, tz: TZ },
          };
        },
      };
      const midnight = async () => {
        setSystemTime(new Date("2026-10-15T00:01:00-03:00"));
        await act(async () => {
          await invalidateLive?.();
        });
      };

      const { router } = show("/minhas/hoje", routes);
      await screen.findByRole("link", { name: "Pagar o DAS" });
      const date = () =>
        screen.getByRole("heading", { level: 1 }).nextElementSibling
          ?.textContent;
      expect(date()).toMatch(/\b14\b/);
      await midnight();
      await waitFor(() => expect(date()).toMatch(/\b15\b/));
      // NOTE: overdue now, still in Today (fazer-ai/projects#220), with its date in red.
      const overdueIn = (region: HTMLElement) =>
        within(region)
          .getByRole("link", { name: "Pagar o DAS" })
          .closest("li")
          ?.querySelector('[data-tone="overdue"]');
      await waitFor(() =>
        expect(
          overdueIn(screen.getByRole("region", { name: /^(Today|Hoje)$/ })),
        ).not.toBeNull(),
      );

      setSystemTime(new Date("2026-10-14T23:59:00-03:00"));
      await act(async () => {
        await router.navigate("/minhas/proximos");
      });
      const first = () =>
        screen.getAllByRole("heading", { level: 3 })[0]?.textContent;
      await waitFor(() => expect(first()).toMatch(/^(Tomorrow|Amanhã) · .*15/));
      await midnight();
      await waitFor(() => expect(first()).toMatch(/^(Tomorrow|Amanhã) · .*16/));

      setSystemTime(new Date("2026-10-14T23:59:00-03:00"));
      await act(async () => {
        await router.navigate("/minhas");
      });
      await waitFor(() =>
        expect(
          within(
            screen.getByRole("region", { name: /^(Today|Hoje)$/ }),
          ).getByRole("link", { name: "Pagar o DAS" }),
        ).toBeInTheDocument(),
      );
      await midnight();
      await waitFor(() =>
        expect(
          overdueIn(screen.getByRole("region", { name: /^(Today|Hoje)$/ })),
        ).not.toBeNull(),
      );
    } finally {
      setSystemTime();
    }
  });

  test("the old addresses, and /today and /upcoming, open the scope they became, query string included", async () => {
    const routes = {
      "GET /api/v1/views/mine": mineRoute(),
      "GET /api/v1/views/mine/today": () => ({
        overdue: [],
        today: [],
        inProgress: [],
        counts: { overdue: 0, today: 0, todayTotal: 0, inProgress: 0 },
      }),
      "GET /api/v1/views/mine/upcoming": () => ({ days: [], total: 0 }),
    };
    show("/", routes);
    await waitFor(() => expect(where()).toBe("/minhas/hoje"));
    cleanup();
    restore?.();
    show("/proximas?layout=list", routes);
    await waitFor(() => expect(where()).toBe("/minhas/proximos?layout=list"));
    cleanup();
    restore?.();
    // NOTE: never pages of their own, but promised by the issue: an English address still lands.
    show("/today?group=project", routes);
    await waitFor(() => expect(where()).toBe("/minhas/hoje?group=project"));
    cleanup();
    restore?.();
    show("/upcoming?q=ana", routes);
    await waitFor(() => expect(where()).toBe("/minhas/proximos?q=ana"));
    await act(async () => {});
  });

  describe("the ghost rows of All", () => {
    const STATUS = {
      id: "4",
      name: "Em progresso",
      category: "IN_PROGRESS",
      color: null,
      sortOrder: 1024,
      isDefault: false,
      externalId: null,
    };
    // NOTE: a server that keeps what is created and gives it back through the view, with the due
    // group the real one would give (`today` and `tomorrow` are the only dates a ghost row sends).
    function stateful(gate?: Promise<void>, initial = MINE) {
      let list = [...initial].map((t) => ({
        ...t,
        project: { id: "8", title: "Operação", kind: "STANDARD" },
        projectId: "8",
      }));
      const created: unknown[] = [];
      return {
        created,
        routes: {
          "GET /api/v1/statuses": () => ({ data: [STATUS] }),
          "GET /api/v1/views/mine": () => ({
            data: list,
            total: list.length,
            limit: 200,
            offset: 0,
            groups: Object.fromEntries(
              (["today", "next7", "later", "noDate"] as const).map((due) => [
                due,
                list.filter((t) => t.due === due).length,
              ]),
            ),
            meta: { resolved: {}, tz: TZ },
          }),
          "POST /api/v1/tasks": async (call: FakeCall) => {
            if (gate) await gate;
            const body = call.body as Record<string, unknown>;
            created.push(body);
            const due: Due =
              body.dueAt === "today"
                ? "today"
                : body.dueAt === "tomorrow"
                  ? "next7"
                  : "noDate";
            const project = body.projectId
              ? {
                  id: String(body.projectId),
                  title: "Operação",
                  kind: "STANDARD",
                }
              : { id: "1", title: "Pessoal", kind: "PERSONAL" };
            const task = {
              ...mineTask(
                String(100 + created.length),
                String(body.title),
                due,
              ),
              project,
              projectId: project.id,
            };
            list = [...list, task];
            return { status: 201, body: task };
          },
        },
      };
    }

    const ghost = (region: HTMLElement) =>
      within(region).queryByRole("button", {
        name: /^(New task|Nova tarefa)$/,
      });

    async function createIn(regionName: RegExp, title: string) {
      const region = screen.getByRole("region", { name: regionName });
      const button = ghost(region);
      if (!button) throw new Error(`no ghost row in ${regionName}`);
      fireEvent.click(button);
      const input = within(region).getByRole("textbox");
      fireEvent.change(input, { target: { value: title } });
      fireEvent.submit(input.closest("form") as HTMLFormElement);
      await waitFor(() =>
        expect(
          within(screen.getByRole("region", { name: regionName })).getByRole(
            "link",
            { name: title },
          ),
        ).toBeInTheDocument(),
      );
    }

    test("by due: Today creates due today and Next 7 days due tomorrow, No due date with none, all assigned to me in the personal project; there is no Overdue group", async () => {
      const server = stateful();
      show("/minhas", server.routes);
      await screen.findByRole("link", { name: "Revisar contrato" });
      expect(
        screen.queryByRole("region", { name: /^(Overdue|Atrasadas)$/ }),
      ).toBeNull();
      await createIn(/^(Today|Hoje)$/, "Ligar para a Ana");
      await createIn(/^(Next 7 days|Próximos 7 dias)$/, "Mandar a proposta");
      await createIn(/^(No due date|Sem prazo)$/, "Ler o contrato");
      expect(server.created).toEqual([
        { title: "Ligar para a Ana", assigneeIds: ["1"], dueAt: "today" },
        { title: "Mandar a proposta", assigneeIds: ["1"], dueAt: "tomorrow" },
        { title: "Ler o contrato", assigneeIds: ["1"] },
      ]);
    });

    test("by project, priority and status: the row's field goes along", async () => {
      const server = stateful();
      show("/minhas?group=project", server.routes);
      await screen.findByRole("link", { name: "Revisar contrato" });
      await createIn(/^Operação$/, "No projeto");
      cleanup();
      restore?.();
      show("/minhas?group=priority", server.routes);
      await screen.findByRole("link", { name: "Revisar contrato" });
      await createIn(/^(No priority|Sem prioridade)$/, "Sem prioridade");
      cleanup();
      restore?.();
      const withStatus = {
        ...server.routes,
        "GET /api/v1/views/mine": () => {
          const page = server.routes["GET /api/v1/views/mine"]();
          return {
            ...page,
            data: page.data.map((t) => ({
              ...t,
              statusId: "4",
              status: {
                id: "4",
                name: "Em progresso",
                category: "IN_PROGRESS" as const,
                color: null,
              },
            })),
          };
        },
      };
      show("/minhas?group=status", withStatus);
      await screen.findByRole("link", { name: "Revisar contrato" });
      await createIn(/^Em progresso$/, "Em andamento");
      expect(server.created).toEqual([
        { title: "No projeto", assigneeIds: ["1"], projectId: "8" },
        { title: "Sem prioridade", assigneeIds: ["1"], priority: 0 },
        { title: "Em andamento", assigneeIds: ["1"], statusId: "4" },
      ]);
    });

    test("with no grouping, the list's ghost row creates a plain task of mine in the personal project", async () => {
      const server = stateful();
      show("/minhas?group=none", server.routes);
      await screen.findByRole("link", { name: "Revisar contrato" });
      // NOTE: flat, the list has one ghost row, at its end.
      const buttons = screen.getAllByRole("button", {
        name: /^(New task|Nova tarefa)$/,
      });
      expect(buttons).toHaveLength(1);
      fireEvent.click(buttons[0] as HTMLElement);
      const input = screen.getByRole("textbox", {
        name: /^(New task|Nova tarefa)$/,
      });
      fireEvent.change(input, { target: { value: "Solta" } });
      fireEvent.submit(input.closest("form") as HTMLFormElement);
      await waitFor(() =>
        expect(screen.getByRole("link", { name: "Solta" })).toBeInTheDocument(),
      );
      expect(server.created).toEqual([{ title: "Solta", assigneeIds: ["1"] }]);
    });

    // NOTE: fazer-ai/projects#290: only Today is the place to add a first task when the list has
    // none there; an empty Next 7 days or No due date says nothing and hides, as Later does.
    test("by due, Today stays on screen empty, with a zero and its ghost row; Next 7 days, No due date and Later hide when empty", async () => {
      const server = stateful(undefined, [
        mineTask("7", "Renovar o seguro", "later", {
          dueAt: noon(addDays(today, 20)),
        }),
      ]);
      show("/minhas", server.routes);
      await screen.findByRole("link", { name: "Renovar o seguro" });
      const todayRegion = screen.getByRole("region", {
        name: /^(Today|Hoje)$/,
      });
      expect(within(todayRegion).queryAllByRole("link")).toHaveLength(0);
      expect(todayRegion.querySelector("header")?.textContent).toMatch(/0/);
      expect(ghost(todayRegion)).not.toBeNull();
      for (const name of [
        /^(Next 7 days|Próximos 7 dias)$/,
        /^(No due date|Sem prazo)$/,
      ]) {
        expect(screen.queryByRole("region", { name })).toBeNull();
      }
      // NOTE: Later shows with its task and offers no ghost row; empty, it hides (see above).
      expect(
        ghost(screen.getByRole("region", { name: /^(Later|Depois)$/ })),
      ).toBeNull();
      await createIn(/^(Today|Hoje)$/, "Primeira de hoje");
      expect(server.created).toEqual([
        { title: "Primeira de hoje", assigneeIds: ["1"], dueAt: "today" },
      ]);
    });

    test("by due, a list with no task at all still shows Today, alone, with its ghost row", async () => {
      const server = stateful(undefined, []);
      show("/minhas", server.routes);
      const todayRegion = await screen.findByRole("region", {
        name: /^(Today|Hoje)$/,
      });
      expect(
        screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
      ).toEqual([expect.stringMatching(/^(Today|Hoje)/)]);
      expect(ghost(todayRegion)).not.toBeNull();
      await createIn(/^(Today|Hoje)$/, "Primeira");
      expect(server.created).toEqual([
        { title: "Primeira", assigneeIds: ["1"], dueAt: "today" },
      ]);
    });

    test("other groupings keep hiding an empty group", async () => {
      const server = stateful();
      show("/minhas?group=priority", server.routes);
      await screen.findByRole("link", { name: "Revisar contrato" });
      expect(
        screen.queryByRole("region", { name: /^(Urgent|Urgente)$/ }),
      ).toBeNull();
    });

    test("one draft for the page: while it is being created, the other ghost rows wait", async () => {
      const gate = deferred<void>();
      const server = stateful(gate.promise);
      show("/minhas", server.routes);
      await screen.findByRole("link", { name: "Revisar contrato" });
      const today = screen.getByRole("region", { name: /^(Today|Hoje)$/ });
      fireEvent.click(ghost(today) as HTMLElement);
      const input = within(today).getByRole("textbox");
      fireEvent.change(input, { target: { value: "Em envio" } });
      fireEvent.submit(input.closest("form") as HTMLFormElement);
      await waitFor(() =>
        expect(
          ghost(
            screen.getByRole("region", { name: /^(No due date|Sem prazo)$/ }),
          ),
        ).toHaveAttribute("aria-disabled", "true"),
      );
      await act(async () => gate.resolve());
      await waitFor(() =>
        expect(
          screen.getByRole("link", { name: "Em envio" }),
        ).toBeInTheDocument(),
      );
      expect(server.created).toHaveLength(1);
    });

    test("a draft whose group is gone moves to a group that offers a ghost row", async () => {
      const server = stateful();
      const { router } = show("/minhas?group=project", server.routes);
      await screen.findByRole("link", { name: "Revisar contrato" });
      const ops = screen.getByRole("region", { name: /^Operação$/ });
      fireEvent.click(ghost(ops) as HTMLElement);
      fireEvent.change(within(ops).getByRole("textbox"), {
        target: { value: "Rascunho" },
      });
      // NOTE: back to the date grouping, as a board (named in the URL: since fazer-ai/projects#737
      // the Kanban opens by status): the first column with a task that offers a ghost row is Today
      // (there is no Overdue column any more, fazer-ai/projects#220).
      await act(async () => {
        await router.navigate("/minhas?layout=kanban&group=due");
      });
      const todayColumn = await screen.findByRole("region", {
        name: /^(Today|Hoje)$/,
      });
      expect(within(todayColumn).getByRole("textbox")).toHaveValue("Rascunho");
      expect(screen.getAllByRole("textbox")).toHaveLength(1);
    });
  });
});

// NOTE: fazer-ai/projects#49, the verifier on #161. In All nothing filters by date, so a task this tab
// rolls is still listed by the reread right after. When a later read leaves it out (another client
// reassigned it), the row has to go on that same read, not on a live round that may never come.
// Since fazer-ai/projects#256 a rolled task the view lists again is an ordinary row, so the read
// that leaves it out is all it takes: no read of the task on its own, and nothing kept.
describe("All: a row this tab rolled goes on the read that leaves its task out", () => {
  test("rolled here, reassigned elsewhere: the row goes on the reread that leaves the task out", async () => {
    const recurring = mineTask("9", "Pagar o aluguel", "today", {
      dueAt: noon(today),
      assignees: [
        {
          id: "1",
          handle: "gabriel",
          name: "Gabriel",
          kind: "HUMAN",
          avatarUrl: null,
        },
      ],
      createdById: "2",
      createdBy: { id: "2", handle: "bia", kind: "HUMAN", avatarUrl: null },
      recurrence: {
        rrule: "FREQ=DAILY;INTERVAL=30",
        shorthand: "every:30d",
      } as Task["recurrence"],
    } as Partial<Task>);
    const rolled = {
      ...recurring,
      due: "later" as Due,
      dueAt: noon(addDays(today, 30)),
      updatedAt: "2026-09-02T12:00:00.000Z",
    };
    const server: {
      listed: Task & { due: Due; overdue: boolean };
      gone: boolean;
      task: Task;
    } = {
      listed: recurring,
      gone: false,
      task: rolled,
    };
    const { api } = show("/minhas", {
      "GET /api/v1/views/mine": () =>
        mineRoute(server.gone ? [] : [server.listed])(),
      "POST /api/v1/tasks/:id/complete": () => {
        server.listed = rolled;
        return {
          task: rolled,
          rolled: { previousDueAt: recurring.dueAt, nextDueAt: rolled.dueAt },
        };
      },
      "GET /api/v1/agents": () => ({ data: [] }),
      "GET /api/v1/tasks/:id": () => server.task,
    });
    const link = await screen.findByRole("link", { name: "Pagar o aluguel" });
    await act(async () =>
      fireEvent.click(
        within(link.closest("li") as HTMLElement).getByRole("checkbox"),
      ),
    );
    await waitFor(() =>
      expect(
        api.calls.filter((c) => c.path === "/api/v1/views/mine").length,
      ).toBeGreaterThan(1),
    );
    await act(async () => {});

    // NOTE: another client reassigns it; the live reread no longer lists it.
    server.gone = true;
    server.task = {
      ...rolled,
      assignees: [
        {
          id: "3",
          handle: "caio",
          name: "Caio",
          kind: "HUMAN",
          avatarUrl: null,
        },
      ],
      updatedAt: "2026-09-03T12:00:00.000Z",
    } as Task;
    await act(async () => {
      await invalidateLive?.();
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Pagar o aluguel" }),
      ).toBeNull(),
    );
    expect(document.querySelector("li[data-kept]")).toBeNull();
    // NOTE: and nothing reads the task on its own behind the list: no live round asks for it.
    await act(async () => {
      await invalidateLive?.();
    });
    await act(async () => {});
    expect(
      api.calls.filter(
        (c) => c.path === "/api/v1/tasks/9" && c.method === "GET",
      ),
    ).toHaveLength(0);
    expect(screen.queryByRole("link", { name: "Pagar o aluguel" })).toBeNull();
  });
});

// NOTE: fazer-ai/projects#223. My tasks' `noDate` group holds a task that starts after the window
// ("Começa dd/mm" on its row), so it is named for the due date it lacks; the Gantt's list of tasks
// with neither date keeps "Sem data". Each language is rendered from its real catalogue.
describe("the noDate group is named for the due date it lacks", () => {
  const original = i18n.language;
  afterEach(async () => {
    await i18n.changeLanguage(original);
  });

  for (const [lng, name, gantt] of [
    ["pt-BR", "Sem prazo", "Sem data"],
    ["en", "No due date", "No date"],
  ] as const) {
    test(`${lng}: the group reads "${name}", and the Gantt's dateless list still reads "${gantt}"`, async () => {
      await i18n.changeLanguage(lng);
      show("/minhas", { "GET /api/v1/views/mine": mineRoute() });
      await screen.findByRole("link", { name: "Só com início" });

      const group = screen.getByRole("region", { name });
      expect(
        within(group).getByRole("heading", { level: 3 }).textContent,
      ).toStartWith(name);
      expect(
        within(group).getByRole("link", { name: "Só com início" }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: gantt })).toBeNull();

      const t = i18n.getFixedT(lng);
      expect(t("board.gantt.unscheduled")).toBe(gantt);
      expect(t("board.gantt.unscheduledCount", { count: 3 })).toBe(
        `${gantt} (3)`,
      );
    });
  }
});

describe("Next 7 days with nothing in it (fazer-ai/projects#1343)", () => {
  const routes = {
    "GET /api/v1/views/mine/upcoming": () => ({
      days: Array.from({ length: 7 }, (_, i) => ({
        date: addDays(todayIn(TZ), i + 1),
        tasks: [],
      })),
      total: 0,
    }),
    "GET /api/v1/views/reviews": () => ({
      data: [],
      total: 0,
      limit: 200,
      offset: 0,
    }),
  };
  const days = () =>
    screen
      .queryAllByRole("region")
      .filter((region) => region.hasAttribute("data-drop-region"));
  const nothingOpen = /^(A clear week ahead|Nada nos próximos 7 dias)$/;

  test("the list is its seven days, each with its New task row, and no empty state", async () => {
    show("/minhas/proximos", routes);
    await waitFor(() => expect(days()).toHaveLength(7));
    for (const day of days()) {
      expect(
        within(day).getByText(/^(no tasks|nenhuma tarefa)$/),
      ).toBeInTheDocument();
      expect(
        within(day).getByRole("button", { name: /New task|Nova tarefa/ }),
      ).toBeInTheDocument();
    }
    expect(screen.queryByText(nothingOpen)).toBeNull();
  });

  test("a search that matched nothing answers above the days, with its way out, and clearing it leaves only the days", async () => {
    show("/minhas/proximos?q=zzz", routes);
    const title = await screen.findByText(
      /^(No task matches|Nenhuma tarefa encontrada)$/,
    );
    const state = expectEmptyState(title);
    expect(days()).toHaveLength(7);
    expect(comesAfter(days()[0] as HTMLElement, state)).toBe(true);
    fireEvent.click(
      within(state).getByRole("button", {
        name: /^(Clear filters|Limpar filtros)$/,
      }),
    );
    await waitFor(() => expect(state).not.toBeInTheDocument());
    expect(days()).toHaveLength(7);
  });

  test("the Kanban by day keeps its empty state under the seven columns", async () => {
    show("/minhas/proximos?layout=kanban&group=day", routes);
    const title = await screen.findByText(nothingOpen);
    const state = expectEmptyState(title);
    expect(days()).toHaveLength(7);
    expect(comesAfter(state, days()[6] as HTMLElement)).toBe(true);
  });

  // NOTE: by day a card moves only within its own column, so an empty one does not offer itself as a
  // place to drop.
  test("the Kanban by day shows no place to drop in its empty columns while a card is held", async () => {
    show("/minhas/proximos?layout=kanban&group=day&sort=manual", {
      ...routes,
      "GET /api/v1/views/mine/upcoming": () => ({
        days: Array.from({ length: 7 }, (_, i) => ({
          date: addDays(todayIn(TZ), i + 1),
          tasks:
            i === 0 ? [makeTask({ id: "5", title: "Pagar o aluguel" })] : [],
        })),
        total: 1,
      }),
    });
    const handle = await screen.findByRole("button", {
      name: /^(Move|Mover) Pagar o aluguel$/,
    });
    const lists = (cls: string) =>
      days().filter((day) =>
        day.querySelector("ul")?.className.split(" ").includes(cls),
      ).length;
    expect(lists("hidden")).toBe(6);
    handle.focus();
    fireEvent.keyDown(handle, { code: "Space", key: " " });
    await waitFor(() => expect(handle).toHaveAttribute("aria-pressed", "true"));
    expect(lists("border-dashed")).toBe(0);
    expect(lists("invisible")).toBe(6);
    fireEvent.keyDown(document, { code: "Escape", key: "Escape" });
    await waitFor(() =>
      expect(handle).not.toHaveAttribute("aria-pressed", "true"),
    );
  });
});

describe("a tab title beside a searched list (fazer-ai/projects#255)", () => {
  // NOTE: fazer-ai/projects#255. Each tab title counts the list the board's search narrowed, with the
  // API's count of that view under the same search, never the view's total beside a shorter list.
  for (const [path, view, scope] of [
    ["/minhas", "mine", "My tasks|Minhas tarefas"],
    ["/minhas/hoje", "todayTotal", "Today|Hoje"],
    ["/minhas/proximos", "upcoming", "Next 7 days|Próximos 7 dias"],
  ] as const) {
    test(`${view}: the tab title follows the board's search, read from the API with it`, async () => {
      const asked: Array<string | null> = [];
      const { router } = show(`${path}?q=contrato`, {
        "GET /api/v1/views/counts": (call) => {
          asked.push(call.query.get("filter"));
          return call.query.get("filter")
            ? { ...COUNTS, [view]: 0 }
            : { ...COUNTS, [view]: 7 };
        },
        "GET /api/v1/views/mine": mineRoute([]),
        "GET /api/v1/views/mine/today": () => ({
          overdue: [],
          today: [],
          inProgress: [],
          awaitingReview: [],
          waiting: [],
          counts: {
            overdue: 0,
            today: 0,
            todayTotal: 0,
            inProgress: 0,
            awaitingReview: 0,
            waiting: 0,
          },
          total: 0,
        }),
        "GET /api/v1/views/mine/upcoming": () => ({ days: [], total: 0 }),
        "GET /api/v1/views/reviews": () => ({
          data: [],
          total: 0,
          limit: 200,
          offset: 0,
        }),
      });
      const title = new RegExp(`^(${scope}) \\(0\\) ·`);
      await waitFor(() => expect(document.title).toMatch(title));
      expect(asked).toContain(
        JSON.stringify({ field: "text", op: "contains", value: "contrato" }),
      );
      // NOTE: clearing the search gives the view's total back.
      await act(async () => {
        await router.navigate(path);
      });
      await waitFor(() =>
        expect(document.title).toMatch(new RegExp(`^(${scope}) \\(7\\) ·`)),
      );
    });
  }

  test("a new search whose count could not be read drops the last search's number rather than keep it", async () => {
    const { router } = show("/minhas?q=contrato", {
      "GET /api/v1/views/counts": (call) => {
        const filter = call.query.get("filter");
        if (!filter) return { ...COUNTS, mine: 7 };
        return filter.includes("contrato")
          ? { ...COUNTS, mine: 3 }
          : reply(500, { error: "boom" });
      },
      "GET /api/v1/views/mine": mineRoute([]),
    });
    await waitFor(() =>
      expect(document.title).toMatch(/^(My tasks|Minhas tarefas) \(3\) ·/),
    );
    await act(async () => {
      await router.navigate("/minhas?q=nada");
    });
    // NOTE: neither 3 (another search's) nor 7 (the total beside a searched list).
    await waitFor(() =>
      expect(document.title).toMatch(/^(My tasks|Minhas tarefas) ·/),
    );
  });
});
