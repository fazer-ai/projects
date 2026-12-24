/// <reference lib="dom" />

// Today and Next 7 days, the two scopes of My tasks that used to be pages of their own, now the
// same board as All (fazer-ai/projects#84): one toolbar, one Display, one ghost row behavior, over
// `GET /views/mine/today` and `GET /views/mine/upcoming`. Opened as they open, they read exactly
// what the views read: the same tasks in the same buckets and days, with the reason on each row.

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
import { MemoryRouter, useNavigate } from "react-router";
import { TodayScope as TodayPage } from "@/client/components/myTasks/TodayScope";
import { UpcomingScope as UpcomingPage } from "@/client/components/myTasks/UpcomingScope";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import { SavedViewsProvider } from "@/client/contexts/SavedViewsContext";
import {
  navCount,
  TasksLiveProvider,
  type TasksSocket,
  useTasksLive,
  useViewCounts,
} from "@/client/contexts/TasksLiveContext";
import { addDays, todayIn, zonedIso } from "@/client/lib/taskDates";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { type FakeCall, installFakeApi } from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import { holdMidday, MIDDAY } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

holdMidday();

const TZ = "America/Sao_Paulo";
const _DAY_MS = 24 * 60 * 60 * 1000;
const today = todayIn(TZ, MIDDAY);
const COUNTS = {
  overdue: 0,
  today: 2,
  todayTotal: 2,
  inProgress: 0,
  upcoming: 2,
  mine: 4,
  noDate: 0,
};
const ME = { user: { id: "1", handle: "gabriel", timezone: TZ } };
const IN_PROGRESS = {
  id: "4",
  name: "Em progresso",
  category: "IN_PROGRESS",
  color: null,
  sortOrder: 1024,
  isDefault: false,
  externalId: null,
};

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  // NOTE: the snapshot cache is the module's; one test's task 9 would otherwise be merged over the
  // next one's row.
  resetTaskMutationsForTests();
  restore?.();
  restore = null;
});

// NOTE: what a test drives the page with: the URL (the Display writes it) and the live reread.
let navigateTo: ((to: string) => void) | null = null;
let invalidateLive: (() => Promise<void>) | null = null;
function Controls() {
  const navigate = useNavigate();
  navigateTo = (to) => navigate(to);
  invalidateLive = useTasksLive().invalidate;
  return null;
}

function Providers({
  children,
  entry,
  socket = null,
}: {
  children: ReactNode;
  entry: string;
  socket?: TasksSocket | null;
}) {
  return (
    <MemoryRouter initialEntries={[entry]}>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: ME as never, timezone: TZ, refresh: async () => {} }}
          >
            {/* NOTE: these tests act and wait for the reread after each action, more of them in a
                row than the default pace lets go at once (fazer-ai/projects#288), which they are
                not about; `TasksLiveBurst.test.tsx` is. */}
            <TasksLiveProvider enabled socket={socket} pace={UNPACED}>
              <SavedViewsProvider>
                {children}
                <Controls />
              </SavedViewsProvider>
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
  entry = "/",
  socket: TasksSocket | null = null,
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => COUNTS,
    "GET /api/v1/statuses": () => ({ data: [IN_PROGRESS] }),
    "GET /api/v1/saved-views": () => ({ data: [] }),
    ...routes,
  });
  restore = api.restore;
  render(
    <Providers entry={entry} socket={socket}>
      {page}
    </Providers>,
  );
  await act(async () => {});
  return api;
}

const region = (name: RegExp) => screen.getByRole("region", { name });
const headings = () =>
  screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
const ghost = (within_: HTMLElement) =>
  within(within_).queryByRole("button", { name: /^(New task|Nova tarefa)$/ });
const noon = (date: string) => zonedIso(date, "12:00", TZ);

async function createIn(regionName: RegExp, title: string) {
  const button = ghost(region(regionName));
  if (!button) throw new Error(`no ghost row in ${regionName}`);
  fireEvent.click(button);
  const input = within(region(regionName)).getByRole("textbox");
  fireEvent.change(input, { target: { value: title } });
  fireEvent.submit(input.closest("form") as HTMLFormElement);
}

describe("Today", () => {
  const byDue = makeTask({ id: "2", title: "Pagar o DAS", dueAt: noon(today) });
  const byStart = makeTask({
    id: "3",
    title: "Apresentação",
    startAt: noon(today),
    dueAt: noon(addDays(today, 10)),
  });
  const doing = makeTask({
    id: "8",
    title: "Escrever o relatório",
    statusId: IN_PROGRESS.id,
    status: {
      id: IN_PROGRESS.id,
      workflowId: "1",
      name: IN_PROGRESS.name,
      category: "IN_PROGRESS",
      color: null,
    },
  });
  const todayView = (overrides: Record<string, unknown> = {}) => ({
    overdue: [],
    today: [
      { ...byDue, reason: "due" },
      { ...byStart, reason: "start" },
    ],
    inProgress: [],
    counts: { overdue: 0, today: 2, todayTotal: 2, inProgress: 0 },
    ...overrides,
  });

  test("opens in the sections the API gave, Today with its count and the reason on each row; an empty In progress shows no header", async () => {
    const api = await show(<TodayPage />, {
      "GET /api/v1/views/mine/today": () => todayView(),
    });
    await screen.findByRole("link", { name: "Pagar o DAS" });
    // NOTE: fazer-ai/projects#290: an empty In progress under the tasks said nothing, so it hides.
    expect(headings()).toEqual([expect.stringMatching(/^(Today|Hoje)$/)]);
    const todayRegion = region(/^(Today|Hoje)$/);
    expect(within(todayRegion).getByText("2")).toBeInTheDocument();
    const startRow = within(todayRegion)
      .getByRole("link", { name: "Apresentação" })
      .closest("li");
    // NOTE: the start date is the reason, not the due date ten days out.
    expect(startRow?.querySelector('[data-tone="today"]')?.textContent).toMatch(
      /Starts|Começa/,
    );
    expect(document.title).toMatch(/\(2\)/);
    expect(document.querySelector('p[role="status"]')).toBeNull();

    // NOTE: opened as it opens, it asks for the view as the view is: its own rule, open, and the
    // view's own order (no sort), so the answer is `GET /views/today`'s.
    const read = api.calls.find((c) => c.path === "/api/v1/views/mine/today");
    expect(read?.query.get("sort")).toBeNull();
    expect(
      screen.getByRole("button", { name: /^(Display|Exibição)$/ }),
    ).not.toHaveAttribute("data-modified");
  });

  // NOTE: fazer-ai/projects#220. One number for Today: 2 overdue, 2 due today and 1 started earlier
  // and due later are Today's 5, in its heading and the tab's title (the sidebar's `todayTotal`);
  // the 3 in progress with no date are their own section, never added to it.
  test("Today's heading and the tab title say todayTotal, the overdue tasks first in it; In progress has its own number", async () => {
    const task = (id: string, title: string, extra: Partial<Task>) =>
      makeTask({ id, title, ...extra });
    const view = {
      overdue: [
        {
          ...task("41", "Atrasada 1", { dueAt: noon(addDays(today, -2)) }),
          reason: "due",
        },
        {
          ...task("42", "Atrasada 2", { dueAt: noon(addDays(today, -1)) }),
          reason: "due",
        },
      ],
      today: [
        { ...task("43", "Hoje 1", { dueAt: noon(today) }), reason: "due" },
        { ...task("44", "Hoje 2", { dueAt: noon(today) }), reason: "due" },
        {
          ...task("45", "Começou antes", {
            startAt: noon(addDays(today, -1)),
            dueAt: noon(addDays(today, 5)),
          }),
          reason: "start",
        },
      ],
      inProgress: ["46", "47", "48"].map((id) => ({
        ...task(id, `Andamento ${id}`, {
          statusId: IN_PROGRESS.id,
          status: {
            id: IN_PROGRESS.id,
            workflowId: "1",
            name: IN_PROGRESS.name,
            category: "IN_PROGRESS",
            color: null,
          },
        }),
        reason: "status",
      })),
      counts: { overdue: 2, today: 3, todayTotal: 5, inProgress: 3 },
      total: 8,
    };
    await show(<TodayPage />, {
      "GET /api/v1/views/counts": () => ({
        ...COUNTS,
        overdue: 2,
        today: 3,
        todayTotal: 5,
        inProgress: 3,
      }),
      "GET /api/v1/views/mine/today": () => view,
    });
    await screen.findByRole("link", { name: "Atrasada 1" });
    const titles = (name: RegExp) =>
      within(region(name))
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text !== "Financeiro");
    expect(titles(/^(Today|Hoje)$/)).toEqual([
      "Atrasada 1",
      "Atrasada 2",
      "Hoje 1",
      "Hoje 2",
      "Começou antes",
    ]);
    const header = (name: RegExp) =>
      region(name).querySelector("header") as HTMLElement;
    expect(within(header(/^(Today|Hoje)$/)).getByText("5")).toBeInTheDocument();
    expect(titles(/^(In progress|Em andamento)$/)).toHaveLength(3);
    expect(
      within(header(/^(In progress|Em andamento)$/)).getByText("3"),
    ).toBeInTheDocument();
    await waitFor(() => expect(document.title).toMatch(/\(5\)/));
    expect(document.title).not.toMatch(/\(8\)/);
  });

  // NOTE: fazer-ai/projects#1057. With no grouping, a single "Tasks 3" header over Today's 2 and the
  // task in progress disagreed with the tab's "Today (2)": the list keeps Today's sections, so its
  // header says Today's number (#220) and In progress keeps its own.
  test("with no grouping the list still says Today's number over Today's rows, the tab's, and In progress apart", async () => {
    await show(
      <TodayPage />,
      {
        "GET /api/v1/views/mine/today": () =>
          todayView({
            inProgress: [{ ...doing, reason: "status" }],
            counts: { overdue: 0, today: 2, todayTotal: 2, inProgress: 1 },
            total: 3,
          }),
      },
      "/?layout=list&group=none",
    );
    await screen.findByRole("link", { name: "Escrever o relatório" });
    const header = (name: RegExp) =>
      region(name).querySelector("header") as HTMLElement;
    expect(within(header(/^(Today|Hoje)$/)).getByText("2")).toBeInTheDocument();
    expect(
      within(header(/^(In progress|Em andamento)$/)).getByText("1"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { level: 3, name: /^(Tasks|Tarefas)$/ }),
    ).toBeNull();
    await waitFor(() => expect(document.title).toMatch(/\(2\)/));
  });

  test("with no grouping and another sort, Today's rows keep the sort's order across overdue and today", async () => {
    const zulu = makeTask({
      id: "61",
      title: "Zulu",
      dueAt: noon(addDays(today, -1)),
    });
    const alpha = makeTask({ id: "62", title: "Alpha", dueAt: noon(today) });
    await show(
      <TodayPage />,
      {
        "GET /api/v1/views/mine/today": () =>
          todayView({
            overdue: [{ ...zulu, reason: "due" }],
            today: [{ ...alpha, reason: "due" }],
            counts: { overdue: 1, today: 1, todayTotal: 2, inProgress: 0 },
            order: ["62", "61"],
            total: 2,
          }),
      },
      "/?layout=list&group=none&sort=title",
    );
    await screen.findByRole("link", { name: "Zulu" });
    expect(
      within(region(/^(Today|Hoje)$/))
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text === "Alpha" || text === "Zulu"),
    ).toEqual(["Alpha", "Zulu"]);
  });

  // NOTE: a manual order keeps the section's own, overdue first, which is the order a drop is
  // planned in: shown any other way, a drag above an overdue row sent nothing (Codex c2 on #1128).
  test("with no grouping and the manual order, Today's overdue rows stay first, as a drop plans them", async () => {
    const zulu = makeTask({
      id: "61",
      title: "Zulu",
      dueAt: noon(addDays(today, -1)),
    });
    const alpha = makeTask({ id: "62", title: "Alpha", dueAt: noon(today) });
    await show(
      <TodayPage />,
      {
        "GET /api/v1/views/mine/today": () =>
          todayView({
            overdue: [{ ...zulu, reason: "due" }],
            today: [{ ...alpha, reason: "due" }],
            counts: { overdue: 1, today: 1, todayTotal: 2, inProgress: 0 },
            order: ["62", "61"],
            total: 2,
          }),
      },
      "/?layout=list&group=none&sort=manual",
    );
    await screen.findByRole("link", { name: "Zulu" });
    expect(
      within(region(/^(Today|Hoje)$/))
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text === "Alpha" || text === "Zulu"),
    ).toEqual(["Zulu", "Alpha"]);
  });

  // NOTE: fazer-ai/projects#290. In progress is on screen while it holds a task, and goes once the
  // reread no longer lists one, with no reload; Today stays even when it empties.
  test("In progress shows with a task in it, and completing that task hides it again; an empty Today stays", async () => {
    let done = false;
    const api = await show(<TodayPage />, {
      "GET /api/v1/views/mine/today": () =>
        todayView({
          today: [],
          inProgress: done ? [] : [{ ...doing, reason: "status" }],
          counts: {
            overdue: 0,
            today: 0,
            todayTotal: 0,
            inProgress: done ? 0 : 1,
          },
        }),
      "POST /api/v1/tasks/:id/complete": () => {
        done = true;
        return { task: { ...doing, isOpen: false }, completionId: "c1" };
      },
    });
    const link = await screen.findByRole("link", {
      name: "Escrever o relatório",
    });
    expect(headings()).toEqual([
      expect.stringMatching(/^(Today|Hoje)$/),
      expect.stringMatching(/^(In progress|Em andamento)$/),
    ]);
    expect(ghost(region(/^(In progress|Em andamento)$/))).not.toBeNull();
    await act(async () =>
      fireEvent.click(
        within(link.closest("li") as HTMLElement).getByRole("checkbox"),
      ),
    );
    await waitFor(() =>
      expect(
        api.calls.filter((c) => c.path === "/api/v1/views/mine/today").length,
      ).toBeGreaterThan(1),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: /^(In progress|Em andamento)$/ }),
      ).toBeNull(),
    );
    expect(headings()).toEqual([expect.stringMatching(/^(Today|Hoje)$/)]);
    expect(ghost(region(/^(Today|Hoje)$/))).not.toBeNull();
  });

  test("In progress also hides when its task moves out of it on a live reread", async () => {
    let moved = false;
    await show(<TodayPage />, {
      "GET /api/v1/views/mine/today": () =>
        todayView({
          inProgress: moved ? [] : [{ ...doing, reason: "status" }],
          counts: {
            overdue: 0,
            today: 2,
            todayTotal: 2,
            inProgress: moved ? 0 : 1,
          },
        }),
    });
    await screen.findByRole("link", { name: "Escrever o relatório" });
    expect(region(/^(In progress|Em andamento)$/)).toBeInTheDocument();
    // NOTE: moved back to a to-do status elsewhere; the live reread no longer lists it.
    moved = true;
    await act(async () => {
      await invalidateLive?.();
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: /^(In progress|Em andamento)$/ }),
      ).toBeNull(),
    );
  });

  test("the same toolbar as All: the search goes to the API as the filter, Manual asks for the manual order, and another grouping is a Display change", async () => {
    const api = await show(
      <TodayPage />,
      { "GET /api/v1/views/mine/today": () => todayView() },
      "/?q=das&sort=manual&group=project",
    );
    await screen.findByRole("link", { name: "Pagar o DAS" });
    const toolbar = screen.getByRole("toolbar");
    expect(
      within(toolbar).getByRole("radiogroup", { name: /^(Layout)$/ }),
    ).toBeInTheDocument();
    expect(
      within(toolbar).getByLabelText(/Filter this list|Filtrar esta lista/),
    ).toHaveValue("das");
    const read = api.calls.findLast(
      (c) => c.path === "/api/v1/views/mine/today",
    );
    expect(read?.query.get("sort")).toBe("sortOrder");
    expect(read?.query.get("filter")).toContain('"value":"das"');
    // NOTE: grouped by project, the buckets give way to the projects the tasks are in.
    expect(headings()).toEqual(["Financeiro"]);
    expect(
      within(toolbar).getByRole("button", {
        name: /changed from default|alterad/i,
      }),
    ).toHaveAttribute("data-modified", "true");
  });

  test("grouped another way, the tasks follow the sort across the buckets, as the API ordered them: an overdue Zulu comes after a today Alpha in the same project", async () => {
    const zulu = makeTask({
      id: "11",
      title: "Zulu",
      dueAt: noon(addDays(today, -3)),
    });
    const alpha = makeTask({ id: "12", title: "Alpha", dueAt: noon(today) });
    const api = await show(
      <TodayPage />,
      {
        "GET /api/v1/views/mine/today": (call: FakeCall) => ({
          overdue: [{ ...zulu, reason: "due" }],
          today: [{ ...alpha, reason: "due" }],
          inProgress: [],
          counts: { overdue: 1, today: 1, todayTotal: 2, inProgress: 0 },
          ...(call.query.get("flat") === "true" ? { order: ["12", "11"] } : {}),
        }),
      },
      "/?group=project&sort=title",
    );
    await screen.findByRole("link", { name: "Zulu" });
    const project = region(/^Financeiro$/);
    expect(
      within(project)
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text === "Alpha" || text === "Zulu"),
    ).toEqual(["Alpha", "Zulu"]);
    const read = api.calls.findLast(
      (c) => c.path === "/api/v1/views/mine/today",
    );
    expect(read?.query.get("sort")).toBe("title");
    expect(read?.query.get("flat")).toBe("true");
  });

  test("the In progress ghost row takes the status from the board's own list, reread with the rest", async () => {
    let status = IN_PROGRESS;
    const created: Record<string, unknown>[] = [];
    await show(<TodayPage />, {
      "GET /api/v1/views/mine/today": () =>
        todayView({ inProgress: [{ ...doing, reason: "status" }] }),
      "GET /api/v1/statuses": () => ({ data: [status] }),
      "POST /api/v1/tasks": (call: FakeCall) => {
        created.push(call.body as Record<string, unknown>);
        return { status: 201, body: makeTask({ id: "100", title: "nova" }) };
      },
    });
    await screen.findByRole("link", { name: "Pagar o DAS" });
    // NOTE: an admin replaced the in-progress status; the next reread brings the new one.
    status = { ...IN_PROGRESS, id: "9", name: "Fazendo" };
    await act(async () => {
      await invalidateLive?.();
    });
    await createIn(/^(In progress|Em andamento)$/, "Revisar o texto");
    await waitFor(() =>
      expect(created).toEqual([
        { title: "Revisar o texto", assigneeIds: ["1"], statusId: "9" },
      ]),
    );
  });

  test("a bucket cut at the server's per-bucket limit counts the whole bucket and says the page shows only part", async () => {
    await show(<TodayPage />, {
      "GET /api/v1/views/mine/today": () =>
        todayView({
          today: [],
          overdue: [
            {
              ...makeTask({
                id: "1",
                title: "Relatório",
                dueAt: noon(addDays(today, -11)),
              }),
              reason: "due",
            },
          ],
          counts: { overdue: 250, today: 0, todayTotal: 250, inProgress: 0 },
          total: 250,
        }),
    });
    await screen.findByRole("link", { name: "Relatório" });
    expect(
      within(region(/^(Today|Hoje)$/)).getByText("250"),
    ).toBeInTheDocument();
    // NOTE: the board's own line, found by its role and element rather than its interpolated text.
    expect(document.querySelector('p[role="status"]')).not.toBeNull();
  });

  test("the ghost rows: Today creates due today and In progress (once it holds a task) in the in-progress status with no date, both mine in the personal project", async () => {
    const created: Record<string, unknown>[] = [];
    await show(<TodayPage />, {
      "GET /api/v1/views/mine/today": () =>
        todayView({ inProgress: [{ ...doing, reason: "status" }] }),
      "POST /api/v1/tasks": (call: FakeCall) => {
        created.push(call.body as Record<string, unknown>);
        return {
          status: 201,
          body: makeTask({ id: String(100 + created.length), title: "nova" }),
        };
      },
    });
    await screen.findByRole("link", { name: "Pagar o DAS" });
    await createIn(/^(Today|Hoje)$/, "Ligar para a Ana");
    await waitFor(() => expect(created).toHaveLength(1));
    await waitFor(() =>
      expect(ghost(region(/^(In progress|Em andamento)$/))).not.toBeNull(),
    );
    await createIn(/^(In progress|Em andamento)$/, "Revisar o texto");
    await waitFor(() => expect(created).toHaveLength(2));
    expect(created).toEqual([
      { title: "Ligar para a Ana", assigneeIds: ["1"], dueAt: "today" },
      { title: "Revisar o texto", assigneeIds: ["1"], statusId: "4" },
    ]);
  });
});

describe("Next 7 days", () => {
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i + 1));
  const d1 = days[0] as string;
  const d3 = days[2] as string;
  const tomorrow = makeTask({
    id: "5",
    title: "Ligar para o contador",
    dueAt: noon(d1),
  });
  const night = makeTask({
    id: "6",
    title: "Deploy noturno",
    allDay: false,
    dueAt: zonedIso(d3, "22:00", TZ),
  });
  const upcoming = () => ({
    days: days.map((date) => ({
      date,
      tasks:
        date === d1
          ? [{ ...tomorrow, reason: "due" }]
          : date === d3
            ? [{ ...night, reason: "due" }]
            : [],
    })),
    total: 2,
  });

  test("opens with one group per local day, in the API's order and headed by the weekday, every day on screen with its ghost row", async () => {
    await show(<UpcomingPage />, {
      "GET /api/v1/views/mine/upcoming": upcoming,
    });
    await screen.findByRole("link", { name: "Ligar para o contador" });
    const titles = headings();
    expect(titles).toHaveLength(7);
    expect(titles[0]).toMatch(/^(Tomorrow|Amanhã) · /);
    const weekday = (locale: string) =>
      new Intl.DateTimeFormat(locale, {
        timeZone: "UTC",
        weekday: "long",
      }).format(new Date(`${d3}T00:00:00Z`));
    expect(titles[2]?.toLowerCase()).toMatch(
      new RegExp(`^(${weekday("en")}|${weekday("pt-BR")})`, "i"),
    );
    const third = region(new RegExp(`^${titles[2]}$`));
    expect(
      within(third).getByRole("link", { name: "Deploy noturno" }),
    ).toBeInTheDocument();
    expect(within(third).getByText(/22:00|10:00\sPM/)).toBeInTheDocument();
    const second = region(new RegExp(`^${titles[1]}$`));
    expect(ghost(second)).not.toBeNull();
  });

  test("with no grouping, the tasks follow the sort across the days, as the API ordered them", async () => {
    const zulu = makeTask({ id: "21", title: "Zulu", dueAt: noon(d1) });
    const alpha = makeTask({ id: "22", title: "Alpha", dueAt: noon(d3) });
    await show(
      <UpcomingPage />,
      {
        "GET /api/v1/views/mine/upcoming": (call: FakeCall) => ({
          days: days.map((date) => ({
            date,
            tasks:
              date === d1
                ? [{ ...zulu, reason: "due" }]
                : date === d3
                  ? [{ ...alpha, reason: "due" }]
                  : [],
          })),
          total: 2,
          ...(call.query.get("flat") === "true" ? { order: ["22", "21"] } : {}),
        }),
      },
      "/?group=none&sort=title",
    );
    await screen.findByRole("link", { name: "Zulu" });
    const links = screen
      .getAllByRole("link")
      .map((link) => link.textContent)
      .filter((text) => text === "Alpha" || text === "Zulu");
    expect(links).toEqual(["Alpha", "Zulu"]);
  });

  test("a day's ghost row creates a task of mine due that day", async () => {
    const created: Record<string, unknown>[] = [];
    await show(<UpcomingPage />, {
      "GET /api/v1/views/mine/upcoming": upcoming,
      "POST /api/v1/tasks": (call: FakeCall) => {
        created.push(call.body as Record<string, unknown>);
        return { status: 201, body: makeTask({ id: "100", title: "nova" }) };
      },
    });
    await screen.findByRole("link", { name: "Ligar para o contador" });
    const second = headings()[1] as string;
    await createIn(new RegExp(`^${second}$`), "Mandar o orçamento");
    await waitFor(() =>
      expect(created).toEqual([
        {
          title: "Mandar o orçamento",
          assigneeIds: ["1"],
          dueAt: days[1],
        },
      ]),
    );
  });

  test("a recurring task that rolls past the window leaves with the reread, its bar too, and the seven days are left empty (fazer-ai/projects#547)", async () => {
    const recurring = makeTask({
      id: "7",
      title: "Reunião semanal",
      dueAt: noon(d1),
      recurrence: {
        rrule: "FREQ=WEEKLY",
        shorthand: "weekly",
      } as Task["recurrence"],
    });
    let total = 1;
    let list = days.map((date) => ({
      date,
      tasks: date === d1 ? [{ ...recurring, reason: "due" }] : [],
    }));
    const rolledDue = noon(addDays(today, 40));
    const api = await show(<UpcomingPage />, {
      "GET /api/v1/views/mine/upcoming": () => ({ days: list, total }),
      "POST /api/v1/tasks/:id/complete": () => {
        total = 0;
        list = list.map((d) => ({ ...d, tasks: [] }));
        return {
          task: { ...recurring, dueAt: rolledDue },
          rolled: { nextDueAt: rolledDue },
        };
      },
    });
    const link = await screen.findByRole("link", { name: "Reunião semanal" });
    await act(async () =>
      fireEvent.click(
        within(link.closest("li") as HTMLElement).getByRole("checkbox"),
      ),
    );
    const reads = () =>
      api.calls.filter((c) => c.path === "/api/v1/views/mine/upcoming").length;
    await waitFor(() => expect(reads()).toBeGreaterThan(1));
    await act(async () => {});
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Reunião semanal" }),
      ).toBeNull(),
    );
    // NOTE: fazer-ai/projects#1343. The days say it by themselves; the Gantt, which has none to draw,
    // says it with the empty state.
    expect(headings()).toHaveLength(7);
    expect(screen.getAllByText(/^(no tasks|nenhuma tarefa)$/)).toHaveLength(7);
    await act(async () => navigateTo?.("/?layout=gantt"));
    expect(
      await screen.findByText(
        /^(A clear week ahead|Nada nos próximos 7 dias)$/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Reunião semanal, / }),
    ).toBeNull();
  });

  test("a daily task that rolls into the next day of the window is an ordinary row there (fazer-ai/projects#547)", async () => {
    const daily = makeTask({
      id: "8",
      title: "Regar as plantas",
      dueAt: noon(d1),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
    const d2 = days[1] as string;
    let dueOn = d1;
    const api = await show(<UpcomingPage />, {
      "GET /api/v1/views/mine/upcoming": () => ({
        days: days.map((date) => ({
          date,
          tasks:
            date === dueOn
              ? [{ ...daily, dueAt: noon(dueOn), reason: "due" }]
              : [],
        })),
        total: 1,
      }),
      "POST /api/v1/tasks/:id/complete": () => {
        dueOn = d2;
        return {
          task: { ...daily, dueAt: noon(d2) },
          rolled: { previousDueAt: daily.dueAt, nextDueAt: noon(d2) },
        };
      },
    });
    const link = await screen.findByRole("link", { name: "Regar as plantas" });
    await act(async () =>
      fireEvent.click(
        within(link.closest("li") as HTMLElement).getByRole("checkbox"),
      ),
    );
    const reads = () =>
      api.calls.filter((c) => c.path === "/api/v1/views/mine/upcoming").length;
    await waitFor(() => expect(reads()).toBeGreaterThan(1));
    await act(async () => {});
    const second = headings()[1] as string;
    const row = within(region(new RegExp(`^${second}$`)))
      .getByRole("link", { name: "Regar as plantas" })
      .closest("li") as HTMLElement;
    expect(row).not.toHaveAttribute("data-kept");
    expect(row.querySelector("[data-kept-note]")).toBeNull();
    expect(
      within(row).getByRole("link", { name: "Regar as plantas" }).className,
    ).toContain("text-text-primary");
  });

  test("a week with nothing is its seven days at zero, each with its ghost row, and no empty state", async () => {
    await show(<UpcomingPage />, {
      "GET /api/v1/views/mine/upcoming": () => ({
        days: days.map((date) => ({ date, tasks: [] })),
        total: 0,
      }),
    });
    await waitFor(() => expect(headings()).toHaveLength(7));
    expect(screen.getAllByText(/^(no tasks|nenhuma tarefa)$/)).toHaveLength(7);
    expect(
      screen.queryByText(/^(A clear week ahead|Nada nos próximos 7 dias)$/),
    ).toBeNull();
    expect(
      screen.getAllByRole("button", { name: /^(New task|Nova tarefa)$/ }),
    ).toHaveLength(7);
  });

  test("a window cut at the server's shared page limit says the page shows only part", async () => {
    await show(<UpcomingPage />, {
      "GET /api/v1/views/mine/upcoming": () => ({ ...upcoming(), total: 600 }),
    });
    await screen.findByRole("link", { name: "Ligar para o contador" });
    // NOTE: the board's own line, found by its role and element rather than its interpolated text.
    expect(document.querySelector('p[role="status"]')).not.toBeNull();
  });
});

// NOTE: fazer-ai/projects#547. A recurring task completed from a list rolls to its next occurrence
// and is judged against the list like any other open task: where the reread leaves it out it
// leaves, as a one-off task does, and the toast is what says when it comes back; where the reread
// still lists it, it is an ordinary row on its new date.
describe("a completed recurring task's row goes with the list (fazer-ai/projects#547)", () => {
  const daily = (id: string, title: string) =>
    makeTask({
      id,
      title,
      dueAt: noon(today),
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
    });
  function SidebarToday() {
    return (
      <output data-sidebar-today>{navCount(useViewCounts(), "today")}</output>
    );
  }
  // NOTE: a server that rolls a recurring task to tomorrow (out of Today), closes a one-off one, and
  // takes a roll back on reopen; Today, its counts and the sidebar's counts follow.
  async function openToday(tasks: Task[]) {
    const state = new Map<string, Task>(tasks.map((task) => [task.id, task]));
    const listed = () =>
      tasks
        .map((task) => state.get(task.id) as Task)
        .filter((task) => task.isOpen && task.dueAt === noon(today));
    const api = await show(
      <>
        <TodayPage />
        <SidebarToday />
      </>,
      {
        "GET /api/v1/views/counts": () => ({
          ...COUNTS,
          today: listed().length,
          todayTotal: listed().length,
        }),
        "GET /api/v1/views/mine/today": () => ({
          overdue: [],
          today: listed().map((task) => ({ ...task, reason: "due" })),
          inProgress: [],
          counts: {
            overdue: 0,
            today: listed().length,
            todayTotal: listed().length,
            inProgress: 0,
          },
          total: listed().length,
        }),
        "GET /api/v1/tasks/:id": (call: FakeCall) =>
          state.get(call.path.split("/").at(-1) as string),
        "POST /api/v1/tasks/:id/complete": (call: FakeCall) => {
          const id = call.path.split("/").at(-2) as string;
          const task = state.get(id) as Task;
          if (!task.recurrence) {
            state.set(id, {
              ...task,
              isOpen: false,
              doneAt: new Date().toISOString(),
            });
            return { task: state.get(id), completionId: `c${id}` };
          }
          const next = noon(addDays(today, 1));
          state.set(id, { ...task, dueAt: next });
          return {
            task: state.get(id),
            rolled: { previousDueAt: task.dueAt, nextDueAt: next },
            completionId: `c${id}`,
          };
        },
        "POST /api/v1/tasks/:id/reopen": (call: FakeCall) => {
          const id = call.path.split("/").at(-2) as string;
          const task = state.get(id) as Task;
          state.set(id, { ...task, dueAt: noon(today) });
          return state.get(id);
        },
      },
    );
    await screen.findByRole("link", { name: tasks[0]?.title });
    return api;
  }
  const reads = (api: { calls: FakeCall[] }) =>
    api.calls.filter((c) => c.path === "/api/v1/views/mine/today").length;
  async function through(api: { calls: FakeCall[] }, action: () => unknown) {
    const before = reads(api);
    await act(async () => {
      await action();
    });
    await waitFor(() => expect(reads(api)).toBeGreaterThan(before));
    await act(async () => {});
  }
  const rowOf = (title: string) =>
    screen.getByRole("link", { name: title }).closest("li") as HTMLElement;
  const check = (title: string) => () =>
    fireEvent.click(within(rowOf(title)).getByRole("checkbox"));
  const todayChip = () =>
    within(
      region(/^(Today|Hoje)$/).querySelector("header") as HTMLElement,
    ).getByText(/^\d+$/).textContent;
  const tabTotal = () => /\((\d+)\)/.exec(document.title)?.[1];
  const sidebarToday = () =>
    document.querySelector("[data-sidebar-today]")?.textContent;
  const rowsInToday = () =>
    region(/^(Today|Hoje)$/).querySelectorAll("li[data-task-id]");

  test("a daily task completed in Today leaves once the reread leaves it out, and the toast says when it comes back", async () => {
    const api = await openToday([
      daily("91", "Revisar a caixa de entrada"),
      makeTask({ id: "92", title: "Pagar o DAS", dueAt: noon(today) }),
    ]);
    await through(api, check("Revisar a caixa de entrada"));
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Revisar a caixa de entrada" }),
      ).toBeNull(),
    );
    expect(document.querySelector("[data-kept]")).toBeNull();
    expect(document.querySelector("[data-kept-note]")).toBeNull();
    expect(
      screen.getAllByText(/(\. Next: |\. Próxima: )/).length,
    ).toBeGreaterThan(0);
  });

  test("the group's chip, the tab title's total and the sidebar count exactly the rows left", async () => {
    const api = await openToday([
      daily("93", "Revisar a caixa de entrada"),
      daily("94", "Regar as plantas"),
      makeTask({ id: "95", title: "Pagar o DAS", dueAt: noon(today) }),
    ]);
    await waitFor(() => expect(sidebarToday()).toBe("3"));
    await through(api, check("Revisar a caixa de entrada"));
    await through(api, check("Pagar o DAS"));
    await waitFor(() => expect(sidebarToday()).toBe("1"));
    expect(todayChip()).toBe("1");
    await waitFor(() => expect(tabTotal()).toBe("1"));
    expect(rowsInToday()).toHaveLength(1);
    expect(rowOf("Regar as plantas")).not.toHaveAttribute("data-kept");
  });

  test("the toast's Undo brings the row back once the reread lists it, an ordinary row", async () => {
    const api = await openToday([daily("96", "Revisar a caixa de entrada")]);
    await through(api, check("Revisar a caixa de entrada"));
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Revisar a caixa de entrada" }),
      ).toBeNull(),
    );
    await through(api, () =>
      fireEvent.click(
        screen
          .getAllByRole("button", { name: /^(Undo|Desfazer)$/ })
          .at(-1) as HTMLElement,
      ),
    );
    await waitFor(() =>
      expect(api.calls.some((c) => c.path === "/api/v1/tasks/96/reopen")).toBe(
        true,
      ),
    );
    const row = await waitFor(() => rowOf("Revisar a caixa de entrada"));
    expect(row).not.toHaveAttribute("data-kept");
    expect(rowsInToday()).toHaveLength(1);
  });
});
