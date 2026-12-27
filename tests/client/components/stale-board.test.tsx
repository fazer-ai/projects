/// <reference lib="dom" />

// fazer-ai/projects#263. A board's reread that fails after a write left the list from before the
// write on screen, with nothing saying so: a recurring task completed on Today kept its row, its
// "Today" chip and the group's count until some later read succeeded. The list shown is still the
// last successful read (`last-successful-read.test.tsx`), and the counts are still the server's
// (#224); what changes is that the board says the list may be out of date and offers to read it
// again.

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
import { type ReactNode, useState } from "react";
import { MemoryRouter } from "react-router";
import { TaskBoard } from "@/client/components/board/TaskBoard";
import { TodayScope as TodayPage } from "@/client/components/myTasks/TodayScope";
import { UpcomingScope as UpcomingPage } from "@/client/components/myTasks/UpcomingScope";
import { NavGuardProvider } from "@/client/components/NavGuard";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import { SavedViewsProvider } from "@/client/contexts/SavedViewsContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import type { LivePace } from "@/client/lib/livePacer";
import { PROJECT_BOARD_DEFAULTS, projectFilter } from "@/client/lib/taskBoard";
import { addDays, todayIn, zonedIso } from "@/client/lib/taskDates";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import type { Status, Task } from "@/client/lib/tasks";
import { installFakeApi, reply } from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import { holdMidday, MIDDAY } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";
import { raiseWaitCeiling } from "../utils/waitCeiling";

holdMidday();

const TZ = "America/Sao_Paulo";
const today = todayIn(TZ, MIDDAY);
const tomorrow = addDays(today, 1);
const COUNTS = { overdue: 0, today: 0, inProgress: 0, upcoming: 0 };
const noon = (date: string) => zonedIso(date, "12:00", TZ);
const STALE = /may be out of date/i;
// NOTE: Radix Toast copies a toast's text into a visually hidden `aria-live` announcer for screen
// readers, and since @radix-ui/react-toast 1.3 that copy is there again when the toast updates (a
// Retry that fails again): the notice is the toast itself, so the announcer is left out.
const VISIBLE = { ignore: "script, style, [aria-live]" };

// NOTE: fazer-ai/projects#669. The hold of a 429 runs on the real clock from the answer, and Retry has
// to be pressed inside it: at 400 ms a loaded machine drew the notice after the hold was over.
const HELD: LivePace = { burst: 1000, refillMs: 1, rateLimitedMs: 2500 };

// NOTE: the notice comes after a chain of reads, which a loaded machine takes over 1 s to answer.
raiseWaitCeiling();

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
});

function Providers({
  children,
  pace = UNPACED,
  entry = "/",
}: {
  children: ReactNode;
  pace?: LivePace;
  entry?: string;
}) {
  return (
    <MemoryRouter initialEntries={[entry]}>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: undefined, timezone: TZ, refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={null} pace={pace}>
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
  pace?: LivePace,
  entry?: string,
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => COUNTS,
    "GET /api/v1/statuses": () => ({ data: [] }),
    "GET /api/v1/saved-views": () => ({ data: [] }),
    ...routes,
  });
  restore = api.restore;
  render(
    <Providers pace={pace} entry={entry}>
      {page}
    </Providers>,
  );
  await act(async () => {});
  return api;
}

// NOTE: a toast on screen, not one closing nor the copy Radix reads out in a region of its own.
const openToast = (text: RegExp) =>
  [...document.querySelectorAll('li[data-state="open"]')].some((li) =>
    text.test(li.textContent ?? ""),
  );

// NOTE: whether the open notice offers Retry.
const offersRetry = () =>
  [...document.querySelectorAll('li[data-state="open"]')].some(
    (li) =>
      STALE.test(li.textContent ?? "") &&
      [...li.querySelectorAll("button")].some(
        (button) => button.textContent?.trim() === "Retry",
      ),
  );

const reads = (api: ReturnType<typeof installFakeApi>, path: string) =>
  api.calls.filter((call) => call.method === "GET" && call.path === path)
    .length;

const recurring = makeTask({
  id: "1",
  title: "Bravo",
  dueAt: noon(today),
  recurrence: {
    rrule: "FREQ=DAILY",
    shorthand: "daily",
  } as Task["recurrence"],
});
const other = makeTask({ id: "2", title: "Alfa", dueAt: noon(today) });

const todayList = (tasks: Task[]) => ({
  overdue: [],
  today: tasks.map((task) => ({ ...task, reason: "due" })),
  inProgress: [],
  counts: { overdue: 0, today: tasks.length, inProgress: 0 },
});

// NOTE: Today with a recurring task, its first read answered, every reread after it answered by
// `reread` until the test says otherwise.
async function todayWithRecurring(reread: () => unknown, pace?: LivePace) {
  const state = { failing: true, rolled: false };
  const api = await show(
    <TodayPage />,
    {
      "GET /api/v1/views/mine/today": () => {
        if (state.rolled && state.failing) return reread();
        return todayList(state.rolled ? [other] : [other, recurring]);
      },
      "POST /api/v1/tasks/:id/complete": () => {
        state.rolled = true;
        const next = { ...recurring, dueAt: noon(tomorrow) };
        return {
          task: next,
          rolled: { previousDueAt: recurring.dueAt, nextDueAt: next.dueAt },
        };
      },
    },
    pace,
  );
  return { api, state };
}

async function completeBravo(api: ReturnType<typeof installFakeApi>) {
  const checkbox = await screen.findByRole("checkbox", { name: /Bravo/ });
  fireEvent.click(checkbox);
  await waitFor(() => expect(api.writes()).toHaveLength(1));
}

describe("a board whose reread fails after a write says so", () => {
  test("completing a recurring task on Today while the reread answers 503", async () => {
    const { api } = await todayWithRecurring(() =>
      reply(503, { error: "Service unavailable" }),
    );
    expect(screen.queryByText(STALE, VISIBLE)).toBeNull();

    await completeBravo(api);

    expect(await screen.findByText(STALE, VISIBLE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Retry$/ })).toBeEnabled();
    // NOTE: still the last successful read, with the server's counts (#224): nothing is guessed.
    expect(screen.getByRole("link", { name: "Bravo" })).toBeInTheDocument();
  });

  test("the notice is a warning", async () => {
    const { api } = await todayWithRecurring(() =>
      reply(503, { error: "Service unavailable" }),
    );
    await completeBravo(api);

    const notice = await screen.findByText(STALE, VISIBLE);

    expect(notice.closest("li")?.querySelector(".text-warning")).not.toBeNull();
  });

  test("completing a recurring task on Today while nobody answers the reread", async () => {
    const { api } = await todayWithRecurring(() => {
      throw new TypeError("Failed to fetch");
    });

    await completeBravo(api);

    expect(await screen.findByText(STALE, VISIBLE)).toBeInTheDocument();
  });

  test("Retry reads every view again, and a read that lands clears the notice", async () => {
    const { api, state } = await todayWithRecurring(() =>
      reply(503, { error: "Service unavailable" }),
    );
    await completeBravo(api);
    await screen.findByText(STALE, VISIBLE);
    const lists = reads(api, "/api/v1/views/mine/today");
    const counts = reads(api, "/api/v1/views/counts");

    state.failing = false;
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));

    await waitFor(() =>
      expect(reads(api, "/api/v1/views/mine/today")).toBe(lists + 1),
    );
    await waitFor(() => expect(screen.queryByText(STALE, VISIBLE)).toBeNull());
    // NOTE: the sidebar's counters are one of the reads a full round runs, so they are not left
    // behind the list.
    expect(reads(api, "/api/v1/views/counts")).toBeGreaterThan(counts);
    // NOTE: the read that landed leaves out Bravo, rolled to tomorrow, so its row is gone
    // (fazer-ai/projects#547).
    expect(document.querySelector('[data-task-id="1"]')).toBeNull();
  });

  test("a Retry that fails again keeps the notice", async () => {
    const { api } = await todayWithRecurring(() =>
      reply(503, { error: "Service unavailable" }),
    );
    await completeBravo(api);
    await screen.findByText(STALE, VISIBLE);
    const lists = reads(api, "/api/v1/views/mine/today");

    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));

    await waitFor(() =>
      expect(reads(api, "/api/v1/views/mine/today")).toBe(lists + 1),
    );
    await act(async () => {});
    expect(screen.getByText(STALE, VISIBLE)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Retry$/ })).toBeEnabled();
  });

  test("any later reread that lands clears it, without Retry", async () => {
    const { api, state } = await todayWithRecurring(() =>
      reply(503, { error: "Service unavailable" }),
    );
    await completeBravo(api);
    await screen.findByText(STALE, VISIBLE);

    state.failing = false;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => expect(screen.queryByText(STALE, VISIBLE)).toBeNull());
  });

  test("any write on any board: postponing on Next 7 days while its reread fails", async () => {
    const task = makeTask({ id: "3", title: "Charlie", dueAt: noon(tomorrow) });
    let listReads = 0;
    const api = await show(<UpcomingPage />, {
      "GET /api/v1/views/mine/upcoming": () => {
        listReads += 1;
        if (listReads > 1) return reply(503, { error: "Service unavailable" });
        return {
          days: [{ date: tomorrow, tasks: [{ ...task, reason: "due" }] }],
        };
      },
      "PATCH /api/v1/tasks/:id": (call) => ({
        ...task,
        ...(call.body as Partial<Task>),
      }),
    });
    const link = await screen.findByRole("link", { name: "Charlie" });
    link.focus();
    fireEvent.keyDown(link, { key: "p" });
    await waitFor(() => expect(api.writes()).toHaveLength(1));

    expect(await screen.findByText(STALE, VISIBLE)).toBeInTheDocument();
  });

  test("a first read that fails keeps the board's own error, with no notice over it", async () => {
    await show(<TodayPage />, {
      "GET /api/v1/views/mine/today": () =>
        reply(503, { error: "Service unavailable" }),
    });

    expect(
      await screen.findByText(/Could not load the tasks/),
    ).toBeInTheDocument();
    expect(screen.queryByText(STALE, VISIBLE)).toBeNull();
  });

  test("Retry under a 429's hold asks for nothing until the hold is over, and the notice stays, saying so", async () => {
    const { api, state } = await todayWithRecurring(
      () => reply(429, { error: "Too many requests" }),
      HELD,
    );
    await completeBravo(api);
    await screen.findByText(STALE, VISIBLE);
    const lists = reads(api, "/api/v1/views/mine/today");

    state.failing = false;
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));
    await act(async () => new Promise((r) => setTimeout(r, 100)));
    expect(reads(api, "/api/v1/views/mine/today")).toBe(lists);
    // NOTE: the list is as stale as before Retry; only a read that lands may take the notice away.
    expect(openToast(/may be out of date.*as soon as the server allows/)).toBe(
      true,
    );
    // NOTE: the read is already asked for; another Retry would only join it.
    expect(offersRetry()).toBe(false);

    await waitFor(
      () => expect(reads(api, "/api/v1/views/mine/today")).toBe(lists + 1),
      { timeout: 15_000 },
    );
    await waitFor(() => expect(screen.queryByText(STALE, VISIBLE)).toBeNull());
  });

  test("under a 429's hold, a read of the statuses that settles does not take the waiting notice back to Retry", async () => {
    // NOTE: Codex r2 on #348. The round after the write reads the tasks (429, which starts the
    // hold) and the statuses, still out when Retry is pressed; when they settle, the notice is
    // raised again, and must keep saying the list waits for the server.
    let statusReads = 0;
    let releaseStatuses = () => {};
    const statusesAnswered = new Promise<void>((r) => {
      releaseStatuses = r;
    });
    const state = { rolled: false, held: true };
    const api = await show(
      <TodayPage />,
      {
        "GET /api/v1/statuses": async () => {
          statusReads += 1;
          if (statusReads > 1) await statusesAnswered;
          return { data: [] };
        },
        "GET /api/v1/views/mine/today": () => {
          if (state.rolled && state.held)
            return reply(429, { error: "Too many requests" });
          return todayList(state.rolled ? [other] : [other, recurring]);
        },
        "POST /api/v1/tasks/:id/complete": () => {
          state.rolled = true;
          const next = { ...recurring, dueAt: noon(tomorrow) };
          return {
            task: next,
            rolled: { previousDueAt: recurring.dueAt, nextDueAt: next.dueAt },
          };
        },
      },
      HELD,
    );
    await completeBravo(api);
    await screen.findByText(STALE, VISIBLE);
    await waitFor(() => expect(statusReads).toBe(2));
    state.held = false;
    const lists = reads(api, "/api/v1/views/mine/today");

    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));
    expect(openToast(/as soon as the server allows/)).toBe(true);
    await act(async () => releaseStatuses());
    await act(async () => new Promise((r) => setTimeout(r, 100)));

    expect(reads(api, "/api/v1/views/mine/today")).toBe(lists);
    expect(openToast(/may be out of date.*as soon as the server allows/)).toBe(
      true,
    );
    expect(offersRetry()).toBe(false);

    await waitFor(
      () => expect(reads(api, "/api/v1/views/mine/today")).toBe(lists + 1),
      { timeout: 15_000 },
    );
    await waitFor(() => expect(openToast(STALE)).toBe(false));
  });

  test("a held Retry whose read then fails brings Retry back, without saying it waits", async () => {
    const answers = [reply(429, { error: "Too many requests" })];
    const { api } = await todayWithRecurring(
      () => answers.shift() ?? reply(503, { error: "Service unavailable" }),
      HELD,
    );
    await completeBravo(api);
    await screen.findByText(STALE, VISIBLE);
    const lists = reads(api, "/api/v1/views/mine/today");

    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));
    expect(offersRetry()).toBe(false);

    await waitFor(
      () => expect(reads(api, "/api/v1/views/mine/today")).toBe(lists + 1),
      { timeout: 15_000 },
    );
    await waitFor(() => expect(offersRetry()).toBe(true));
    expect(openToast(/as soon as the server allows/)).toBe(false);
  });

  test("Retry keeps the notice up while its read is out", async () => {
    const { api, state } = await todayWithRecurring(() =>
      reply(503, { error: "Service unavailable" }),
    );
    await completeBravo(api);
    await screen.findByText(STALE, VISIBLE);
    // NOTE: the read Retry sends is answered only once the test lets it go.
    let release = () => {};
    const answered = new Promise<void>((r) => {
      release = r;
    });
    restore?.();
    // NOTE: every read of the round waits, so none settling raises the notice again on its own.
    const gated = installFakeApi({
      "GET /api/v1/views/counts": async () => {
        await answered;
        return COUNTS;
      },
      "GET /api/v1/statuses": async () => {
        await answered;
        return { data: [] };
      },
      "GET /api/v1/saved-views": () => ({ data: [] }),
      "GET /api/v1/views/mine/today": async () => {
        await answered;
        return todayList([other]);
      },
    });
    restore = gated.restore;
    state.failing = false;

    fireEvent.click(screen.getByRole("button", { name: /^Retry$/ }));
    await waitFor(() =>
      expect(reads(gated, "/api/v1/views/mine/today")).toBe(1),
    );
    await act(async () => new Promise((r) => setTimeout(r, 300)));
    expect(openToast(STALE)).toBe(true);
    // NOTE: no 429 holds this read, so the notice does not say it waits for the server.
    expect(openToast(/as soon as the server allows/)).toBe(false);
    expect(offersRetry()).toBe(true);

    await act(async () => release());
    await waitFor(() => expect(screen.queryByText(STALE, VISIBLE)).toBeNull());
  });

  test("leaving the board takes its notice away", async () => {
    let leave = () => {};
    function Page() {
      const [shown, setShown] = useState(true);
      leave = () => setShown(false);
      return shown ? <TodayPage /> : null;
    }
    const state = { rolled: false };
    const api = await show(<Page />, {
      "GET /api/v1/views/mine/today": () =>
        state.rolled
          ? reply(503, { error: "Service unavailable" })
          : todayList([other, recurring]),
      "POST /api/v1/tasks/:id/complete": () => {
        state.rolled = true;
        const next = { ...recurring, dueAt: noon(tomorrow) };
        return {
          task: next,
          rolled: { previousDueAt: recurring.dueAt, nextDueAt: next.dueAt },
        };
      },
    });
    await completeBravo(api);
    await screen.findByText(STALE, VISIBLE);

    act(() => leave());

    await waitFor(() => expect(screen.queryByText(STALE, VISIBLE)).toBeNull());
  });
});

// NOTE: a board grouped by status draws its columns from the statuses, a read of its own, so a
// failed reread of them leaves those columns as they were too; a board grouped any other way does
// not use them, and is not stale for them.
describe("the statuses a status-grouped board draws its columns from", () => {
  const status = (
    id: string,
    name: string,
    category: Status["category"],
  ): Status => ({
    id,
    workflowId: "1",
    name,
    category,
    color: null,
    sortOrder: Number(id) * 1024,
    isDefault: id === "2",
    externalId: null,
  });
  const STATUSES = [
    status("2", "A fazer", "TODO"),
    status("6", "Concluído", "DONE"),
  ];
  const task = makeTask({ id: "5", title: "Delta", projectId: "8" });

  async function project(
    entry: string,
    statuses: (n: number) => unknown,
  ): Promise<ReturnType<typeof installFakeApi>> {
    let statusReads = 0;
    return show(
      <NavGuardProvider>
        <TaskBoard
          baseFilter={projectFilter("8")}
          defaults={PROJECT_BOARD_DEFAULTS}
          projectId="8"
          showProject={false}
        />
      </NavGuardProvider>,
      {
        "GET /api/v1/statuses": () => statuses(++statusReads),
        "GET /api/v1/people": () => ({ data: [] }),
        "GET /api/v1/labels": () => ({ data: [] }),
        "POST /api/v1/tasks/search": () => ({
          data: [task],
          total: 1,
          limit: 200,
          offset: 0,
        }),
      },
      undefined,
      entry,
    );
  }
  const failingAfterFirst = (n: number) =>
    n === 1 ? { data: STATUSES } : reply(503, { error: "Service unavailable" });
  const reread = async (api: ReturnType<typeof installFakeApi>) => {
    const before = reads(api, "/api/v1/statuses");
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() =>
      expect(reads(api, "/api/v1/statuses")).toBeGreaterThan(before),
    );
    await act(async () => {});
  };

  test("grouped by status, a failed reread of the statuses says so", async () => {
    const api = await project("/p/8?group=status", failingAfterFirst);
    await screen.findByRole("link", { name: "Delta" });

    await reread(api);

    expect(await screen.findByText(STALE, VISIBLE)).toBeInTheDocument();
  });

  test("grouped any other way, a failed reread of the statuses says nothing", async () => {
    const api = await project("/p/8", failingAfterFirst);
    await screen.findByRole("link", { name: "Delta" });

    await reread(api);

    expect(screen.queryByText(STALE, VISIBLE)).toBeNull();
  });

  test("grouped by status, statuses that never loaded keep the board's error, with no notice", async () => {
    await project("/p/8?group=status", () =>
      reply(503, { error: "Service unavailable" }),
    );

    expect(
      await screen.findByText(/Could not load the tasks/),
    ).toBeInTheDocument();
    expect(screen.queryByText(STALE, VISIBLE)).toBeNull();
  });
});
