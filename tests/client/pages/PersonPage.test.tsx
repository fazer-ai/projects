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
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";
import { holdMidday, MIDDAY } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

holdMidday();

// NOTE: The real English catalogue, whatever another file registered: the page is asserted by its
// translated text.
await stubModule("react-i18next", reactI18nextMock());

const { addDays, todayIn, zonedIso } = await import("@/client/lib/taskDates");

const { ToastProvider } = await import("@/client/components/Toast");
const { MeContext } = await import("@/client/contexts/MeContext");
const { SavedViewsProvider } = await import(
  "@/client/contexts/SavedViewsContext"
);
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { PERSON_ROUTE_PATHS, PERSON_SCOPES } = await import(
  "@/client/lib/personPage"
);
const { PersonPage } = await import("@/client/pages/PersonPage");
const { ProjectTreeProvider } = await import(
  "@/client/contexts/ProjectTreeContext"
);
const { useTasksLive } = await import("@/client/contexts/TasksLiveContext");
const { UNPACED } = await import("../utils/livePace");
const { offerCommentsCount, resetCommentCountsForTests } = await import(
  "@/client/lib/commentCounts"
);
const { tick: partsTick } = await import("@/client/lib/taskParts");

// NOTE: the live views' reread, what a change made elsewhere triggers.
let invalidateLive: (() => Promise<void>) | null = null;
function CaptureInvalidate() {
  invalidateLive = useTasksLive().invalidate;
  return null;
}

// NOTE: A person's page (fazer-ai/projects#248): My tasks' scopes over somebody else's tasks, plus
// what they finished. Everything on it is what the API answered: the lists, the numbers on the tabs
// and who the person is. The fake server below answers as the API does for a reader who sees part
// of the person's tasks; what it does not send is not on the page.

const TZ = "America/Sao_Paulo";
const today = todayIn(TZ, MIDDAY);
const noon = (date: string) => zonedIso(date, "12:00", TZ);

const BIA = {
  id: "8",
  handle: "bia",
  name: "Bia Souza",
  kind: "HUMAN",
  timezone: "Europe/Lisbon",
  avatarUrl: null,
  owner: null,
};
const BOT = {
  id: "9",
  handle: "bia-bot",
  name: "Bot da Bia",
  kind: "AGENT",
  timezone: TZ,
  avatarUrl: null,
  owner: { id: "8", handle: "bia", name: "Bia Souza", avatarUrl: null },
};
const COUNTS = {
  overdue: 1,
  today: 1,
  todayTotal: 2,
  upcoming: 1,
  all: 4,
  completed: 2,
};
const WITH_AGENTS = { ...COUNTS, today: 2, todayTotal: 3, all: 5 };

const LATE = {
  ...makeTask({
    id: "1",
    title: "Revisar contrato",
    dueAt: noon(addDays(today, -2)),
  }),
  reason: "due",
};
const DUE = {
  ...makeTask({ id: "2", title: "Fechar a folha", dueAt: noon(today) }),
  reason: "due",
};
const BOT_TASK = {
  ...makeTask({ id: "6", title: "Conciliar extrato", dueAt: noon(today) }),
  reason: "due",
};
const NEXT = {
  ...makeTask({
    id: "3",
    title: "Página de preços",
    dueAt: noon(addDays(today, 1)),
  }),
  reason: "due",
};
const UNDATED = makeTask({ id: "4", title: "Renovar a CNH" });
// NOTE: Completed's rows carry when each was delivered (fazer-ai/projects#253); for a task closed for
// good that is its `doneAt`, and there is no completion of a roll to name.
const delivered = (task: ReturnType<typeof makeTask>) => ({
  ...task,
  completedAt: task.doneAt as string,
  completionId: null,
});
const DONE_NEW = delivered(
  makeTask({
    id: "11",
    title: "Enviar proposta",
    isOpen: false,
    doneAt: zonedIso(today, "10:00", TZ),
  }),
);
const DONE_OLD = delivered(
  makeTask({
    id: "12",
    title: "Emitir nota",
    isOpen: false,
    doneAt: zonedIso(addDays(today, -3), "09:00", TZ),
  }),
);

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function Where() {
  const location = useLocation();
  return (
    <output data-testid="where">{`${location.pathname}${location.search}`}</output>
  );
}

const withAgents = (call: FakeCall) => call.query.get("agents") === "true";

function personRoutes(): Parameters<typeof installFakeApi>[0] {
  const known = (call: FakeCall) =>
    ({
      bia: BIA,
      "bia-bot": BOT,
      gabriel: { ...BIA, id: "1", handle: "gabriel", name: "Gabriel" },
    })[call.path.split("/")[4] ?? ""];
  const or404 = (answer: (call: FakeCall) => unknown) => (call: FakeCall) =>
    known(call) ? answer(call) : reply(404, { error: "Person not found" });
  return {
    "GET /api/v1/people/:handle/tasks/counts": or404((call) => {
      const person = known(call) as typeof BIA;
      const agents = withAgents(call) && person.kind === "HUMAN";
      return {
        person,
        includeAgents: agents,
        assigneeIds: agents ? [person.id, "9"] : [person.id],
        counts: agents ? WITH_AGENTS : COUNTS,
      };
    }),
    "GET /api/v1/people/:handle/tasks/today": or404((call) => {
      const due = withAgents(call) ? [DUE, BOT_TASK] : [DUE];
      const first = call.query.get("offset") === "0";
      return {
        overdue: first ? [LATE] : [],
        today: first ? due : [],
        inProgress: [],
        counts: {
          overdue: 1,
          today: due.length,
          todayTotal: 1 + due.length,
          inProgress: 0,
        },
        order: first ? [LATE, ...due].map((task) => task.id) : [],
        total: 1 + due.length,
        limit: 200,
        offset: Number(call.query.get("offset") ?? 0),
      };
    }),
    "GET /api/v1/people/:handle/tasks/upcoming": or404((call) => {
      const first = call.query.get("offset") === "0";
      return {
        days: Array.from({ length: 7 }, (_, index) => ({
          date: addDays(today, index + 1),
          tasks: index === 0 && first ? [NEXT] : [],
        })),
        total: 1,
        order: first ? [NEXT.id] : [],
        limit: 200,
        offset: Number(call.query.get("offset") ?? 0),
      };
    }),
    "GET /api/v1/people/:handle/tasks/completed": or404(() => ({
      data: [DONE_NEW, DONE_OLD],
      total: 2,
      limit: 200,
      offset: 0,
      meta: { resolved: {}, tz: TZ },
    })),
    "GET /api/v1/people/:handle/tasks": or404((call) => {
      const first = call.query.get("offset") === "0";
      const data = [
        { ...LATE, due: "today", overdue: true },
        { ...DUE, due: "today", overdue: false },
        { ...NEXT, due: "next7", overdue: false },
        { ...UNDATED, due: "noDate", overdue: false, reason: null },
      ];
      return {
        data: first ? data : [],
        total: data.length,
        limit: 200,
        offset: Number(call.query.get("offset") ?? 0),
        groups: { today: 2, next7: 1, later: 0, noDate: 1 },
        meta: { resolved: {}, tz: TZ },
      };
    }),
  };
}

const wrapPage = (node: ReactNode) => (
  <ToastProvider>
    <TooltipPrimitive.Provider>
      <MeContext.Provider
        value={{
          me: { user: { id: "1", handle: "gabriel", timezone: TZ } } as never,
          timezone: TZ,
          refresh: async () => {},
        }}
      >
        {/* NOTE: a 429 holds every reread until the limiter's window resets
            (fazer-ai/projects#288); here a moment, so the reread after one runs in the test. */}
        <TasksLiveProvider
          enabled
          socket={null}
          pace={{ ...UNPACED, rateLimitedMs: 200 }}
        >
          <SavedViewsProvider>
            <ProjectTreeProvider>
              {node}
              <Where />
              <CaptureInvalidate />
            </ProjectTreeProvider>
          </SavedViewsProvider>
        </TasksLiveProvider>
      </MeContext.Provider>
    </TooltipPrimitive.Provider>
  </ToastProvider>
);

function show(
  entry: string,
  routes: Parameters<typeof installFakeApi>[0] = {},
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/statuses": () => ({ data: [] }),
    "GET /api/v1/saved-views": () => ({ data: [] }),
    "GET /api/v1/projects/tree": () => ({ data: [] }),
    ...personRoutes(),
    ...routes,
  });
  restore = api.restore;
  const router = createMemoryRouter(
    [
      ...PERSON_SCOPES.map((scope) => ({
        path: PERSON_ROUTE_PATHS[scope],
        element: wrapPage(<PersonPage scope={scope} />),
      })),
      // NOTE: where a saved view opens, off this page.
      { path: "*", element: wrapPage(null) },
    ],
    { initialEntries: [entry] },
  );
  render(<RouterProvider router={router} />);
  return api;
}

const where = () => screen.getByTestId("where").textContent;
const NOTE = /show only what you can see/;
const taskLinks = (root: HTMLElement = document.body) =>
  within(root)
    .getAllByRole("link")
    .map((link) => link.textContent)
    .filter((text) =>
      [LATE, DUE, BOT_TASK, NEXT, UNDATED, DONE_NEW, DONE_OLD].some(
        (task) => task.title === text,
      ),
    );
const readsOf = (api: ReturnType<typeof installFakeApi>, suffix: string) =>
  api.calls.filter((call) => call.path === `/api/v1/people/bia/tasks${suffix}`);

type Node = { and?: Node[] } & Record<string, unknown>;
const filterOf = (call: FakeCall | undefined): Node =>
  JSON.parse(call?.query.get("filter") ?? "null");
// NOTE: the conditions a filter requires, whatever the nesting of its conjunctions: the board may
// wrap the page's base in an `and` of its own or flatten it into one.
const conjuncts = (node: Node): Node[] =>
  Array.isArray(node?.and) ? node.and.flatMap(conjuncts) : [node];

const ACTIVE = { field: "projectArchived", op: "eq", value: false };

describe("a person's page", () => {
  // NOTE: fazer-ai/projects#1057. As on My tasks: with no grouping, Today's list keeps its Today
  // section, whose number is the Today tab's, never one "Tasks" header over In progress too.
  test("Today with no grouping keeps its Today section under its own header", async () => {
    show("/pessoas/bia?layout=list&group=none");
    await screen.findByRole("link", { name: "Revisar contrato" });
    expect(
      screen.getByRole("heading", { level: 3, name: /^(Today|Hoje)$/ }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 3, name: /^(Tasks|Tarefas)$/ }),
    ).toBeNull();
  });

  test("opens on Today with who the person is, the four scopes with the API's counts, and the overdue task first", async () => {
    const api = show("/pessoas/bia");
    await screen.findByRole("link", { name: "Revisar contrato" });

    expect(
      screen.getByRole("heading", { level: 1, name: "Bia Souza" }),
    ).toBeInTheDocument();
    expect(screen.getByText("@bia")).toBeInTheDocument();

    const scopes = within(screen.getByRole("navigation", { name: "Scope" }));
    const tabs = scopes
      .getAllByRole("link")
      .map((link) => [
        link.getAttribute("aria-label"),
        link.getAttribute("href"),
      ]);
    expect(tabs).toEqual([
      ["Today (2)", "/pessoas/bia"],
      ["Next 7 days (1)", "/pessoas/bia/proximos"],
      ["All tasks (4)", "/pessoas/bia/todas"],
      ["Completed in the last 7 days (2)", "/pessoas/bia/concluidas"],
    ]);
    expect(scopes.getByRole("link", { name: "Today (2)" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    const todayRegion = screen.getByRole("region", { name: "Today" });
    expect(taskLinks(todayRegion)).toEqual([
      "Revisar contrato",
      "Fechar a folha",
    ]);
    expect(
      within(todayRegion)
        .getByRole("link", { name: "Revisar contrato" })
        .closest("li")
        ?.querySelector('[data-tone="overdue"]'),
    ).not.toBeNull();

    // NOTE: the lists and the numbers are the person's routes', never a client-side filter of a
    // wider read: nothing else about tasks is asked for.
    expect(readsOf(api, "/today").length).toBeGreaterThan(0);
    expect(readsOf(api, "/counts").length).toBeGreaterThan(0);
    expect(
      api.calls.some(
        (call) =>
          call.path.startsWith("/api/v1/views/mine") ||
          call.path === "/api/v1/tasks/search",
      ),
    ).toBe(false);
    for (const call of [
      ...readsOf(api, "/today"),
      ...readsOf(api, "/counts"),
    ]) {
      expect(call.query.has("agents")).toBe(false);
    }
  });

  test("says the numbers are only what the reader can see, on somebody else's page and not on one's own", async () => {
    show("/pessoas/bia");
    await screen.findByRole("heading", { level: 1, name: "Bia Souza" });
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    cleanup();
    restore?.();

    show("/pessoas/gabriel");
    await screen.findByRole("heading", { level: 1, name: "Gabriel" });
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  test("Next 7 days and All are the person's own routes, grouped as My tasks groups them", async () => {
    const api = show("/pessoas/bia/proximos");
    await screen.findByRole("link", { name: "Página de preços" });
    expect(taskLinks()).toEqual(["Página de preços"]);
    expect(readsOf(api, "/upcoming").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("link", { name: "All tasks (4)" }));
    await screen.findByRole("link", { name: "Renovar a CNH" });
    expect(where()).toBe("/pessoas/bia/todas");
    expect(
      screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual([
      expect.stringMatching(/^Today/),
      expect.stringMatching(/^Next 7 days/),
      expect.stringMatching(/^No due date/),
    ]);
    expect(taskLinks(screen.getByRole("region", { name: "Today" }))).toEqual([
      "Revisar contrato",
      "Fechar a folha",
    ]);
    // NOTE: what the board narrows the view by is "assigned to this person" and open, the search a
    // saved view of this page would be.
    // NOTE: and outside archived projects, as My tasks is (fazer-ai/projects#225).
    expect(conjuncts(filterOf(readsOf(api, "").at(-1)))).toEqual([
      { field: "assignee", op: "in", value: ["8"] },
      { field: "projectArchived", op: "eq", value: false },
      { field: "done", op: "eq", value: false },
    ]);
  });

  test("Today and Next 7 days narrow the board by the scope's dates too, so a view saved from them is what is on screen", async () => {
    // NOTE: the board's filter is what "Save as view" stores. With only the assignees in it, a view
    // saved from Today held every open task of the person (PR #252 review).
    const api = show("/pessoas/bia", {
      "POST /api/v1/saved-views": (call: FakeCall) =>
        reply(201, { id: "1", slug: "hoje-da-bia", ...(call.body as object) }),
    });
    await screen.findByRole("link", { name: "Fechar a folha" });
    const todays = conjuncts(filterOf(readsOf(api, "/today").at(-1)));
    expect(todays).toContainEqual({
      field: "assignee",
      op: "in",
      value: ["8"],
    });
    expect(todays).toContainEqual({ field: "done", op: "eq", value: false });
    expect(todays).toContainEqual(ACTIVE);
    expect(JSON.stringify(todays)).toContain('"value":"tomorrow"');

    fireEvent.click(screen.getByRole("button", { name: "Display" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Save as view" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Save as view" });
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Name" }), {
      target: { value: "Hoje da Bia" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save view" }));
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
    const body = (post as FakeCall).body as { filter: Node };
    const saved = conjuncts(body.filter);
    expect(saved).toContainEqual({ field: "assignee", op: "in", value: ["8"] });
    expect(saved).toContainEqual(ACTIVE);
    expect(JSON.stringify(saved)).toContain('"value":"tomorrow"');
    cleanup();
    restore?.();

    const next = show("/pessoas/bia/proximos");
    await screen.findByRole("link", { name: "Página de preços" });
    const upcoming = conjuncts(filterOf(readsOf(next, "/upcoming").at(-1)));
    expect(upcoming).toContainEqual({
      field: "assignee",
      op: "in",
      value: ["8"],
    });
    expect(upcoming).toContainEqual(ACTIVE);
    expect(JSON.stringify(upcoming)).toContain('"value":"tomorrow+7d"');
  });

  test("Completed lists what the API answered, newest first, with when each was finished", async () => {
    const api = show("/pessoas/bia/concluidas");
    const list = await screen.findByRole("list", {
      name: "Completed in the last 7 days",
    });
    expect(taskLinks(list)).toEqual(["Enviar proposta", "Emitir nota"]);
    // NOTE: fazer-ai/projects#384. "Completed" and its time, which is an event's (relative, the
    // exact time a hover, focus or tap away).
    expect(list.querySelectorAll("[data-event-time]")).toHaveLength(2);
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: /^Completed in the last 7 days\s*2$/,
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Completed in the last 7 days (2)" }),
    ).toHaveAttribute("aria-current", "page");
    expect(readsOf(api, "/completed")).toHaveLength(1);
  });

  test("Completed lists each completion of a recurring task as a row of its own, dated by that completion (#253)", async () => {
    // NOTE: the same task twice in one list: each row needs a key of its own, or React may merge or
    // drop them on the next answer.
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const routine = makeTask({
        id: "20",
        title: "Revisar a caixa de entrada",
        isOpen: true,
        doneAt: null,
        dueAt: zonedIso(addDays(today, 1), "09:00", TZ),
      });
      show("/pessoas/bia/concluidas", {
        "GET /api/v1/people/:handle/tasks/completed": () => ({
          data: [
            {
              ...routine,
              completedAt: zonedIso(today, "11:00", TZ),
              completionId: "301",
            },
            DONE_NEW,
            {
              ...routine,
              completedAt: zonedIso(addDays(today, -2), "08:30", TZ),
              completionId: "300",
            },
          ],
          total: 3,
          limit: 200,
          offset: 0,
          meta: { resolved: {}, tz: TZ },
        }),
      });
      const list = await screen.findByRole("list", {
        name: "Completed in the last 7 days",
      });
      const rows = within(list).getAllByRole("listitem");
      expect(rows).toHaveLength(3);
      expect(
        rows.map((row) => within(row).getAllByRole("link")[0]?.textContent),
      ).toEqual([
        "Revisar a caixa de entrada",
        "Enviar proposta",
        "Revisar a caixa de entrada",
      ]);
      const stamps = rows.map(
        (row) => row.querySelector("[data-event-time]")?.textContent,
      );
      expect(new Set(stamps).size).toBe(3);
      expect(stamps[0]).toContain("11:00");
      expect(stamps[2]).toContain("8:30");
    } finally {
      console.error = original;
    }
    expect(
      errors.filter((args) => String(args[0]).includes("same key")),
    ).toEqual([]);
  });

  test("a completion of a recurring task is drawn done and acts on nothing: no complete, no reopen, no postpone; the title still opens the task (#253)", async () => {
    const routine = makeTask({
      id: "20",
      title: "Revisar a caixa de entrada",
      isOpen: true,
      doneAt: null,
      dueAt: zonedIso(addDays(today, 1), "09:00", TZ),
    });
    const api = show("/pessoas/bia/concluidas", {
      "GET /api/v1/people/:handle/tasks/completed": () => ({
        data: [
          {
            ...routine,
            completedAt: zonedIso(today, "11:00", TZ),
            completionId: "301",
          },
          DONE_NEW,
        ],
        total: 2,
        limit: 200,
        offset: 0,
        meta: { resolved: {}, tz: TZ },
      }),
    });
    const list = await screen.findByRole("list", {
      name: "Completed in the last 7 days",
    });
    const [rollRow, closedRow] = within(list).getAllByRole("listitem") as [
      HTMLElement,
      HTMLElement,
    ];
    const box = within(rollRow).getByRole("checkbox");
    expect(box).toBeChecked();
    expect(box).toBeDisabled();
    expect(box).toHaveAccessibleName("Revisar a caixa de entrada, completed");
    const title = within(rollRow).getByRole("link", {
      name: "Revisar a caixa de entrada",
    });
    expect(title).toHaveAttribute("href", "/t/20");

    await act(async () => fireEvent.click(box));
    title.focus();
    fireEvent.keyDown(title, { key: "c" });
    fireEvent.keyDown(title, { key: "p" });
    await act(async () => {});
    const writes = () =>
      api.calls
        .filter((call) => call.method !== "GET")
        .map((call) => call.path);
    expect(writes()).toEqual([]);

    // NOTE: nor from its menu (Codex r1 on #354): only Open, which reads.
    fireEvent.pointerDown(
      within(rollRow).getByRole("button", {
        name: "Actions for Revisar a caixa de entrada",
      }),
      { button: 0, ctrlKey: false },
    );
    await waitFor(() =>
      expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0),
    );
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual([
      expect.stringContaining("Open"),
      // NOTE: fazer-ai/projects#463. Copying the link only reads, so it stays.
      expect.stringMatching(/Copy link|Copiar link/),
    ]);
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // NOTE: a task closed for good on the same page is still the task itself: it reopens.
    const reopen = within(closedRow).getByRole("checkbox", {
      name: "Reopen Enviar proposta",
    });
    expect(reopen).toBeEnabled();
  });

  // NOTE: fazer-ai/projects#313. A comment count read after the list's own read shows on the row,
  // and gives way to the list's own count once a reread of it started after that.
  test("a comment count laid over a completed row gives way to a reread of the list that started after it", async () => {
    show("/pessoas/bia/concluidas");
    const list = await screen.findByRole("list", {
      name: "Completed in the last 7 days",
    });
    const row = list.querySelector("[data-task-id]");
    const id = row?.getAttribute("data-task-id") ?? "";
    const comments = () =>
      list.querySelector(`[data-task-id="${id}"] [data-comments]`);
    const before = comments()?.textContent ?? null;
    act(() => offerCommentsCount(id, 9, partsTick()));
    expect(comments()).toHaveTextContent("9");
    await act(async () => {
      await invalidateLive?.();
    });
    await waitFor(() => expect(comments()?.textContent ?? null).toBe(before));
    resetCommentCountsForTests();
  });

  test("Completed with nothing finished says so", async () => {
    show("/pessoas/bia/concluidas", {
      "GET /api/v1/people/:handle/tasks/completed": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
        meta: { resolved: {}, tz: TZ },
      }),
    });
    expect(
      await screen.findByText("Nothing completed in the last 7 days"),
    ).toBeInTheDocument();
  });

  test("the agents' tasks are off by default; the switch asks the API for them, in the list and in the counts, and stays in the address across scopes", async () => {
    const api = show("/pessoas/bia");
    await screen.findByRole("link", { name: "Fechar a folha" });
    const toggle = screen.getByRole("switch", {
      name: "Include their agents' tasks",
    });
    expect(toggle).not.toBeChecked();
    expect(
      screen.queryByRole("link", { name: "Conciliar extrato" }),
    ).toBeNull();

    fireEvent.click(toggle);
    await screen.findByRole("link", { name: "Conciliar extrato" });
    expect(where()).toBe("/pessoas/bia?agentes=1");
    expect(
      screen.getByRole("switch", { name: "Include their agents' tasks" }),
    ).toBeChecked();
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "Today (3)" }),
      ).toBeInTheDocument(),
    );
    expect(screen.getByRole("link", { name: "All tasks (5)" })).toHaveAttribute(
      "href",
      "/pessoas/bia/todas?agentes=1",
    );
    expect(readsOf(api, "/today").at(-1)?.query.get("agents")).toBe("true");
    expect(readsOf(api, "/counts").at(-1)?.query.get("agents")).toBe("true");

    fireEvent.click(
      screen.getByRole("switch", { name: "Include their agents' tasks" }),
    );
    await waitFor(() => expect(where()).toBe("/pessoas/bia"));
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Conciliar extrato" }),
      ).toBeNull(),
    );
  });

  test("an agent's page says whose agent it is and offers no agents switch", async () => {
    show("/pessoas/bia-bot");
    await screen.findByRole("heading", { level: 1, name: "Bot da Bia" });
    expect(
      screen.getByText("@bia-bot, agent of Bia Souza"),
    ).toBeInTheDocument();
    // NOTE: fazer-ai/projects#337. The header's avatar carries the owner's badge.
    expect(document.querySelector("header [data-owner-badge]")).toHaveAttribute(
      "data-owner-badge",
      "bia",
    );
    expect(screen.queryByRole("switch")).toBeNull();
  });

  test("a handle nobody has is a not-found page that asks for no list", async () => {
    const api = show("/pessoas/ninguem");
    expect(await screen.findByText("Person not found")).toBeInTheDocument();
    expect(
      screen.getByText("Nobody active has the handle @ninguem."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Scope" })).toBeNull();
    expect(
      api.calls
        .filter((call) => call.path.startsWith("/api/v1/people/"))
        .map((call) => call.path),
    ).toEqual(["/api/v1/people/ninguem/tasks/counts"]);
  });

  test("offers no row to create a task: the page reads and acts on what exists", async () => {
    show("/pessoas/bia/todas");
    await screen.findByRole("link", { name: "Renovar a CNH" });
    expect(screen.queryByRole("textbox", { name: /new task/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /new task/i })).toBeNull();
    // NOTE: the rows are the board's own: each can be completed from here.
    expect(
      screen.getAllByRole("checkbox", { name: /complete/i }).length,
    ).toBeGreaterThan(0);
  });

  test("a counts read that fails after the agents switch says so in the task area, keeps the header, and Retry recovers", async () => {
    // NOTE: the header stays on what was last read, but the lists wait for the new scope's answer:
    // a failure there used to leave "Loading..." forever, with no way to try again (PR #252 review).
    let failing = true;
    const routes = personRoutes();
    const counts = routes["GET /api/v1/people/:handle/tasks/counts"] as (
      call: FakeCall,
    ) => unknown;
    show("/pessoas/bia", {
      "GET /api/v1/people/:handle/tasks/counts": (call: FakeCall) =>
        withAgents(call) && failing
          ? reply(500, { error: "Internal" })
          : counts(call),
    });
    await screen.findByRole("link", { name: "Fechar a folha" });

    fireEvent.click(
      screen.getByRole("switch", { name: "Include their agents' tasks" }),
    );
    const retry = await screen.findByRole("button", {
      name: /retry|try again/i,
    });
    expect(
      screen.getByRole("heading", { level: 1, name: "Bia Souza" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Fechar a folha" })).toBeNull();

    failing = false;
    fireEvent.click(retry);
    await screen.findByRole("link", { name: "Conciliar extrato" });
    expect(screen.getByRole("link", { name: "Today (3)" })).toBeInTheDocument();
  });

  test("going from one person to another never shows the first under the second's address, whether the second answers late, fails or does not exist", async () => {
    // NOTE: the route does not remount on a new `:handle`, and the resource hook still holds the
    // previous answer on the first render after it: an answer belongs to the handle that asked for
    // it (PR #252 review).
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const routes = personRoutes();
    const counts = routes["GET /api/v1/people/:handle/tasks/counts"] as (
      call: FakeCall,
    ) => unknown;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/statuses": () => ({ data: [] }),
      "GET /api/v1/saved-views": () => ({ data: [] }),
      ...routes,
      "GET /api/v1/people/:handle/tasks/counts": async (call: FakeCall) => {
        const handle = call.path.split("/")[4];
        if (handle === "gabriel") await gate;
        if (handle === "quebrado") return reply(500, { error: "Internal" });
        return counts(call);
      },
    });
    restore = api.restore;
    const router = createMemoryRouter(
      PERSON_SCOPES.map((scope) => ({
        path: PERSON_ROUTE_PATHS[scope],
        element: wrapPage(<PersonPage scope={scope} />),
      })),
      { initialEntries: ["/pessoas/bia"] },
    );
    render(<RouterProvider router={router} />);
    await screen.findByRole("link", { name: "Fechar a folha" });

    await act(() => router.navigate("/pessoas/gabriel"));
    expect(where()).toBe("/pessoas/gabriel");
    expect(screen.queryByText("Bia Souza")).toBeNull();
    expect(screen.queryByText("@bia")).toBeNull();
    release();
    await screen.findByRole("heading", { level: 1, name: "Gabriel" });

    await act(() => router.navigate("/pessoas/quebrado"));
    await screen.findByRole("button", { name: /retry|try again/i });
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByText("Gabriel")).toBeNull();

    await act(() => router.navigate("/pessoas/ninguem"));
    expect(await screen.findByText("Person not found")).toBeInTheDocument();
    expect(screen.queryByText("Gabriel")).toBeNull();
  });

  // NOTE: the verifier on #252. The numbers on the tabs and in the title are counted with the
  // search the lists are narrowed by: beside a search that lists nothing they are 0, not the
  // person's totals. The fake server narrows as the API does: by the text in `filter`.
  describe("the counters follow the page's search", () => {
    const textOf = (call: FakeCall) =>
      conjuncts(filterOf(call)).find((node) => node?.field === "text")?.value as
        | string
        | undefined;
    const ZERO = {
      overdue: 0,
      today: 0,
      todayTotal: 0,
      upcoming: 0,
      all: 0,
      completed: 0,
    };
    const FOLHA = { ...ZERO, today: 1, todayTotal: 1, all: 1 };
    function setup(entry: string) {
      const routes = personRoutes();
      const route = (key: string) =>
        routes[key as keyof typeof routes] as (call: FakeCall) => unknown;
      const counts = route("GET /api/v1/people/:handle/tasks/counts");
      const todays = route("GET /api/v1/people/:handle/tasks/today");
      return show(entry, {
        "GET /api/v1/people/:handle/tasks/counts": (call: FakeCall) => {
          const text = textOf(call);
          const answer = counts(call) as { counts: typeof ZERO };
          if (text === undefined) return answer;
          return { ...answer, counts: text === "folha" ? FOLHA : ZERO };
        },
        "GET /api/v1/people/:handle/tasks/today": (call: FakeCall) => {
          const text = textOf(call);
          const answer = todays(call) as {
            overdue: unknown[];
            today: (typeof DUE)[];
          };
          if (text === undefined) return answer;
          const today = answer.today.filter((task) =>
            task.title.toLowerCase().includes(text),
          );
          return {
            ...answer,
            overdue: [],
            today,
            order: today.map((task) => task.id),
            total: today.length,
          };
        },
        "GET /api/v1/people/:handle/tasks/completed": (call: FakeCall) => {
          const text = textOf(call);
          const data = [DONE_NEW, DONE_OLD].filter(
            (task) =>
              text === undefined || task.title.toLowerCase().includes(text),
          );
          return {
            data,
            total: data.length,
            limit: 200,
            offset: 0,
            meta: { resolved: {}, tz: TZ },
          };
        },
      });
    }
    const tabNames = () =>
      within(screen.getByRole("navigation", { name: "Scope" }))
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label"));
    const TOTALS = [
      "Today (2)",
      "Next 7 days (1)",
      "All tasks (4)",
      "Completed in the last 7 days (2)",
    ];
    const ZEROS = [
      "Today (0)",
      "Next 7 days (0)",
      "All tasks (0)",
      "Completed in the last 7 days (0)",
    ];

    test("a search that lists nothing shows 0 on every tab and in the title; clearing it brings the totals back", async () => {
      const api = setup("/pessoas/bia?q=inexistente");
      await waitFor(() => expect(tabNames()).toEqual(ZEROS));
      expect(screen.queryByRole("link", { name: "Fechar a folha" })).toBeNull();
      // NOTE: the title is written by an effect, a tick after the text is on screen, so it is waited
      // for: read at once it was still the previous one on a slow runner (CI on #252).
      await waitFor(() => expect(document.title).toContain("(0)"));
      expect(document.title).not.toContain("(2)");
      // NOTE: the counts are asked with the search alone, not the dates of the scope on screen,
      // which would empty the other scopes' numbers.
      const asked = readsOf(api, "/counts")
        .map((call) => call.query.get("filter"))
        .filter((filter) => filter !== null);
      expect(
        asked.map((filter) => JSON.parse(filter as string)),
      ).toContainEqual({ field: "text", op: "contains", value: "inexistente" });

      fireEvent.click(
        await screen.findByRole("button", { name: "Clear filters" }),
      );
      await waitFor(() => expect(where()).not.toContain("q="));
      await waitFor(() => expect(tabNames()).toEqual(TOTALS));
      await screen.findByRole("link", { name: "Fechar a folha" });
      expect(document.title).toContain("(2)");
    });

    test("typing a search narrows the list and the numbers together", async () => {
      setup("/pessoas/bia");
      await screen.findByRole("link", { name: "Revisar contrato" });
      expect(tabNames()).toEqual(TOTALS);
      fireEvent.click(screen.getByRole("button", { name: "Filter this list" }));
      fireEvent.change(
        screen.getByRole("searchbox", { name: "Filter this list" }),
        { target: { value: "folha" } },
      );
      await waitFor(() => expect(where()).toContain("q=folha"));
      await waitFor(() =>
        expect(tabNames()).toEqual([
          "Today (1)",
          "Next 7 days (0)",
          "All tasks (1)",
          "Completed in the last 7 days (0)",
        ]),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole("link", { name: "Revisar contrato" }),
        ).toBeNull(),
      );
      expect(taskLinks()).toEqual(["Fechar a folha"]);
      // NOTE: the search box is still the one that was typed in: the numbers' read is not the
      // summary the board is mounted on.
      expect(
        screen.getByRole("searchbox", { name: "Filter this list" }),
      ).toHaveValue("folha");
    });

    test("Completed is narrowed by the search that came along in the address, says so, and offers the way out", async () => {
      setup("/pessoas/bia/concluidas?q=proposta");
      const list = await screen.findByRole("list", {
        name: "Completed in the last 7 days",
      });
      await waitFor(() => expect(taskLinks(list)).toEqual(["Enviar proposta"]));
      expect(screen.getByText('Search: "proposta"')).toBeInTheDocument();
      await waitFor(() => expect(tabNames()).toEqual(ZEROS));

      fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
      await waitFor(() => expect(where()).toBe("/pessoas/bia/concluidas"));
      await waitFor(() => expect(tabNames()).toEqual(TOTALS));
      await waitFor(() =>
        expect(
          taskLinks(
            screen.getByRole("list", { name: "Completed in the last 7 days" }),
          ),
        ).toEqual(["Enviar proposta", "Emitir nota"]),
      );
      expect(screen.queryByText(/^Search: /)).toBeNull();
    });
  });

  // NOTE: Codex r4 on #252. What a reread of the summary answers decides what stays of a page
  // that had loaded: a 404 is the answer (the handle changed, the account was deactivated) and the
  // page becomes not found; anything else is a failure in passing and the page stays as it was.
  describe("a reread of a page that had loaded", () => {
    function setup(entry = "/pessoas/bia") {
      const server = { counts: null as number | null };
      const routes = personRoutes();
      const counts = routes["GET /api/v1/people/:handle/tasks/counts"] as (
        call: FakeCall,
      ) => unknown;
      const gone = () =>
        server.counts === 404
          ? reply(404, { error: "Person not found" })
          : null;
      const api = show(entry, {
        "GET /api/v1/people/:handle/tasks/counts": (call: FakeCall) =>
          server.counts === null
            ? counts(call)
            : reply(server.counts, { error: "No" }),
        "GET /api/v1/people/:handle/tasks/today": (call: FakeCall) =>
          gone() ??
          (
            routes["GET /api/v1/people/:handle/tasks/today"] as (
              call: FakeCall,
            ) => unknown
          )(call),
      });
      return { api, server };
    }
    const reread = async () => {
      await act(async () => {
        await invalidateLive?.();
      });
      await act(async () => {});
    };

    test("a 404 is the answer: not found, with nothing left of the person, the counts or the rows; found again, the page is back", async () => {
      const { server } = setup();
      await screen.findByRole("link", { name: "Fechar a folha" });
      expect(document.title).toContain("Bia Souza");

      server.counts = 404;
      await reread();
      expect(await screen.findByText("Person not found")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
      expect(screen.queryByText("Bia Souza")).toBeNull();
      expect(screen.queryByRole("navigation", { name: "Scope" })).toBeNull();
      expect(screen.queryByRole("link", { name: "Fechar a folha" })).toBeNull();
      expect(
        screen.queryByRole("link", { name: "Revisar contrato" }),
      ).toBeNull();
      expect(screen.queryByRole("switch")).toBeNull();
      await waitFor(() => expect(document.title).not.toContain("Bia Souza"));
      expect(document.title).not.toContain("(2)");

      server.counts = null;
      await reread();
      await screen.findByRole("link", { name: "Fechar a folha" });
      expect(
        screen.getByRole("heading", { level: 1, name: "Bia Souza" }),
      ).toBeInTheDocument();
    });

    for (const status of [500, 429]) {
      test(`a ${status} is a failure in passing: the page stays as it was, and the next reread that answers updates it`, async () => {
        const { api, server } = setup();
        await screen.findByRole("link", { name: "Fechar a folha" });
        const before = readsOf(api, "/counts").length;

        server.counts = status;
        await reread();
        expect(readsOf(api, "/counts").length).toBeGreaterThan(before);
        expect(
          screen.getByRole("heading", { level: 1, name: "Bia Souza" }),
        ).toBeInTheDocument();
        expect(
          screen.getByRole("link", { name: "Today (2)" }),
        ).toBeInTheDocument();
        expect(taskLinks()).toEqual(["Revisar contrato", "Fechar a folha"]);
        expect(screen.queryByText("Person not found")).toBeNull();

        server.counts = null;
        await reread();
        expect(
          screen.getByRole("link", { name: "Today (2)" }),
        ).toBeInTheDocument();
      });
    }

    test("a 404 right after the agents switch is not found too, not the header of who was there", async () => {
      const { server } = setup();
      await screen.findByRole("link", { name: "Fechar a folha" });
      server.counts = 404;
      fireEvent.click(
        screen.getByRole("switch", { name: "Include their agents' tasks" }),
      );
      expect(await screen.findByText("Person not found")).toBeInTheDocument();
      expect(screen.queryByText("Bia Souza")).toBeNull();
      await waitFor(() => expect(document.title).not.toContain("Bia Souza"));
    });
  });

  test("a first read that fails is an error with Retry in place of the page, and Retry loads it", async () => {
    let failing = true;
    const routes = personRoutes();
    const counts = routes["GET /api/v1/people/:handle/tasks/counts"] as (
      call: FakeCall,
    ) => unknown;
    const api = show("/pessoas/bia", {
      "GET /api/v1/people/:handle/tasks/counts": (call: FakeCall) =>
        failing ? reply(500, { error: "Internal" }) : counts(call),
    });
    const retry = await screen.findByRole("button", {
      name: /retry|try again/i,
    });
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByText("Person not found")).toBeNull();
    expect(readsOf(api, "/today")).toEqual([]);

    failing = false;
    fireEvent.click(retry);
    await screen.findByRole("link", { name: "Fechar a folha" });
    expect(
      screen.getByRole("heading", { level: 1, name: "Bia Souza" }),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#547. A recurring task completed from the person's Today rolls to a date
  // the scope no longer lists, and its row leaves with the reread, as in My tasks.
  describe("a recurring task completed from Today", () => {
    const person = (id: string, handle: string) => ({
      id,
      handle,
      name: handle,
      kind: "HUMAN",
      avatarUrl: null,
    });
    const project = (archivedAt: string | null) => ({
      id: "10",
      title: "Financeiro",
      kind: "STANDARD",
      parentId: null,
      color: null,
      isPrivate: false,
      archivedAt,
      mergedIntoId: null,
      merged: false,
      sortOrder: 1024,
      openCount: 1,
      hasClosedTasks: false,
      memberIds: [],
      canManage: true,
    });
    function setup() {
      const recurring = makeTask({
        id: "9",
        title: "Pagar o aluguel",
        projectId: "10",
        dueAt: noon(today),
        assignees: [person("8", "bia")],
        recurrence: { rrule: "FREQ=DAILY;INTERVAL=30", shorthand: "every:30d" },
      } as never);
      const rolled = {
        ...recurring,
        dueAt: noon(addDays(today, 30)),
        updatedAt: "2026-09-02T12:00:00.000Z",
      };
      const server = {
        task: recurring as typeof recurring,
        archivedAt: null as string | null,
      };
      const listed = () => server.task === recurring;
      const api = show("/pessoas/bia", {
        "GET /api/v1/projects/tree": (call: FakeCall) => ({
          data:
            server.archivedAt === null ||
            call.query.get("includeArchived") === "true"
              ? [project(server.archivedAt)]
              : [],
        }),
        "GET /api/v1/tasks/:id": () => server.task,
        "POST /api/v1/tasks/:id/complete": () => {
          server.task = rolled;
          return {
            task: rolled,
            rolled: { previousDueAt: recurring.dueAt, nextDueAt: rolled.dueAt },
          };
        },
        "GET /api/v1/people/:handle/tasks/today": () => ({
          overdue: [],
          today: listed() ? [{ ...recurring, reason: "due" }] : [],
          inProgress: [],
          counts: {
            overdue: 0,
            today: listed() ? 1 : 0,
            todayTotal: listed() ? 1 : 0,
            inProgress: 0,
          },
          order: listed() ? ["9"] : [],
          total: listed() ? 1 : 0,
          limit: 200,
          offset: 0,
        }),
      });
      return { api, server, rolled };
    }
    const row = () => screen.queryByRole("link", { name: "Pagar o aluguel" });
    async function complete(api: ReturnType<typeof installFakeApi>) {
      const link = await screen.findByRole("link", { name: "Pagar o aluguel" });
      await act(async () =>
        fireEvent.click(
          within(link.closest("li") as HTMLElement).getByRole("checkbox"),
        ),
      );
      await waitFor(() =>
        expect(
          api.calls.some((call) => call.path === "/api/v1/tasks/9/complete"),
        ).toBe(true),
      );
      await waitFor(() =>
        expect(readsOf(api, "/today").length).toBeGreaterThan(1),
      );
      await act(async () => {});
    }

    test("leaves the page with the reread that no longer lists it", async () => {
      const { api } = setup();
      await complete(api);
      await waitFor(() => expect(row()).toBeNull());
      expect(document.querySelector("li[data-kept]")).toBeNull();
    });
  });
});
