/// <reference lib="dom" />
import {
  afterEach,
  describe,
  expect,
  jest,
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
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import {
  navCount,
  TasksLiveProvider,
} from "@/client/contexts/TasksLiveContext";
import { NAV_ITEMS } from "@/client/lib/navigation";
import { REVIEWS_PATHS } from "@/client/lib/reviews";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { ReviewsPage } from "@/client/pages/ReviewsPage";
import { type FakeCall, installFakeApi, reply } from "../utils/fakeApi";
import { fakeTimersAtMidday, holdMidday, MIDDAY } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

holdMidday();

// NOTE: fazer-ai/projects#259. The Reviews page: the two lists of `GET /views/reviews` as two
// tabs, each a page of its own, with the rows and the mark of Today's sections
// (the same `ReviewQueue`). Its toolbar is the tabs and the search, and nothing else.

const TZ = "America/Sao_Paulo";

// NOTE: fazer-ai/projects#1285. The page waits a moment after the last keystroke before the search
// reaches the address; that wait runs on a fake clock here, so what a test then waits for is the read
// and its render, not a real timer that a slow runner stretches past the wait's ceiling.
function search(field: HTMLElement, value: string) {
  fakeTimersAtMidday();
  try {
    fireEvent.change(field, { target: { value } });
    act(() => {
      jest.runOnlyPendingTimers();
    });
  } finally {
    jest.useRealTimers();
    setSystemTime(MIDDAY);
  }
}
const ME = { user: { id: "1", handle: "gabriel", timezone: TZ } };
const COUNTS = {
  overdue: 0,
  today: 0,
  todayTotal: 2,
  inProgress: 0,
  upcoming: 0,
  mine: 0,
  noDate: 0,
  awaitingReview: 2,
  waitingOnOthers: 1,
};
const gabriel = {
  id: "1",
  handle: "gabriel",
  name: "Gabriel",
  kind: "HUMAN",
  ownerId: null,
};
const lucas = {
  id: "2",
  handle: "lucas",
  name: "Lucas",
  kind: "HUMAN",
  ownerId: null,
};
const under = (
  overrides: Partial<Task>,
  approver: typeof gabriel,
  requestedBy: typeof gabriel,
) =>
  makeTask({
    ...overrides,
    review: {
      id: `5${overrides.id}`,
      approver: { ...approver, avatarUrl: null },
      requestedBy,
      requestedAt: new Date(Date.now() - 60_000).toISOString(),
      note: null,
    },
  } as Partial<Task>);

const MINE = [
  under({ id: "1", title: "Contrato" }, gabriel, lucas),
  under({ id: "2", title: "Proposta" }, gabriel, lucas),
];
const THEIRS = [under({ id: "3", title: "Relatório" }, lucas, gabriel)];

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
  localStorage.clear();
  document.title = "";
});

function Shell({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MeContext.Provider
          value={{ me: ME as never, timezone: TZ, refresh: async () => {} }}
        >
          <TasksLiveProvider enabled socket={null}>
            {children}
          </TasksLiveProvider>
        </MeContext.Provider>
      </TooltipPrimitive.Provider>
    </ToastProvider>
  );
}

const lists = (call: FakeCall) => {
  const all = call.query.get("waitingOn") === "me" ? MINE : THEIRS;
  const filter = JSON.parse(call.query.get("filter") ?? "null") as {
    value: string;
  } | null;
  const data = all.filter(
    (task) => !filter || task.title.toLowerCase().includes(filter.value),
  );
  return { data, total: data.length, limit: 200, offset: 0 };
};

function show(
  entry: string,
  routes: Parameters<typeof installFakeApi>[0] = {},
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => COUNTS,
    "GET /api/v1/views/reviews": lists,
    ...routes,
  });
  restore = api.restore;
  const router = createMemoryRouter(
    [
      {
        path: REVIEWS_PATHS.me,
        element: (
          <Shell>
            <ReviewsPage side="me" />
          </Shell>
        ),
      },
      {
        path: REVIEWS_PATHS.others,
        element: (
          <Shell>
            <ReviewsPage side="others" />
          </Shell>
        ),
      },
    ],
    { initialEntries: [entry] },
  );
  render(<RouterProvider router={router} />);
  return { api, router };
}

const titles = () =>
  screen
    .getAllByRole("listitem")
    .map((row) => within(row).getAllByRole("link")[0]?.textContent);

describe("the Reviews page", () => {
  test("opens on what waits on me, oldest first, with how many, and names the page with the sidebar's number", async () => {
    show(REVIEWS_PATHS.me);
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: /^(Reviews|Revisões)$/,
      }),
    ).toBeInTheDocument();
    await waitFor(() => expect(titles()).toEqual(["Contrato", "Proposta"]));
    expect(document.querySelector("[data-review-count]")?.textContent).toMatch(
      /^2 /,
    );
    await waitFor(() =>
      expect(document.title).toMatch(/^(Reviews|Revisões) \(2\)/),
    );
    const tabs = within(screen.getByRole("navigation", { name: /./ }));
    expect(
      tabs.getByRole("link", {
        name: /^(Waiting on me|Esperando por mim) \(2\)$/,
      }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      tabs.getByRole("link", {
        name: /^(Waiting on others|Esperando pelos outros) \(1\)$/,
      }),
    ).not.toHaveAttribute("aria-current");
  });

  test("the other tab is its own address and lists what waits on others", async () => {
    const { router } = show(REVIEWS_PATHS.me);
    await waitFor(() => expect(titles()).toEqual(["Contrato", "Proposta"]));
    fireEvent.click(
      screen.getAllByRole("link", {
        name: /^(Waiting on others|Esperando pelos outros)/,
      })[0] as HTMLElement,
    );
    await waitFor(() => expect(titles()).toEqual(["Relatório"]));
    expect(router.state.location.pathname).toBe(REVIEWS_PATHS.others);
    // NOTE: a list of its own page is open, never collapsed as Today's "Waiting" is.
    expect(document.querySelector("[data-review-queue] > header")).toBeNull();
  });

  test("the search is in the address, narrows the list by the API, and the number follows the list", async () => {
    const { api, router } = show(`${REVIEWS_PATHS.me}?q=contr`);
    await waitFor(() => expect(titles()).toEqual(["Contrato"]));
    expect(document.querySelector("[data-review-count]")?.textContent).toMatch(
      /^1 /,
    );
    const asked = api.calls
      .filter((call) => call.path === "/api/v1/views/reviews")
      .at(-1);
    expect(asked?.query.get("filter")).toBe(
      JSON.stringify({ field: "text", op: "contains", value: "contr" }),
    );
    // NOTE: a tab's number is its whole list's, so it is not shown over a narrowed one.
    expect(
      screen.getAllByRole("link", {
        name: /^(Waiting on me|Esperando por mim)$/,
      }),
    ).not.toHaveLength(0);
    // NOTE: the page's own number is the sidebar's, whatever is typed.
    await waitFor(() => expect(document.title).toMatch(/\(2\)/));
    const field = screen.getByRole("searchbox");
    expect(field).toHaveValue("contr");
    search(field, "prop");
    await waitFor(() => expect(titles()).toEqual(["Proposta"]));
    await waitFor(() => expect(router.state.location.search).toBe("?q=prop"));
    // NOTE: and it goes along to the other tab.
    expect(
      screen
        .getAllByRole("link", {
          name: /^(Waiting on others|Esperando pelos outros)/,
        })[0]
        ?.getAttribute("href"),
    ).toBe(`${REVIEWS_PATHS.others}?q=prop`);
  });

  test("nothing waiting, and nothing found, each say so; a read that failed offers to try again", async () => {
    let fail = false;
    let empty = true;
    show(REVIEWS_PATHS.me, {
      "GET /api/v1/views/reviews": (call) =>
        fail
          ? reply(500, { error: "boom" })
          : empty
            ? { data: [], total: 0, limit: 200, offset: 0 }
            : lists(call),
    });
    expect(
      await screen.findByText(
        /^(Nothing is waiting on your review|Nada esperando a sua revisão)$/,
      ),
    ).toBeInTheDocument();
    expect(document.querySelector("[data-review-queue] ul")).toBeNull();
    // NOTE: the search is an icon until it is used, as on a board.
    fireEvent.click(screen.getByRole("button", { name: /^(Filter|Filtrar)/ }));
    search(screen.getByRole("searchbox"), "zzz");
    expect(
      await screen.findByText(
        /^(No request matches the search|Nenhum pedido corresponde à busca)$/,
      ),
    ).toBeInTheDocument();
    cleanup();
    restore?.();
    fail = true;
    show(REVIEWS_PATHS.others, {
      "GET /api/v1/views/reviews": (call) =>
        fail ? reply(500, { error: "boom" }) : lists(call),
    });
    const retry = await screen.findByRole("button", {
      name: /(Retry|Try again|Tentar)/i,
    });
    fail = false;
    empty = false;
    fireEvent.click(retry);
    await waitFor(() => expect(titles()).toEqual(["Relatório"]));
  });

  test("a list longer than a page is read to its end", async () => {
    const many = Array.from({ length: 203 }, (_, index) =>
      under(
        { id: String(index + 1), title: `Pedido ${index + 1}` },
        gabriel,
        lucas,
      ),
    );
    const offsets: number[] = [];
    show(REVIEWS_PATHS.me, {
      "GET /api/v1/views/reviews": (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        offsets.push(offset);
        return {
          data: many.slice(offset, offset + 200),
          total: many.length,
          limit: 200,
          offset,
        };
      },
    });
    await waitFor(() =>
      expect(screen.getAllByRole("listitem")).toHaveLength(203),
    );
    expect(offsets).toContain(200);
    expect(document.querySelector("[data-review-count]")?.textContent).toMatch(
      /^203 /,
    );
  });

  test("approving a recurring task from the page: its row leaves with the request, as in Today (fazer-ai/projects#547)", async () => {
    const DUE = "2030-12-01T12:00:00-03:00";
    const NEXT = "2030-12-02T12:00:00-03:00";
    const task = under(
      {
        id: "1",
        title: "Fechamento do mês",
        dueAt: DUE,
        recurrence: {
          rrule: "FREQ=DAILY",
          shorthand: "daily",
          dtstart: "2030-12-01",
          timezone: TZ,
          offsetDays: 0,
          mode: "CALENDAR",
          lastRolledAt: null,
        },
      } as Partial<Task>,
      gabriel,
      lucas,
    );
    const server = { listed: [task] };
    const rolled = {
      ...task,
      review: null,
      dueAt: NEXT,
      updatedAt: "2099-01-01T00:00:00.000Z",
    };
    const { api } = show(REVIEWS_PATHS.me, {
      "GET /api/v1/views/reviews": () => ({
        data: server.listed,
        total: server.listed.length,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/review/approve": () => {
        server.listed = [];
        return {
          task: rolled,
          rolled: { previousDueAt: DUE, nextDueAt: NEXT },
          completionId: "9",
        };
      },
      "GET /api/v1/tasks/:id": () => rolled,
    });
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Fechamento/ }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Fechamento do mês" }),
      ).toBeNull(),
    );
    expect(document.querySelector("[data-kept]")).toBeNull();
    expect(
      await screen.findByText(
        /Nothing is waiting on your review|Nada esperando a sua revisão/,
      ),
    ).toBeInTheDocument();
  });
});

// NOTE: the sidebar's item, and its number: what waits on me, the `awaitingReview` of the counters.
test("the sidebar has Reviews, counting what waits on me", () => {
  const item = NAV_ITEMS.find((each) => each.to === REVIEWS_PATHS.me);
  expect(item).toMatchObject({ labelKey: "nav.reviews", countKey: "reviews" });
  expect(navCount(COUNTS as never, "reviews")).toBe(2);
  expect(navCount(undefined, "reviews")).toBeUndefined();
});
