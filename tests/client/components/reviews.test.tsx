/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeAll,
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
import { type ReactNode, useState } from "react";
import { MemoryRouter } from "react-router";
import { NotificationItem } from "@/client/components/notifications/NotificationItem";
import { ReviewQueue } from "@/client/components/reviews/ReviewQueue";
import { ToastProvider } from "@/client/components/Toast";
import { TaskReview } from "@/client/components/tasks/TaskReview";
import { TaskRow } from "@/client/components/tasks/TaskRow";
import { MeContext } from "@/client/contexts/MeContext";
import {
  NotificationsProvider,
  useNotificationsLive,
} from "@/client/contexts/NotificationsContext";
import {
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import {
  offerCommentsCount,
  resetCommentCountsForTests,
} from "@/client/lib/commentCounts";
import { holdNudge } from "@/client/lib/nudgeHolds";
import {
  daysWaiting,
  reviewSinceParts,
  reviewWaitParts,
} from "@/client/lib/reviews";
import { shortDateTime } from "@/client/lib/taskDates";
import {
  approveTaskReview,
  cancelTaskReview,
  getTaskSnapshot,
  isTaskBusy,
  patchFields,
  requestTaskReview,
  requestTaskReviewChanges,
  resetTaskMutationsForTests,
} from "@/client/lib/taskMutations";
import { tick as partsTick } from "@/client/lib/taskParts";
import type { Task } from "@/client/lib/tasks";
import { installFakeApi, reply } from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import { fakeTimersAtMidday } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";

// NOTE: fazer-ai/projects#259 on the screen: the mark a task under review carries on every row, the
// two sections of Today, and the part of the task panel that asks, answers and cancels.

const TZ = "America/Sao_Paulo";
const ME = { user: { id: "1", handle: "gabriel", timezone: TZ } };
const DAY = 86_400_000;
const COUNTS = {
  overdue: 0,
  today: 0,
  todayTotal: 0,
  inProgress: 0,
  upcoming: 0,
  mine: 0,
  noDate: 0,
  awaitingReview: 0,
  waitingOnOthers: 0,
};

const gabriel = {
  id: "1",
  handle: "gabriel",
  name: "Gabriel",
  kind: "HUMAN",
  ownerId: null as string | null,
};
const lucas = {
  id: "2",
  handle: "lucas",
  name: "Lucas",
  kind: "HUMAN",
  ownerId: null,
};
const ana = {
  id: "3",
  handle: "ana",
  name: "Ana",
  kind: "HUMAN",
  ownerId: null,
};

// NOTE: fazer-ai/projects#477. A request's wait is counted in dates on the reader's calendar, and
// `review` dates the request from the real clock, a minute before it: in the first minute of a
// day, or in a run that crosses midnight between building a fixture and reading it, "3 days" read
// as 4. The describes that read the wait from the clock pin it here, for the whole describe (a
// `beforeAll`/`afterAll` pair, which the clock guard allows), to a noon far from both midnights.
const PINNED_NOW = new Date("2026-10-15T12:00:00-03:00");
function pinClock(): void {
  beforeAll(() => {
    setSystemTime(PINNED_NOW);
  });
  afterAll(() => {
    setSystemTime();
  });
}

function review(
  approver: typeof gabriel,
  requestedBy: typeof gabriel,
  daysAgo = 0,
  note: string | null = null,
  onApprove: "complete" | "return" = "complete",
) {
  return {
    id: "50",
    approver: { ...approver, avatarUrl: null },
    requestedBy,
    requestedAt: new Date(Date.now() - daysAgo * DAY - 60_000).toISOString(),
    note,
    onApprove: onApprove as "complete" | "return",
    approverToldToday: false,
    nudgeAvailableAt: null as string | null,
  };
}

const inReview = (
  overrides: Partial<Task>,
  ...args: Parameters<typeof review>
) => makeTask({ ...overrides, review: review(...args) } as Partial<Task>);

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
  localStorage.clear();
});

function Providers({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: ME as never, timezone: TZ, refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              {children}
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>
  );
}

async function show(
  node: ReactNode,
  routes: Parameters<typeof installFakeApi>[0] = {},
) {
  // NOTE: the reader here is Gabriel, and for a request that is with him the row's box approves
  // (fazer-ai/projects#274): the tests that complete from a row answer both routes with the one
  // handler they wrote for the completion, which is what the API does with either.
  const complete = routes["POST /api/v1/tasks/:id/complete"];
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => COUNTS,
    ...(complete ? { "POST /api/v1/tasks/:id/review/approve": complete } : {}),
    ...routes,
  });
  restore = api.restore;
  render(<Providers>{node}</Providers>);
  await act(async () => {});
  return api;
}

// NOTE: Codex r11 on #262. A name goes up to 200 characters, so the row's mark is held to a
// width and the name is what is cut short: the line is in two pieces, the one with the name, which
// gives way, and how long it has waited, which does not. Together they are the same sentence, in
// each language's own order, and the whole of it is what the tooltip says.
describe("the mark's line in two pieces", () => {
  pinClock();
  const t = ((
    _key: string,
    fallback: string,
    values: Record<string, unknown>,
  ) =>
    fallback.replace(/{{(\w+)}}/g, (_, name) => String(values[name]))) as never;
  const made = (daysAgo: number, name: string | null) => ({
    ...review(lucas, gabriel, daysAgo),
    approver: { ...lucas, name, avatarUrl: null },
  });
  const now = PINNED_NOW;

  test("the name ends the first piece and the wait is the second", () => {
    const long = "N".repeat(200);
    expect(reviewWaitParts(made(3, long) as never, now, TZ, t)).toEqual({
      before: "with ",
      lead: `with ${long}`,
      tail: " for 3 days",
      full: `with ${long} for 3 days`,
    });
    expect(reviewWaitParts(made(0, "Lucas") as never, now, TZ, t)).toEqual({
      before: "with ",
      lead: "with Lucas",
      tail: " since today",
      full: "with Lucas since today",
    });
  });

  test("a sentence that puts the name last has no second piece, and one with no name uses the handle", () => {
    const last = ((
      _key: string,
      _fallback: string,
      values: { person: string },
    ) => `há 3 dias com ${values.person}`) as never;
    expect(reviewWaitParts(made(3, "Lucas") as never, now, TZ, last)).toEqual({
      before: "há 3 dias com ",
      lead: "há 3 dias com Lucas",
      tail: "",
      full: "há 3 dias com Lucas",
    });
    expect(reviewWaitParts(made(3, null) as never, now, TZ, t).lead).toBe(
      "with @lucas",
    );
  });

  test("the panel's line cuts around the name and the date, in whatever order the language puts them", () => {
    const at = made(3, "Lucas") as never;
    const date = shortDateTime(
      (at as { requestedAt: string }).requestedAt,
      "en",
      TZ,
      now,
    );
    const since = reviewSinceParts(at, now, TZ, "en", t);
    expect(since).toMatchObject({
      before: { head: "with ", dated: false, tail: "" },
      after: { head: " since ", dated: true, tail: "" },
      date,
      full: `with Lucas since ${date}`,
    });
    const dateFirst = ((
      _key: string,
      _fallback: string,
      values: { person: string; date?: string },
    ) =>
      values.date === undefined
        ? `desde hoje com ${values.person}`
        : `desde ${values.date}, com ${values.person}.`) as never;
    expect(reviewSinceParts(at, now, TZ, "en", dateFirst)).toMatchObject({
      before: { head: "desde ", dated: true, tail: ", com " },
      after: { head: ".", dated: false, tail: "" },
      date,
      full: `desde ${date}, com Lucas.`,
    });
  });
});

// NOTE: fazer-ai/projects#274. How long a request has waited is counted in calendar days on the
// reader's calendar, as the date chips count: 2 days and 13 hours ago, three dates back, is 3.
describe("how long a request has waited", () => {
  const now = new Date("2026-10-10T10:00:00-03:00");
  const asked = (iso: string) => ({ requestedAt: new Date(iso).toISOString() });
  test.each([
    ["earlier today", "2026-10-10T00:05:00-03:00", 0],
    [
      "late yesterday, an hour of the clock ago",
      "2026-10-09T23:55:00-03:00",
      1,
    ],
    [
      "2 days and 13 hours ago, three dates back",
      "2026-10-07T21:00:00-03:00",
      3,
    ],
    ["exactly 48 hours ago", "2026-10-08T10:00:00-03:00", 2],
    ["a clock that is behind", "2026-10-11T10:00:00-03:00", 0],
  ])("%s", (_name, iso, days) => {
    expect(daysWaiting(asked(iso), now, TZ)).toBe(days);
  });

  // NOTE: late in the evening the reader's date is still today's, while UTC's is tomorrow's.
  const evening = new Date("2026-10-10T22:30:00-03:00");
  test.each([
    ["this morning, read at night", "2026-10-10T10:00:00-03:00", 0],
    ["last night, read at night", "2026-10-09T22:45:00-03:00", 1],
  ])("%s", (_name, iso, days) => {
    expect(daysWaiting(asked(iso), evening, TZ)).toBe(days);
  });

  test("the calendar is the reader's", () => {
    const late = asked("2026-10-09T23:30:00-03:00");
    expect(daysWaiting(late, now, TZ)).toBe(1);
    // NOTE: in Tokyo both instants are on the 10th.
    expect(daysWaiting(late, now, "Asia/Tokyo")).toBe(0);
  });
});

// NOTE: fazer-ai/projects#274. For the person a request is with, the row's box approves: the API
// records an approval either way, so the box says so, and it goes through the approval itself,
// which names the request on screen.
describe("the row's box, for the person the request is with", () => {
  test("is named Approve and complete, sends the approval with the request's id, and the toast says approved", async () => {
    const task = inReview({ id: "7", title: "Proposta" }, gabriel, lucas);
    const api = await show(
      <ul>
        <TaskRow task={task} />
      </ul>,
      {
        "POST /api/v1/tasks/:id/review/approve": () => ({
          task: {
            ...task,
            review: null,
            isOpen: false,
            doneAt: "2026-10-09T12:00:00.000Z",
          },
          rolled: null,
        }),
      },
    );
    expect(
      screen.queryByRole("checkbox", { name: /^(Complete|Concluir) / }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /^(Approve and complete|Aprovar e concluir) Proposta$/,
      }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]).toMatchObject({
      path: "/api/v1/tasks/7/review/approve",
      body: { reviewId: "50" },
    });
    expect(
      await screen.findByText(
        /^(Approved and completed #7 “Proposta”|#7 “Proposta” aprovada e concluída)$/,
      ),
    ).toBeInTheDocument();
  });

  test("for anyone else, and for an agent of someone else's, it completes as before", async () => {
    const task = inReview({ id: "7", title: "Proposta" }, lucas, gabriel);
    const api = await show(
      <ul>
        <TaskRow task={task} />
      </ul>,
      {
        "POST /api/v1/tasks/:id/complete": () => ({
          task: { ...task, review: null, isOpen: false },
          rolled: null,
        }),
      },
    );
    fireEvent.click(
      screen.getByRole("checkbox", { name: /^(Complete|Concluir) Proposta$/ }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.path).toBe("/api/v1/tasks/7/complete");
  });

  test("an agent of mine it is with makes the box mine to approve with", async () => {
    const myAgent = {
      id: "9",
      handle: "gabriel-agente",
      name: "Agente",
      kind: "AGENT",
      ownerId: "1",
    };
    await show(
      <ul>
        <TaskRow
          task={inReview({ id: "7", title: "Proposta" }, myAgent, lucas)}
        />
      </ul>,
    );
    expect(
      screen.getByRole("checkbox", {
        name: /^(Approve and complete|Aprovar e concluir) Proposta$/,
      }),
    ).toBeInTheDocument();
  });
});

// NOTE: fazer-ai/projects#259, "Cobrar". Whoever asked has the approver told again, from the task's
// panel and from the notification that says the request still waits.
describe("Cobrar", () => {
  const nudgeButton = () =>
    screen.queryByRole("button", { name: /^(Nudge|Cobrar)$/ });

  test("the panel offers it to whoever asked, sends the request's id and says it went", async () => {
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
    const api = await show(<TaskReview task={mine} onChanged={() => {}} />, {
      "POST /api/v1/tasks/:id/review/nudge": () => ({ task: mine }),
    });
    fireEvent.click(nudgeButton() as HTMLElement);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/tasks/7/review/nudge",
      body: { reviewId: "50" },
    });
    expect(api.writes()[0]?.headers["idempotency-key"] ?? "").not.toBe("");
    const said = await screen.findByText(
      /^(The approver was told again|O aprovador foi avisado de novo)$/,
    );
    // NOTE: a toast's kind is its icon's color.
    expect(said.closest("li")?.firstElementChild).toHaveClass("text-success");
  });

  test("a refusal is said in the API's own words", async () => {
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
    await show(<TaskReview task={mine} onChanged={() => {}} />, {
      "POST /api/v1/tasks/:id/review/nudge": () =>
        reply(409, { error: "O aprovador já foi avisado deste pedido hoje" }),
    });
    fireEvent.click(nudgeButton() as HTMLElement);
    expect(
      await screen.findByText("O aprovador já foi avisado deste pedido hoje"),
    ).toBeInTheDocument();
  });

  test("it is not the approver's to press, nor a stranger's", async () => {
    await show(
      <TaskReview
        task={inReview({ id: "7", title: "Proposta" }, gabriel, lucas)}
        onChanged={() => {}}
      />,
    );
    expect(nudgeButton()).toBeNull();
    cleanup();
    await show(
      <TaskReview
        task={inReview({ id: "8", title: "De outros" }, lucas, ana)}
        onChanged={() => {}}
      />,
    );
    expect(nudgeButton()).toBeNull();
  });

  const notice = (event: string, id: string | null = "50") =>
    ({
      id: "900",
      kind: "review",
      actor: null,
      entityType: "TASK",
      entityId: "7",
      path: "/t/7",
      task: { id: "7", title: "Proposta" },
      project: null,
      excerpt: null,
      dueAt: null,
      readAt: null,
      archivedAt: null,
      createdAt: new Date().toISOString(),
      review: {
        event,
        id,
        approver: null,
        requestedBy: null,
        nudge: event === "stalled" && id ? "available" : null,
      },
    }) as never;

  test("the notification that a request still waits carries it, and only that one", async () => {
    const api = await show(
      <NotificationItem notification={notice("stalled")} onOpen={() => {}} />,
      {
        "POST /api/v1/tasks/:id/review/nudge": () => ({
          task: makeTask({ id: "7" }),
        }),
      },
    );
    expect(
      screen.getByText(
        /^(Your review request is still waiting|Seu pedido de revisão continua esperando)$/,
      ),
    ).toBeInTheDocument();
    fireEvent.click(nudgeButton() as HTMLElement);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]).toMatchObject({
      path: "/api/v1/tasks/7/review/nudge",
      body: { reviewId: "50" },
    });
    for (const other of [
      <NotificationItem
        key="a"
        notification={notice("reminder")}
        onOpen={() => {}}
      />,
      <NotificationItem
        key="b"
        notification={notice("nudged")}
        onOpen={() => {}}
      />,
      <NotificationItem
        key="c"
        notification={notice("stalled", null)}
        onOpen={() => {}}
      />,
      <NotificationItem
        key="d"
        notification={notice("stalled")}
        onOpen={() => {}}
        compact
      />,
    ]) {
      cleanup();
      await show(other);
      expect(nudgeButton()).toBeNull();
    }
  });
});

describe("a task under review on a row", () => {
  pinClock();
  // NOTE: the verifier on #262. The issue says "in review with <person> since <date>": the row
  // says how long, and the day and hour the request was made (on the reader's clock, in the app's
  // own short form) is in the mark's tooltip and in what a screen reader reads; the panel shows it.
  test("the day and hour it was asked is in the mark's tooltip and in its text for a screen reader", async () => {
    const asked = {
      ...review(lucas, gabriel, 3),
      requestedAt: "2026-03-07T17:32:00.000Z",
    };
    const when = shortDateTime(asked.requestedAt, "en", TZ);
    expect(when).toMatch(/14:32|2:32/);
    await show(
      <ul>
        <TaskRow
          task={makeTask({ title: "Proposta", review: asked } as Partial<Task>)}
        />
      </ul>,
    );
    const mark = screen
      .getByRole("link", { name: "Proposta" })
      .closest("li")
      ?.querySelector("[data-review]") as HTMLElement;
    // NOTE: the chip's computed accessible name is the whole sentence and the day it was asked.
    const day = shortDateTime(
      asked.requestedAt,
      document.documentElement.lang || "en",
      TZ,
    );
    expect(mark.getAttribute("role")).toBe("img");
    expect(mark).toHaveAccessibleName(
      new RegExp(
        `(asked on|pedido em) ${day.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );
    fireEvent.focus(mark);
    const tip = await screen.findByRole("tooltip");
    expect(tip.textContent).toMatch(/(with|com) Lucas/);
    expect(tip.textContent).toMatch(/(asked on|pedido em) /);
  });

  test("the mark is held to a width, cuts the name and never the wait, and says the whole line", async () => {
    const long = "Maximilianoalexandrino".repeat(10).slice(0, 200);
    await show(
      <ul>
        <TaskRow
          task={inReview(
            { title: "Proposta" },
            { ...lucas, name: long },
            gabriel,
            3,
          )}
        />
      </ul>,
    );
    const mark = screen
      .getByRole("link", { name: "Proposta" })
      .closest("li")
      ?.querySelector("[data-review]") as HTMLElement;
    // NOTE: a length, not a share of the strip (the verifier on #262: a percentage let the strip
    // ask for the whole name's width), and able to shrink where the strip is narrower.
    expect(mark.className).toMatch(/\bmax-w-72\b/);
    expect(mark.className).not.toMatch(/%|\bshrink-0\b/);
    // NOTE: it shrinks down to the icon and a few letters of the name, never below (#327).
    // NOTE: in spacing steps, so it follows the density (measured in Chromium, layout.test.ts).
    expect(mark.className).toMatch(
      /\bmin-w-\[calc\(5ch\+var\(--spacing\)\*7\.5\)\]/,
    );
    const who = mark.querySelector("[data-review-who]") as HTMLElement;
    expect(who.className).toMatch(/\btruncate\b/);
    expect(who.textContent).toMatch(new RegExp(`${long}$`));
    // NOTE: the order in which each piece gives way is measured in Chromium (layout.test.ts).
    expect(who.nextElementSibling?.textContent).toMatch(/3 (days|dias)$/);
    // NOTE: the whole line is the chip's accessible name, and never in a `title`.
    expect(mark).toHaveAccessibleName(
      new RegExp(`${long} (for|há) 3 (days|dias), (asked on|pedido em) `),
    );
    expect(document.querySelector("[title]")).toBeNull();
  });

  // NOTE: the verifier on #327: on a Kanban card (176px for the strip) and on a phone the chip read
  // "Em aprovaç… desde hoje" and "Em aprovação com…", the approver gone. The words before the name
  // are their own piece and give way first, down to nothing; the name, only after, down to 5ch;
  // the wait, last.
  test.each([["a list row", "line"]] as const)(
    "on %s the words before the name give way before the name does",
    async (_where, layout) => {
      await show(
        <ul>
          <TaskRow
            layout={layout}
            task={inReview({ title: "Proposta" }, lucas, gabriel, 3)}
          />
        </ul>,
      );
      const mark = screen
        .getByRole("link", { name: "Proposta" })
        .closest("li")
        ?.querySelector("[data-review]") as HTMLElement;
      const lead = mark.querySelector("[data-review-lead]") as HTMLElement;
      const who = mark.querySelector("[data-review-who]") as HTMLElement;
      expect(lead.textContent).toMatch(/^(In review with|Em aprovação com) $/);
      expect(who.textContent).toBe("Lucas");
      expect(mark.querySelector("[data-review-wait]")?.textContent).toMatch(
        /3 (days|dias)$/,
      );
      // NOTE: what each piece shows at each width is measured in Chromium (layout.test.ts); here,
      // only that the three are pieces of their own, cut short each by itself.
      for (const piece of [lead, who, mark.querySelector("[data-review-wait]")])
        expect(piece?.className).toMatch(/\btruncate\b/);
    },
  );

  // NOTE: the verifier on #380 (s2, s8): a Kanban card has room downwards, not sideways, so its chip
  // wraps between its three pieces and shows each whole; only the name may be cut, on one line. The
  // widths are measured in Chromium (layout.test.ts).
  test("on a Kanban card the chip wraps between its pieces, and only the name may be cut", async () => {
    await show(
      <ul>
        <TaskRow
          layout="card"
          task={inReview({ title: "Proposta" }, lucas, gabriel, 3)}
        />
      </ul>,
    );
    const mark = screen
      .getByRole("link", { name: "Proposta" })
      .closest("li")
      ?.querySelector("[data-review]") as HTMLElement;
    expect(mark).toHaveAttribute("data-review-wrap");
    const lead = mark.querySelector("[data-review-lead]") as HTMLElement;
    const who = mark.querySelector("[data-review-who]") as HTMLElement;
    const wait = mark.querySelector("[data-review-wait]") as HTMLElement;
    expect(lead.textContent).toMatch(/^(In review with|Em aprovação com)$/);
    expect(who.textContent).toBe("Lucas");
    expect(wait.textContent).toMatch(/^(for 3 days|há 3 dias)$/);
    expect(mark.textContent?.replace(/\s+/g, " ").trim()).toMatch(
      /^(In review with Lucas for 3 days|Em aprovação com Lucas há 3 dias)$/,
    );
    for (const piece of [lead, wait]) {
      expect(piece.className).toMatch(/\bwhitespace-nowrap\b/);
      expect(piece.className).not.toMatch(/\btruncate\b/);
    }
    expect(who.className).toMatch(/\btruncate\b/);
    expect(mark).toHaveAccessibleName(
      /^(In review with Lucas for 3 days|Em aprovação com Lucas há 3 dias), /,
    );
  });

  test("says who it is with and for how long", async () => {
    await show(
      <ul>
        <TaskRow task={inReview({ title: "Proposta" }, lucas, gabriel, 3)} />
      </ul>,
    );
    const mark = screen
      .getByRole("link", { name: "Proposta" })
      .closest("li")
      ?.querySelector("[data-review]");
    expect(mark?.textContent).toMatch(
      /(with Lucas for 3 days|com Lucas há 3 dias)/,
    );
  });

  test("a Kanban card carries the same mark", async () => {
    await show(
      <ul>
        <TaskRow
          layout="card"
          task={inReview({ title: "Proposta" }, lucas, gabriel, 3)}
        />
      </ul>,
    );
    expect(
      screen
        .getByRole("link", { name: "Proposta" })
        .closest("li")
        ?.querySelector("[data-review]")?.textContent,
    ).toMatch(/(with Lucas for 3 days|com Lucas há 3 dias)/);
  });

  // NOTE: fazer-ai/projects#327. A user asked for a colored "review" tag, so a glance at a list tells
  // which tasks wait only on a review: the mark is a chip with a tint and a color of its own, the
  // `review` pair the contrast test holds to AA in both themes, and its words stay, so the state never
  // rests on color alone.
  test.each([
    ["a list row", "line"],
    ["a Kanban card", "card"],
  ] as const)(
    "on %s the mark is a chip in the review colors, with its words",
    async (_where, layout) => {
      await show(
        <ul>
          <TaskRow
            layout={layout}
            task={inReview({ title: "Proposta" }, lucas, gabriel, 3)}
          />
        </ul>,
      );
      const mark = screen
        .getByRole("link", { name: "Proposta" })
        .closest("li")
        ?.querySelector("[data-review]") as HTMLElement;
      const classes = mark.className.split(/\s+/);
      expect(classes).toEqual(
        expect.arrayContaining([
          "bg-review-soft",
          "text-review",
          // NOTE: a card's chip may take several lines, where a pill would not read as one.
          layout === "card" ? "rounded-md" : "rounded-full",
        ]),
      );
      expect(mark.textContent).toMatch(
        /(with Lucas for 3 days|com Lucas há 3 dias)/,
      );
    },
  );

  test("a request made today reads as today, and a task with none has no mark", async () => {
    await show(
      <ul>
        <TaskRow task={inReview({ id: "1", title: "Hoje" }, lucas, gabriel)} />
        <TaskRow task={makeTask({ id: "2", title: "Livre" })} />
      </ul>,
    );
    const row = (title: string) =>
      screen.getByRole("link", { name: title }).closest("li");
    expect(row("Hoje")?.querySelector("[data-review]")?.textContent).toMatch(
      /(with Lucas since today|com Lucas desde hoje)/,
    );
    expect(row("Livre")?.querySelector("[data-review]")).toBeNull();
  });
});

describe("Today's review sections", () => {
  pinClock();
  const page = (data: Task[]) => ({
    data,
    total: data.length,
    limit: 200,
    offset: 0,
  });

  test("what waits on my review is listed open, with its count, and asked for by side", async () => {
    const api = await show(<ReviewQueue side="me" />, {
      "GET /api/v1/views/reviews": () =>
        page([
          inReview({ id: "1", title: "Contrato" }, gabriel, lucas, 2),
          inReview({ id: "2", title: "Orçamento" }, gabriel, ana),
        ]),
    });
    const region = await screen.findByRole("region", {
      name: /^(Waiting on my review|Esperando minha revisão)$/,
    });
    expect(
      within(region)
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text !== "Financeiro"),
    ).toEqual(["Contrato", "Orçamento"]);
    expect(region.querySelector("header")?.textContent).toMatch(/2/);
    const [call] = api.calls.filter((c) => c.path === "/api/v1/views/reviews");
    expect(call?.query.get("waitingOn")).toBe("me");
  });

  // NOTE: fazer-ai/projects#313. A comment count read after the list's own read shows on the row,
  // and gives way to the list's own count once a reread of it started after that.
  test("a comment count laid over a row gives way to a reread of the list that started after it", async () => {
    let reread: (() => Promise<void>) | undefined;
    function Reread() {
      reread = useTasksLive().invalidate;
      return null;
    }
    await show(
      <>
        <ReviewQueue side="me" />
        <Reread />
      </>,
      {
        "GET /api/v1/views/reviews": () =>
          page([inReview({ id: "1", title: "Contrato" }, gabriel, lucas)]),
      },
    );
    const region = await screen.findByRole("region", {
      name: /^(Waiting on my review|Esperando minha revisão)$/,
    });
    const comments = () =>
      region.querySelector('[data-task-id="1"] [data-comments]');
    expect(comments()).toBeNull();
    act(() => offerCommentsCount("1", 2, partsTick()));
    expect(comments()).toHaveTextContent("2");
    await act(async () => {
      await reread?.();
    });
    await waitFor(() => expect(comments()).toBeNull());
    resetCommentCountsForTests();
  });

  test("what waits on others starts collapsed: the heading and its count show, the rows only once opened", async () => {
    const api = await show(<ReviewQueue side="others" />, {
      "GET /api/v1/views/reviews": () =>
        page([inReview({ id: "1", title: "Proposta" }, lucas, gabriel, 4)]),
    });
    const toggle = await screen.findByRole("button", {
      name: /^(Waiting|Aguardando)/,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle.textContent).toMatch(/1/);
    expect(screen.queryByRole("link", { name: "Proposta" })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const row = screen.getByRole("link", { name: "Proposta" }).closest("li");
    expect(row?.querySelector("[data-review]")?.textContent).toMatch(
      /(with Lucas for 4 days|com Lucas há 4 dias)/,
    );
    expect(
      api.calls
        .find((c) => c.path === "/api/v1/views/reviews")
        ?.query.get("waitingOn"),
    ).toBe("others");
  });

  test("a side with nothing in it, or that could not be read, shows nothing", async () => {
    await show(
      <>
        <ReviewQueue side="me" />
        <ReviewQueue side="others" />
      </>,
      {
        "GET /api/v1/views/reviews": (call) =>
          call.query.get("waitingOn") === "me"
            ? page([])
            : reply(500, { error: "boom" }),
      },
    );
    await act(async () => {});
    expect(
      screen.queryByRole("region", { name: /(Waiting|Esperando|Aguardando)/ }),
    ).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
  });

  // NOTE: fazer-ai/projects#260, Codex r8 on #262. The list is read page after page, as My tasks
  // is (fazer-ai/projects#106): past one page of 200 the count said how many there were and the
  // rest could not be reached.
  test("a list longer than a page is read to its end: every request counted is listed", async () => {
    const all = Array.from({ length: 203 }, (_, index) =>
      inReview(
        { id: String(index + 1), title: `Pedido ${index + 1}` },
        gabriel,
        lucas,
      ),
    );
    const offsets: string[] = [];
    await show(<ReviewQueue side="me" />, {
      "GET /api/v1/views/reviews": (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        const limit = Number(call.query.get("limit"));
        offsets.push(`${offset}+${limit}`);
        return {
          data: all.slice(offset, offset + limit),
          total: all.length,
          limit,
          offset,
        };
      },
    });
    const region = await screen.findByRole("region", {
      name: /^(Waiting on my review|Esperando minha revisão)$/,
    });
    await waitFor(() =>
      expect(within(region).getAllByRole("listitem")).toHaveLength(203),
    );
    expect(offsets).toEqual(["0+200", "200+200"]);
    expect(region.querySelector("header")?.textContent).toMatch(/203/);
    expect(
      within(region).getByRole("link", { name: "Pedido 203" }),
    ).toBeInTheDocument();
  });

  test("a search narrows the list and its count, and a change of it reads again", async () => {
    const tasks = [
      inReview({ id: "1", title: "Contrato" }, gabriel, lucas),
      inReview({ id: "2", title: "Proposta" }, gabriel, lucas),
    ];
    const filters: Array<string | null> = [];
    const routes = {
      "GET /api/v1/views/reviews": (call: { query: URLSearchParams }) => {
        filters.push(call.query.get("filter"));
        const filter = JSON.parse(call.query.get("filter") ?? "null");
        const data = tasks.filter(
          (task) => !filter || task.title.toLowerCase().includes(filter.value),
        );
        return { data, total: data.length, limit: 200, offset: 0 };
      },
    };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      ...routes,
    });
    restore = api.restore;
    const view = render(
      <Providers>
        <ReviewQueue side="me" text="" />
      </Providers>,
    );
    const titlesIn = async () =>
      within(
        await screen.findByRole("region", {
          name: /^(Waiting on my review|Esperando minha revisão)$/,
        }),
      )
        .getAllByRole("link")
        .map((link) => link.textContent)
        .filter((text) => text === "Contrato" || text === "Proposta");
    await waitFor(async () =>
      expect(await titlesIn()).toEqual(["Contrato", "Proposta"]),
    );
    expect(filters).toEqual([null]);
    view.rerender(
      <Providers>
        <ReviewQueue side="me" text="contr" />
      </Providers>,
    );
    await waitFor(async () => expect(await titlesIn()).toEqual(["Contrato"]));
    expect(filters.at(-1)).toBe(
      JSON.stringify({ field: "text", op: "contains", value: "contr" }),
    );
    expect(
      screen
        .getByRole("region", {
          name: /^(Waiting on my review|Esperando minha revisão)$/,
        })
        .querySelector("header")?.textContent,
    ).toMatch(/1/);
    // NOTE: nothing found: the section is not drawn.
    view.rerender(
      <Providers>
        <ReviewQueue side="me" text="nada disso" />
      </Providers>,
    );
    await waitFor(() =>
      expect(document.querySelector("[data-review-queue]")).toBeNull(),
    );
  });

  // NOTE: fazer-ai/projects#547. The row leaves with the request, as a one-off task's does.
  test("approving a recurring task from the list: its row leaves with the request, and the list with it when it was the last", async () => {
    const task = inReview(
      {
        id: "1",
        title: "Fechamento do mês",
        dueAt: "2030-12-01T12:00:00-03:00",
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
      1,
    );
    const server = { tasks: [task] };
    const api = await show(<ReviewQueue side="me" />, {
      "GET /api/v1/views/reviews": () => page(server.tasks),
      "GET /api/v1/tasks/:id": () => ({
        ...task,
        review: null,
        dueAt: "2030-12-02T12:00:00-03:00",
      }),
      "POST /api/v1/tasks/:id/complete": () => {
        server.tasks = [];
        return {
          task: {
            ...task,
            review: null,
            dueAt: "2030-12-02T12:00:00-03:00",
            updatedAt: "2026-10-09T12:00:00.000Z",
          },
          rolled: {
            previousDueAt: "2030-12-01T12:00:00-03:00",
            nextDueAt: "2030-12-02T12:00:00-03:00",
          },
          completionId: "9",
        };
      },
    });
    const region = await screen.findByRole("region", {
      name: /^(Waiting on my review|Esperando minha revisão)$/,
    });
    fireEvent.click(
      within(region).getByRole("checkbox", { name: /Fechamento do mês/ }),
    );
    await waitFor(() =>
      expect(api.writes().map((call) => call.path)).toEqual([
        "/api/v1/tasks/1/review/approve",
      ]),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Fechamento do mês" }),
      ).toBeNull(),
    );
    expect(document.querySelector("[data-kept]")).toBeNull();
    expect(
      screen.queryByRole("region", {
        name: /^(Waiting on my review|Esperando minha revisão)$/,
      }),
    ).toBeNull();
  });
});

const cards = () =>
  [
    ...document.querySelectorAll("[data-review-section] [data-person-card]"),
  ].map((card) => card.getAttribute("data-person-card"));

describe("the review part of the task panel", () => {
  const people = [
    { ...gabriel, email: "g@x.example", avatarUrl: null, owner: null },
    { ...lucas, email: "l@x.example", avatarUrl: null, owner: null },
  ];

  const agents = [
    {
      id: "8",
      handle: "lucas-agente",
      name: "Agente de Lucas",
      kind: "AGENT",
      email: null,
      avatarUrl: null,
      ownerId: "2",
      owner: { id: "2", handle: "lucas", name: "Lucas", avatarUrl: null },
    },
    {
      id: "9",
      handle: "gabriel-agente",
      name: "Agente de Gabriel",
      kind: "AGENT",
      email: null,
      avatarUrl: null,
      ownerId: "1",
      owner: { id: "1", handle: "gabriel", name: "Gabriel" },
    },
  ];

  // NOTE: fazer-ai/projects#273. Who is offered is asked of the task, which answers only who can be
  // its approver: who sees it, never the reader nor an agent of theirs. The app's people suggestions
  // offered someone outside a private project, and spent an agent's slot on the reader's own agent.
  test("an open task with no request offers who can review it, asked of the task, and asks on the pick", async () => {
    let changed = 0;
    const task = makeTask({ id: "7", title: "Proposta" });
    const asked: string[] = [];
    const api = await show(
      <TaskReview task={task} onChanged={() => changed++} />,
      {
        "GET /api/v1/people": (call) => {
          asked.push(call.path);
          return { data: people, total: people.length, limit: 8, offset: 0 };
        },
        "GET /api/v1/tasks/:id/review/approvers": (call) => {
          asked.push(call.path);
          const data =
            call.query.get("kind") === "AGENT" ? [agents[0]] : [people[1]];
          return { data, total: data.length, limit: 8, offset: 0 };
        },
        "POST /api/v1/tasks/:id/review": () =>
          reply(201, { task: { ...task, review: review(lucas, gabriel) } }),
      },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Request review|Pedir revisão)$/,
      }),
    );
    const option = await screen.findByRole("option", { name: /^Lucas/ });
    expect(
      screen.getByRole("option", { name: /Agente de Lucas/ }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(asked.length).toBeGreaterThan(0);
    expect(
      asked.every((path) => path === "/api/v1/tasks/7/review/approvers"),
    ).toBe(true);
    fireEvent.click(option);
    await waitFor(() => expect(changed).toBe(1));
    const [write] = api.writes();
    expect(write).toMatchObject({
      method: "POST",
      path: "/api/v1/tasks/7/review",
      body: { approverId: "2" },
    });
    expect(write?.headers["idempotency-key"] ?? "").not.toBe("");
  });

  // NOTE: the verifier on #262 saw three agents offered and took two others for hidden. The list
  // is the first eight people and four agents by handle (as wherever a person is picked,
  // fazer-ai/projects#211) of who can review the task; whoever is past that page is one search
  // away, by name or handle.
  // NOTE: fazer-ai/projects#337. The picker draws an agent with its owner's badge.
  test("an agent offered as reviewer carries its owner's badge, a person none", async () => {
    await show(
      <TaskReview task={makeTask({ id: "7" })} onChanged={() => {}} />,
      {
        "GET /api/v1/tasks/:id/review/approvers": (call) => {
          const data = call.query.get("kind") === "AGENT" ? agents : people;
          return { data, total: data.length, limit: 8, offset: 0 };
        },
      },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Request review|Pedir revisão)$/,
      }),
    );
    const agent = await screen.findByRole("option", {
      name: /Agente de Lucas/,
    });
    const badge = agent.querySelector("[data-owner-badge]");
    expect(badge).toHaveAttribute("data-owner-badge", "lucas");
    // NOTE: the same initials as the owner's own avatar: one word, one letter.
    expect(badge?.textContent).toBe("L");
    expect(
      screen
        .getByRole("option", { name: /^Lucas/ })
        .querySelector("[data-owner-badge]"),
    ).toBeNull();
  });

  test("an agent past the first page is found by typing its name, asked of the task", async () => {
    const fabi = {
      id: "30",
      handle: "fabi-agente",
      name: "Agente de Fabi",
      kind: "AGENT",
      email: null,
      avatarUrl: null,
      ownerId: "31",
      owner: { id: "31", handle: "fabi", name: "Fabi" },
    };
    const asked: Array<{
      path: string;
      q: string | null;
      kind: string | null;
      limit: string | null;
    }> = [];
    await show(
      <TaskReview task={makeTask({ id: "7" })} onChanged={() => {}} />,
      {
        "GET /api/v1/tasks/:id/review/approvers": (call) => {
          const q = call.query.get("q");
          const kind = call.query.get("kind");
          asked.push({
            path: call.path,
            q,
            kind,
            limit: call.query.get("limit"),
          });
          const data =
            kind === "AGENT" ? (q ? [fabi] : [agents[0]]) : q ? [] : people;
          return { data, total: data.length, limit: 8, offset: 0 };
        },
      },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Request review|Pedir revisão)$/,
      }),
    );
    await screen.findByRole("option", { name: /Agente de Lucas/ });
    expect(screen.queryByRole("option", { name: /Agente de Fabi/ })).toBeNull();
    const path = "/api/v1/tasks/7/review/approvers";
    expect(asked).toEqual(
      expect.arrayContaining([
        { path, q: null, kind: "HUMAN", limit: "8" },
        { path, q: null, kind: "AGENT", limit: "4" },
      ]),
    );
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "fabi" },
    });
    expect(
      await screen.findByRole("option", { name: /Agente de Fabi/ }),
    ).toBeInTheDocument();
    expect(asked).toEqual(
      expect.arrayContaining([{ path, q: "fabi", kind: "AGENT", limit: "4" }]),
    );
  });

  test("the panel shows the day and hour the request was made", async () => {
    const asked = {
      ...review(lucas, gabriel, 3),
      requestedAt: "2026-03-07T17:32:00.000Z",
    };
    await show(
      <TaskReview
        task={makeTask({ id: "7", review: asked } as Partial<Task>)}
        onChanged={() => {}}
      />,
    );
    const at = document.querySelector("[data-review-wait] time");
    expect(at?.textContent).toMatch(/\d{1,2}:32/);
    expect(at?.getAttribute("datetime")).toBe(asked.requestedAt);
  });

  // NOTE: fazer-ai/projects#289. The note is written by people and agents alike, often with a link to
  // what is to be reviewed: it is markdown, rendered like a comment, links and all.
  test("the note renders as markdown, and the addresses in it are links", async () => {
    const task = inReview(
      { id: "7", title: "Proposta" },
      gabriel,
      lucas,
      0,
      "Confere **isto**: https://github.com/fazer-ai/projects/pull/1.\n\n- [o doc](https://fazer.ai/doc)\n- www.fazer.ai\n\nfala com @ana",
    );
    await show(<TaskReview task={task} onChanged={() => {}} />);
    const section = document.querySelector(
      "[data-review-section]",
    ) as HTMLElement;
    expect(section.querySelector("strong")?.textContent).toBe("isto");
    expect(section.querySelectorAll("li")).toHaveLength(2);
    const links = within(section)
      .getAllByRole("link")
      .map((a) => [a.textContent, a.getAttribute("href")]);
    expect(links).toEqual([
      [
        "https://github.com/fazer-ai/projects/pull/1",
        "https://github.com/fazer-ai/projects/pull/1",
      ],
      ["o doc", "https://fazer.ai/doc"],
      ["www.fazer.ai", "https://www.fazer.ai/"],
    ]);
    // NOTE: nobody is notified of a mention in a note, so none is drawn as one.
    expect(section.querySelector("[data-mention]")).toBeNull();
    expect(section.textContent).toContain("fala com @ana");
  });

  test("a closed task offers nothing", async () => {
    await show(
      <TaskReview
        task={makeTask({ isOpen: false, doneAt: "2026-10-01T12:00:00.000Z" })}
        onChanged={() => {}}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  test("the approver sees who asked and since when, approves, and can undo", async () => {
    let changed = 0;
    const task = inReview(
      { id: "7", title: "Proposta" },
      gabriel,
      lucas,
      2,
      "Confere a página 2",
    );
    const api = await show(
      <TaskReview task={task} onChanged={() => changed++} />,
      {
        "POST /api/v1/tasks/:id/review/approve": () => ({
          task: { ...task, review: null, isOpen: false },
          rolled: null,
        }),
        "POST /api/v1/tasks/:id/reopen": () => ({ ...task, review: null }),
      },
    );
    expect(screen.getByText(/Confere a página 2/)).toBeInTheDocument();
    expect(screen.getByText(/^(In review|Em aprovação)$/)).toBeInTheDocument();
    // NOTE: who asked opens their card (fazer-ai/projects#248); the approver is me, and not shown.
    expect(cards()).toEqual(["lucas"]);
    expect(
      screen.queryByRole("button", {
        name: /^(Cancel request|Cancelar pedido)$/,
      }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Approve and complete|Aprovar e concluir)$/,
      }),
    );
    await waitFor(() => expect(changed).toBe(1));
    expect(api.writes().map((call) => call.path)).toEqual([
      "/api/v1/tasks/7/review/approve",
    ]);
    expect(api.writes()[0]?.body).toEqual({ reviewId: "50" });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Undo|Desfazer)$/ }),
    );
    await waitFor(() =>
      expect(api.writes().map((call) => call.path)).toEqual([
        "/api/v1/tasks/7/review/approve",
        "/api/v1/tasks/7/reopen",
      ]),
    );
  });

  // NOTE: Codex r10 on #262. Approving is a completion and is followed by what follows one, by
  // the same code (`useTaskActions`): the toast, an Undo bound to the completion it recorded, and
  // every live view read again. A recurring task with its dates cleared closes with no completion
  // recorded; an Undo with nothing to name would undo whatever came last on the task, someone
  // else's later completion included, so none is offered (docs/recurrence.md, `undoCompletionId`).
  const RULE = {
    rrule: "FREQ=DAILY",
    shorthand: "daily",
    dtstart: "2030-12-01",
    timezone: TZ,
    offsetDays: 0,
    mode: "CALENDAR",
    lastRolledAt: null,
  };

  test("approving a recurring task that recorded no completion offers no Undo", async () => {
    let changed = 0;
    const task = inReview(
      { id: "7", title: "Proposta", recurrence: RULE } as Partial<Task>,
      gabriel,
      lucas,
    );
    await show(<TaskReview task={task} onChanged={() => changed++} />, {
      "POST /api/v1/tasks/:id/review/approve": () => ({
        task: {
          ...task,
          review: null,
          isOpen: false,
          doneAt: "2026-10-09T12:00:00.000Z",
        },
        rolled: null,
      }),
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Approve and complete|Aprovar e concluir)$/,
      }),
    );
    await waitFor(() => expect(changed).toBe(1));
    expect(
      await screen.findByText(
        /^(Approved and completed #7 “Proposta”|#7 “Proposta” aprovada e concluída)$/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^(Undo|Desfazer)$/ }),
    ).toBeNull();
  });

  test("approving a recurring task says when it comes back, and its Undo names the completion", async () => {
    const task = inReview(
      {
        id: "7",
        title: "Proposta",
        dueAt: "2030-12-01T12:00:00-03:00",
        recurrence: RULE,
      } as Partial<Task>,
      gabriel,
      lucas,
    );
    const api = await show(<TaskReview task={task} onChanged={() => {}} />, {
      "POST /api/v1/tasks/:id/review/approve": () => ({
        task: { ...task, review: null, dueAt: "2030-12-02T12:00:00-03:00" },
        rolled: {
          previousDueAt: "2030-12-01T12:00:00-03:00",
          nextDueAt: "2030-12-02T12:00:00-03:00",
        },
        completionId: "9",
      }),
      "POST /api/v1/tasks/:id/reopen": () => ({ ...task, review: null }),
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Approve and complete|Aprovar e concluir)$/,
      }),
    );
    expect(
      await screen.findByText(
        /^(Approved #7 “Proposta”\. Next|#7 “Proposta” aprovada\. Próxima): (0?2\/12|12\/0?2)$/,
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^(Undo|Desfazer)$/ }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes()[1]).toMatchObject({
      path: "/api/v1/tasks/7/reopen",
      body: { undoCompletionId: "9" },
    });
  });

  test("an approval, answered or failed, has every live view read again", async () => {
    const task = inReview({ id: "7", title: "Proposta" }, gabriel, lucas);
    let counts = 0;
    let fail = false;
    const api = await show(<TaskReview task={task} onChanged={() => {}} />, {
      "GET /api/v1/views/counts": () => {
        counts += 1;
        return COUNTS;
      },
      "POST /api/v1/tasks/:id/review/approve": () =>
        fail
          ? reply(409, { error: "O pedido mudou" })
          : { task: { ...task, review: null, isOpen: false }, rolled: null },
    });
    await waitFor(() => expect(counts).toBeGreaterThan(0));
    const approve = async (writes: number) => {
      // NOTE: nothing of an earlier round still on its way.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      const before = counts;
      fireEvent.click(
        screen.getByRole("button", {
          name: /^(Approve and complete|Aprovar e concluir)$/,
        }),
      );
      await waitFor(() => expect(api.writes()).toHaveLength(writes));
      await waitFor(() => expect(counts).toBeGreaterThan(before));
    };
    await approve(1);
    fail = true;
    await approve(2);
    expect(await screen.findByText("O pedido mudou")).toBeInTheDocument();
  });

  test("asking for changes needs the comment before it can be sent", async () => {
    let changed = 0;
    const task = inReview({ id: "7", title: "Proposta" }, gabriel, lucas);
    const api = await show(
      <TaskReview task={task} onChanged={() => changed++} />,
      {
        "POST /api/v1/tasks/:id/review/request-changes": () => ({
          task: { ...task, review: null },
          comment: { id: "90" },
        }),
      },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Ask for changes|Pedir ajustes)$/,
      }),
    );
    const field = screen.getByRole("textbox", {
      name: /(What needs to change|O que precisa mudar)/,
    });
    const send = screen.getByRole("button", {
      name: /^(Send|Enviar)$/,
    });
    expect(send).toBeDisabled();
    fireEvent.change(field, { target: { value: "   " } });
    expect(send).toBeDisabled();
    fireEvent.change(field, { target: { value: "Falta o anexo" } });
    expect(send).not.toBeDisabled();
    fireEvent.click(send);
    await waitFor(() => expect(changed).toBe(1));
    // NOTE: with the id of the request on screen (Codex r5 on #262): the answer is to that one.
    expect(api.writes()[0]).toMatchObject({
      path: "/api/v1/tasks/7/review/request-changes",
      body: { reviewId: "50", comment: "Falta o anexo" },
    });
  });

  // NOTE: fazer-ai/projects#260: what was typed is input the panel could lose, like its other text
  // fields (docs/unsaved-changes.md). Here, outside a modal, the guard is the unload prompt.
  test("text typed for the changes is guarded against leaving, and no longer once it is cleared, cancelled or sent", async () => {
    const leaving = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const task = inReview({ id: "7", title: "Proposta" }, gabriel, lucas);
    await show(<TaskReview task={task} onChanged={() => {}} />, {
      "POST /api/v1/tasks/:id/review/request-changes": () => ({
        task: { ...task, review: null },
        comment: { id: "90" },
      }),
    });
    const ask = () =>
      fireEvent.click(
        screen.getByRole("button", {
          name: /^(Ask for changes|Pedir ajustes)$/,
        }),
      );
    const field = () =>
      screen.getByRole("textbox", {
        name: /(What needs to change|O que precisa mudar)/,
      });
    ask();
    expect(leaving()).toBe(false);
    fireEvent.change(field(), { target: { value: "Falta o anexo" } });
    expect(leaving()).toBe(true);
    fireEvent.change(field(), { target: { value: "  " } });
    expect(leaving()).toBe(false);
    fireEvent.change(field(), { target: { value: "Falta o anexo" } });
    // NOTE: fazer-ai/projects#528. Cancel with text asks first, like every other exit.
    fireEvent.click(
      screen.getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
    );
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard changes?")).toBeNull(),
    );
    expect(field()).toHaveValue("Falta o anexo");
    expect(leaving()).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(leaving()).toBe(false));
    ask();
    expect((field() as HTMLTextAreaElement).value).toBe("");
    fireEvent.change(field(), { target: { value: "Falta o anexo" } });
    expect(leaving()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /^(Send|Enviar)$/ }));
    await waitFor(() => expect(leaving()).toBe(false));
  });

  // NOTE: fazer-ai/projects#260, Codex r3 on #262. A review write is a write to the task like any
  // other: it goes through the queue of `taskMutations.ts` and answers to its busy signal. An
  // approval that overtook a date PATCH in flight would roll a recurring task and then have the
  // late PATCH land on the next occurrence.
  test("with another write to the task in flight the answer buttons wait, and an approval asked meanwhile only leaves after it", async () => {
    const task = inReview({ id: "7", title: "Proposta" }, gabriel, lucas);
    let answerPatch: (value: unknown) => void = () => {};
    const api = await show(<TaskReview task={task} onChanged={() => {}} />, {
      "PATCH /api/v1/tasks/:id": () =>
        new Promise((resolve) => {
          answerPatch = resolve;
        }),
      "POST /api/v1/tasks/:id/review/approve": () => ({
        task: { ...task, review: null, isOpen: false },
        rolled: null,
      }),
    });
    const approve = () =>
      screen.getByRole("button", {
        name: /^(Approve and complete|Aprovar e concluir)$/,
      });
    const askChanges = () =>
      screen.getByRole("button", {
        name: /^(Ask for changes|Pedir ajustes)$/,
      });
    let patched: Promise<unknown> = Promise.resolve();
    await act(async () => {
      patched = patchFields("7", { dueAt: "2030-12-05" });
    });
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(approve()).toBeDisabled();
    expect(askChanges()).toBeDisabled();
    // NOTE: the button being off is the screen's half; the queue is what holds a write that gets
    // asked anyway (a second panel of the same task, a keyboard shortcut).
    fireEvent.click(approve());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(api.writes().map((call) => call.path)).toEqual(["/api/v1/tasks/7"]);
    await act(async () => {
      answerPatch({ ...task, dueAt: "2030-12-05T12:00:00-03:00" });
      await patched;
    });
    await waitFor(() => expect(approve()).not.toBeDisabled());
    fireEvent.click(approve());
    await waitFor(() =>
      expect(api.writes().map((call) => call.path)).toEqual([
        "/api/v1/tasks/7",
        "/api/v1/tasks/7/review/approve",
      ]),
    );
  });

  test("each review write holds the task busy and waits its turn behind a write in flight", async () => {
    const open = makeTask({ id: "7", title: "Proposta" });
    const asked = inReview({ id: "7", title: "Proposta" }, lucas, gabriel);
    const order: string[] = [];
    let answerPatch: (value: unknown) => void = () => {};
    const api = installFakeApi({
      "PATCH /api/v1/tasks/:id": () =>
        new Promise((resolve) => {
          answerPatch = (value) => {
            order.push("patch answered");
            resolve(value);
          };
        }),
      "POST /api/v1/tasks/:id/review/approve": () => {
        order.push("approve");
        return { task: { ...open, isOpen: false }, rolled: null };
      },
      "POST /api/v1/tasks/:id/review/request-changes": () => {
        order.push("request-changes");
        return { task: open, comment: { id: "90" } };
      },
      "DELETE /api/v1/tasks/:id/review": () => {
        order.push("cancel");
        return { task: open };
      },
      "POST /api/v1/tasks/:id/review": () => {
        order.push("request");
        return reply(201, { task: asked });
      },
    });
    restore = api.restore;
    const writes: Array<[string, () => Promise<unknown>]> = [
      ["approve", () => approveTaskReview("7", "50")],
      ["request-changes", () => requestTaskReviewChanges("7", "50", "Falta")],
      ["cancel", () => cancelTaskReview("7", "50")],
      ["request", () => requestTaskReview("7", "2", "complete")],
    ];
    for (const [name, write] of writes) {
      order.length = 0;
      const patched = patchFields("7", { title: `Proposta ${name}` });
      await waitFor(() => expect(api.writes().at(-1)?.method).toBe("PATCH"));
      const written = write();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(order).toEqual([]);
      answerPatch(open);
      await patched;
      // NOTE: busy from the moment it is asked until it answers, the signal every row and panel
      // of the task reads.
      expect(isTaskBusy("7")).toBe(true);
      await written;
      expect(order).toEqual(["patch answered", name]);
      expect(isTaskBusy("7")).toBe(false);
    }
    // NOTE: and what each one answers is the task's latest state for whoever reads the snapshot.
    expect(getTaskSnapshot("7")?.review?.approver.id).toBe("2");
  });

  // NOTE: fazer-ai/projects#260, Codex r3 on #262. The form belongs to the request it was opened
  // for. The panel stays mounted while its task changes under it, so a request that ends and a new
  // one that arrives on the same task must not inherit the form, nor the text, of the old one.
  test("the changes form and its text do not carry over to another request on the same task", async () => {
    const first = inReview({ id: "7", title: "Proposta" }, gabriel, lucas);
    const second = {
      ...first,
      review: { ...(first.review as object), id: "51" },
    } as Task;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/review/request-changes": () => ({
        task: { ...first, review: null },
        comment: { id: "90" },
      }),
    });
    restore = api.restore;
    const at = (task: Task) => (
      <Providers>
        <TaskReview task={task} onChanged={() => {}} />
      </Providers>
    );
    const view = render(at(first));
    const field = () =>
      screen.queryByRole("textbox", {
        name: /(What needs to change|O que precisa mudar)/,
      }) as HTMLTextAreaElement | null;
    const ask = () =>
      fireEvent.click(
        screen.getByRole("button", {
          name: /^(Ask for changes|Pedir ajustes)$/,
        }),
      );
    const leaving = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    ask();
    fireEvent.change(field() as HTMLTextAreaElement, {
      target: { value: "Falta o anexo do primeiro pedido" },
    });
    expect(leaving()).toBe(true);

    view.rerender(at({ ...first, review: null } as Task));
    expect(field()).toBeNull();
    expect(leaving()).toBe(false);

    view.rerender(at(second));
    expect(field()).toBeNull();
    expect(leaving()).toBe(false);
    expect(
      screen.getByRole("button", {
        name: /^(Approve and complete|Aprovar e concluir)$/,
      }),
    ).toBeInTheDocument();
    ask();
    expect(field()?.value).toBe("");
    expect(api.writes()).toHaveLength(0);

    // NOTE: straight from one request to the next, with no render in between without one.
    fireEvent.change(field() as HTMLTextAreaElement, {
      target: { value: "Texto do segundo" },
    });
    expect(leaving()).toBe(true);
    view.rerender(at(first));
    expect(field()).toBeNull();
    expect(leaving()).toBe(false);
    ask();
    expect(field()?.value).toBe("");
  });

  test("whoever asked sees who it is with and can cancel, and nobody else gets an action", async () => {
    let changed = 0;
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 5);
    const api = await show(
      <TaskReview task={mine} onChanged={() => changed++} />,
      {
        "DELETE /api/v1/tasks/:id/review": () => ({
          task: { ...mine, review: null },
        }),
      },
    );
    expect(screen.getByText(/^(In review|Em aprovação)$/)).toBeInTheDocument();
    // NOTE: who it is with opens their card; I asked, and am not shown.
    expect(cards()).toEqual(["lucas"]);
    expect(
      screen.queryByRole("button", {
        name: /^(Approve and complete|Aprovar e concluir)$/,
      }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Cancel request|Cancelar pedido)$/,
      }),
    );
    await waitFor(() => expect(changed).toBe(1));
    expect(api.writes()[0]).toMatchObject({
      method: "DELETE",
      path: "/api/v1/tasks/7/review",
    });
    expect(api.writes()[0]?.query.get("reviewId")).toBe("50");

    cleanup();
    await show(
      <TaskReview
        task={inReview({ id: "8", title: "De outros" }, lucas, ana, 1)}
        onChanged={() => {}}
      />,
    );
    // NOTE: neither party: both people are shown, each opening their card, and no action.
    expect(cards()).toEqual(["lucas", "ana"]);
    expect(
      screen
        .getAllByRole("button")
        .filter((button) => !button.hasAttribute("data-person-card")),
    ).toEqual([]);
    fireEvent.click(
      screen.getByRole("button", { name: /^Ana: (open card|abrir cartão)$/ }),
    );
    expect(
      await screen.findByRole("dialog", {
        name: /(Ana's card|Cartão de Ana)/,
      }),
    ).toBeInTheDocument();
  });

  test("a request made by one of my agents, or to one of them, is mine to cancel or answer", async () => {
    const myAgent = {
      id: "9",
      handle: "gabriel-agente",
      name: "Agente de Gabriel",
      kind: "AGENT",
      ownerId: "1",
    };
    await show(
      <TaskReview
        task={inReview({ id: "7" }, lucas, myAgent)}
        onChanged={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /^(Cancel request|Cancelar pedido)$/,
      }),
    ).toBeInTheDocument();
    cleanup();
    await show(
      <TaskReview
        task={inReview({ id: "7" }, myAgent, lucas)}
        onChanged={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /^(Approve and complete|Aprovar e concluir)$/,
      }),
    ).toBeInTheDocument();
  });
});
// NOTE: fazer-ai/projects#260, Codex r7 on #262. Who is offered what in the panel, one row per
// reader and one column per action, each cell what the API allows (`reviews.service.ts`): the
// approver's person approves and asks for changes, the requester's person cancels, and the two are
// decided apart, since one person can be both (an agent asking its own owner).
describe("the review part of the task panel: who is offered what", () => {
  const myAgent = {
    id: "9",
    handle: "gabriel-agente",
    name: "Agente de Gabriel",
    kind: "AGENT",
    ownerId: "1" as string | null,
  };
  const lucasAgent = {
    ...myAgent,
    id: "8",
    handle: "lucas-agente",
    ownerId: "2",
  };
  const NAMES = {
    approve: /^(Approve and complete|Aprovar e concluir)$/,
    changes: /^(Ask for changes|Pedir ajustes)$/,
    cancel: /^(Cancel request|Cancelar pedido)$/,
    request: /^(Request review|Pedir revisão)$/,
  };
  const offered = () =>
    (Object.keys(NAMES) as Array<keyof typeof NAMES>).filter(
      (action) =>
        screen.queryByRole("button", { name: NAMES[action] }) !== null,
    );
  const assignedToMe = { assignees: [{ ...gabriel, avatarUrl: null }] };
  const rows: Array<[string, Task, Array<keyof typeof NAMES>]> = [
    [
      "the approver",
      inReview({ id: "7" }, gabriel, lucas),
      ["approve", "changes"],
    ],
    ["the requester", inReview({ id: "7" }, lucas, gabriel), ["cancel"]],
    [
      "both: my agent asked me",
      inReview({ id: "7" }, gabriel, myAgent),
      ["approve", "changes", "cancel"],
    ],
    [
      "the owner of the agent it is with",
      inReview({ id: "7" }, myAgent, lucas),
      ["approve", "changes"],
    ],
    [
      "the owner of the agent that asked",
      inReview({ id: "7" }, lucas, myAgent),
      ["cancel"],
    ],
    [
      "the assignee, neither party",
      inReview({ id: "7", ...assignedToMe } as Partial<Task>, lucas, ana),
      [],
    ],
    [
      "someone else's agent on both sides",
      inReview({ id: "7" }, lucasAgent, ana),
      [],
    ],
    ["a third person who sees the task", inReview({ id: "7" }, lucas, ana), []],
    [
      "anyone, on an open task with no request",
      makeTask({ id: "7" }),
      ["request"],
    ],
    [
      "anyone, on a closed task",
      makeTask({ id: "7", isOpen: false } as Partial<Task>),
      [],
    ],
  ];
  for (const [reader, task, actions] of rows) {
    test(`${reader}: ${actions.join(", ") || "nothing"}`, async () => {
      await show(<TaskReview task={task} onChanged={() => {}} />);
      expect(offered()).toEqual(actions);
    });
  }

  test("the one who is both parties cancels the request their agent made, by its id", async () => {
    const task = inReview({ id: "7" }, gabriel, myAgent);
    const api = await show(<TaskReview task={task} onChanged={() => {}} />, {
      "DELETE /api/v1/tasks/:id/review": () => ({
        task: { ...task, review: null },
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: NAMES.cancel }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]).toMatchObject({
      method: "DELETE",
      path: "/api/v1/tasks/7/review",
    });
    expect(api.writes()[0]?.query.get("reviewId")).toBe("50");
    // NOTE: and the agent that asked is shown, as a person with a card: it is not the reader.
    expect(cards()).toEqual(["gabriel-agente"]);
  });

  test("an agent of mine is shown as the party it is, with its card, on either side", async () => {
    await show(
      <TaskReview
        task={inReview({ id: "7" }, myAgent, lucas)}
        onChanged={() => {}}
      />,
    );
    expect(cards()).toEqual(["gabriel-agente", "lucas"]);
  });

  test("the editor's own shortcut sends nothing while the text is blank, and the field waits with the buttons while a write is in flight", async () => {
    const task = inReview({ id: "7" }, gabriel, lucas);
    let answerPatch: (value: unknown) => void = () => {};
    const api = await show(<TaskReview task={task} onChanged={() => {}} />, {
      "PATCH /api/v1/tasks/:id": () =>
        new Promise((resolve) => {
          answerPatch = resolve;
        }),
      "POST /api/v1/tasks/:id/review/request-changes": () => ({
        task: { ...task, review: null },
        comment: { id: "90" },
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: NAMES.changes }));
    const field = () =>
      screen.getByRole("textbox", {
        name: /(What needs to change|O que precisa mudar)/,
      }) as HTMLTextAreaElement;
    fireEvent.change(field(), { target: { value: "   " } });
    fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(field(), { key: "Enter", metaKey: true });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(api.writes()).toEqual([]);
    let patched: Promise<unknown> = Promise.resolve();
    await act(async () => {
      patched = patchFields("7", { title: "Outra escrita" });
    });
    await waitFor(() => expect(field()).toBeDisabled());
    await act(async () => {
      answerPatch(task);
      await patched;
    });
    await waitFor(() => expect(field()).not.toBeDisabled());
    fireEvent.change(field(), { target: { value: "Falta o anexo" } });
    fireEvent.keyDown(field(), { key: "Enter", ctrlKey: true });
    await waitFor(() =>
      expect(api.writes().map((call) => call.path)).toEqual([
        "/api/v1/tasks/7",
        "/api/v1/tasks/7/review/request-changes",
      ]),
    );
  });

  // NOTE: Codex r7 on #262 (P3). What is typed becomes a comment, which is markdown with mentions:
  // the field is the comments' own editor, with its preview and its `@` list.
  test("what needs to change is written in the comments' editor: a preview, and people offered after an @", async () => {
    const task = inReview({ id: "7" }, gabriel, lucas);
    const api = await show(<TaskReview task={task} onChanged={() => {}} />, {
      "GET /api/v1/people": (call) => {
        const data =
          call.query.get("kind") === "AGENT"
            ? []
            : [{ ...ana, email: "a@x.example", avatarUrl: null, owner: null }];
        return { data, total: data.length, limit: 8, offset: 0 };
      },
      "POST /api/v1/tasks/:id/review/request-changes": () => ({
        task: { ...task, review: null },
        comment: { id: "90" },
      }),
    });
    fireEvent.click(screen.getByRole("button", { name: NAMES.changes }));
    const field = screen.getByRole("textbox", {
      name: /(What needs to change|O que precisa mudar)/,
    }) as HTMLTextAreaElement;
    expect(
      screen.getByRole("tab", { name: /^(Preview|Prévia|Pré-visualizar)$/ }),
    ).toBeInTheDocument();
    fireEvent.change(field, {
      target: { value: "Falta **o anexo** @a", selectionStart: 20 },
    });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /Ana/ }));
    await waitFor(() => expect(field.value).toMatch(/@ana\b/));
    fireEvent.click(screen.getByRole("button", { name: /^(Send|Enviar)$/ }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toMatchObject({
      reviewId: "50",
      comment: expect.stringMatching(/^Falta \*\*o anexo\*\* @ana/),
    });
  });
});

// NOTE: the verifier on fazer-ai/projects#277. One sentence for a request wherever it is said:
// the panel says who it is with and for how long in the row's own words, and the row's mark says
// it is a review, to the eye and to a screen reader, since its icon alone says nothing.
describe("the words of a request, the same everywhere", () => {
  pinClock();
  // NOTE: what is read: the line without the avatar's initial, which is decoration.
  const waitLine = () => {
    const line = document
      .querySelector("[data-review-wait]")
      ?.cloneNode(true) as HTMLElement | undefined;
    for (const hidden of line?.querySelectorAll("[aria-hidden='true']") ?? []) {
      hidden.remove();
    }
    return line ?? null;
  };

  test.each([
    [3, /^(with Lucas since|com Lucas desde) \S/],
    [1, /^(with Lucas since|com Lucas desde) \S/],
    [0, /^(with Lucas since today|com Lucas desde hoje)$/],
  ])(
    "the panel says the row's person and since when, %i days in",
    async (days, words) => {
      // NOTE: I asked: who it is with is the one person shown, still opening their card.
      await show(
        <TaskReview
          task={inReview({ id: "7" }, lucas, gabriel, days)}
          onChanged={() => {}}
        />,
      );
      expect(waitLine()?.textContent).toMatch(words);
      expect(cards()).toEqual(["lucas"]);
      const said = document.querySelector("[data-review-section]")?.textContent;
      expect(said).not.toMatch(/· (today|hoje)/);
      if (days > 0) expect(said).toMatch(/· (\d+ days? ago|há \d+ dias?)/);
      cleanup();
      // NOTE: neither party reads the same line, and who asked after it.
      await show(
        <TaskReview
          task={inReview({ id: "8" }, lucas, ana, days)}
          onChanged={() => {}}
        />,
      );
      expect(waitLine()?.textContent).toMatch(words);
      expect(cards()).toEqual(["lucas", "ana"]);
    },
  );

  test("the approver reads it is with them, since when and how long", async () => {
    await show(
      <TaskReview
        task={inReview({ id: "7" }, gabriel, lucas, 3)}
        onChanged={() => {}}
      />,
    );
    expect(waitLine()?.textContent).toMatch(
      /^(with you since|com você desde) \S/,
    );
    expect(
      document.querySelector("[data-review-section]")?.textContent,
    ).toMatch(/(3 days ago|há 3 dias)/);
  });

  test.each([
    ["list", undefined],
    ["card", "card" as const],
  ])(
    "the mark of a %s row says it is in review, in its text, its name and its tooltip",
    async (_name, layout) => {
      await show(
        <ul>
          <TaskRow
            layout={layout}
            task={inReview({ title: "Proposta" }, lucas, gabriel, 3)}
          />
        </ul>,
      );
      const mark = screen
        .getByRole("link", { name: "Proposta" })
        .closest("li")
        ?.querySelector("[data-review]") as HTMLElement;
      expect(
        screen.getByRole("img", {
          name: /^(In review with Lucas for 3 days|Em aprovação com Lucas há 3 dias), (asked on|pedido em) /,
        }),
      ).toBe(mark);
      // NOTE: a list row keeps the space in the piece; a card puts it between its pieces.
      expect(mark.querySelector("[data-review-lead]")?.textContent).toMatch(
        /^(In review with|Em aprovação com) ?$/,
      );
      expect(mark.querySelector("[data-review-who]")?.textContent).toBe(
        "Lucas",
      );
      fireEvent.focus(mark);
      expect((await screen.findByRole("tooltip")).textContent).toMatch(
        /^(In review with Lucas for 3 days|Em aprovação com Lucas há 3 dias) · /,
      );
    },
  );

  test("made today, the mark says since today", async () => {
    await show(
      <ul>
        <TaskRow task={inReview({ title: "Hoje" }, lucas, gabriel)} />
      </ul>,
    );
    expect(
      screen.getByRole("img", {
        name: /^(In review with Lucas since today|Em aprovação com Lucas desde hoje), /,
      }),
    ).toBe(document.querySelector<HTMLElement>("[data-review]") as HTMLElement);
  });
});

// NOTE: the verifier on fazer-ai/projects#277. A notification about a request names its people,
// since the planner's reminders have no actor to name; and "Cobrar" is offered as a button that
// works: when the approver already heard today (the reminder to them goes out with this very
// notification) it is shown disabled and says why, instead of answering with a refusal.
describe("a notification about a request names its people and offers a nudge that can go", () => {
  const nudgeButton = () =>
    screen.queryByRole("button", { name: /^(Nudge|Cobrar)$/ });
  const TOLD =
    /^(Lucas was already told today|Lucas já recebeu um aviso hoje)$/;
  const notice = (event: string, nudge: string | null, named = true) =>
    ({
      id: "900",
      kind: "review",
      actor: null,
      entityType: "TASK",
      entityId: "7",
      path: "/t/7",
      task: { id: "7", title: "Proposta" },
      project: null,
      excerpt: null,
      dueAt: null,
      readAt: null,
      archivedAt: null,
      createdAt: new Date().toISOString(),
      review: {
        event,
        id: "50",
        approver: named ? { id: "2", handle: "lucas", name: "Lucas" } : null,
        requestedBy: named ? { id: "3", handle: "ana", name: null } : null,
        nudge,
      },
    }) as never;

  test.each([
    [
      "stalled",
      /^(Your review request is still waiting with Lucas|Seu pedido de revisão continua esperando com Lucas)$/,
      /^(Your review request is still waiting|Seu pedido de revisão continua esperando)$/,
    ],
    [
      "reminder",
      /^(@ana is still waiting on your review|@ana continua esperando a sua revisão)$/,
      /^(Still waiting on your review|Continua esperando a sua revisão)$/,
    ],
    [
      "access_lost",
      /(: Lucas can no longer see the task|: Lucas não enxerga mais a tarefa)$/,
      /(the approver can no longer see the task|o aprovador não enxerga mais a tarefa)$/,
    ],
  ])("%s says who", async (event, named, bare) => {
    await show(
      <NotificationItem notification={notice(event, null)} onOpen={() => {}} />,
    );
    expect(screen.getByText(named)).toBeInTheDocument();
    cleanup();
    // NOTE: a row from before the people were kept reads as it did.
    await show(
      <NotificationItem
        notification={notice(event, null, false)}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText(bare)).toBeInTheDocument();
  });

  test("the approver already heard today: the button is shown, cannot be pressed, and says why", async () => {
    const api = await show(
      <NotificationItem
        notification={notice("stalled", "told_today")}
        onOpen={() => {}}
      />,
    );
    expect(nudgeButton()).toBeDisabled();
    expect(screen.getByText(TOLD)).toBeInTheDocument();
    fireEvent.click(nudgeButton() as HTMLElement);
    await act(async () => {});
    expect(api.writes()).toEqual([]);
  });

  test("one that can go goes, and after it the button says the approver was told", async () => {
    const api = await show(
      <NotificationItem
        notification={notice("stalled", "available")}
        onOpen={() => {}}
      />,
      {
        "POST /api/v1/tasks/:id/review/nudge": () => ({
          task: makeTask({
            id: "7",
            review: {
              ...review(lucas, gabriel, 3),
              approverToldToday: true,
              nudgeAvailableAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
          } as Partial<Task>),
        }),
      },
    );
    expect(nudgeButton()).toBeEnabled();
    expect(screen.queryByText(TOLD)).toBeNull();
    fireEvent.click(nudgeButton() as HTMLElement);
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await waitFor(() => expect(nudgeButton()).toBeDisabled());
    expect(screen.getByText(TOLD)).toBeInTheDocument();
  });

  // NOTE: Codex r3 and r10 on #277. What a nudge answered holds the button until the instant it
  // named, whatever a read says meanwhile; past it, the reads decide again.
  test("the button a nudge disabled lets go at the instant its answer named, then follows the reads", async () => {
    fakeTimersAtMidday();
    try {
      const at = new Date(Date.now() + 60_000).toISOString();
      let swap: (next: unknown) => void = () => {};
      function Holder() {
        const [current, setCurrent] = useState<unknown>(
          notice("stalled", "available"),
        );
        swap = setCurrent;
        return (
          <NotificationItem notification={current as never} onOpen={() => {}} />
        );
      }
      const api = await show(<Holder />, {
        "POST /api/v1/tasks/:id/review/nudge": () => ({
          task: makeTask({
            id: "7",
            review: {
              ...review(lucas, gabriel, 3),
              approverToldToday: true,
              nudgeAvailableAt: at,
            },
          } as Partial<Task>),
        }),
      });
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      fireEvent.click(nudgeButton() as HTMLElement);
      await settle(0);
      expect(nudgeButton()).toBeDisabled();
      expect(api.writes()).toHaveLength(1);
      // NOTE: a read that says a nudge can go, before the instant: an old one, and it changes nothing.
      await act(async () => swap(notice("stalled", "available")));
      expect(nudgeButton()).toBeDisabled();
      // NOTE: the next day: the approver can be told again, and the read says so.
      await settle(61_000);
      await act(async () => swap(notice("stalled", "available")));
      expect(nudgeButton()).toBeEnabled();
      expect(screen.queryByText(TOLD)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test("a request that is over offers nothing", async () => {
    await show(
      <NotificationItem
        notification={notice("stalled", null)}
        onOpen={() => {}}
      />,
    );
    expect(nudgeButton()).toBeNull();
    expect(screen.queryByText(TOLD)).toBeNull();
  });

  test("the panel does the same: disabled with its reason while the approver was told today", async () => {
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
    const told = {
      ...mine,
      review: { ...mine.review, approverToldToday: true },
    } as Task;
    const api = await show(<TaskReview task={told} onChanged={() => {}} />);
    expect(nudgeButton()).toBeDisabled();
    expect(screen.getByText(TOLD)).toBeInTheDocument();
    fireEvent.click(nudgeButton() as HTMLElement);
    await act(async () => {});
    expect(api.writes()).toEqual([]);
    cleanup();
    await show(<TaskReview task={mine} onChanged={() => {}} />);
    expect(nudgeButton()).toBeEnabled();
    expect(screen.queryByText(TOLD)).toBeNull();
  });

  test("a refusal from a race is said as a toast, in the words the API answered with", async () => {
    await show(
      <NotificationItem
        notification={notice("stalled", "available")}
        onOpen={() => {}}
      />,
      {
        "POST /api/v1/tasks/:id/review/nudge": () =>
          reply(409, {
            error:
              "O aprovador já foi avisado deste pedido hoje; tente de novo amanhã",
          }),
      },
    );
    fireEvent.click(nudgeButton() as HTMLElement);
    const said = await screen.findByText(
      "O aprovador já foi avisado deste pedido hoje; tente de novo amanhã",
    );
    expect(said.closest("li")?.firstElementChild).toHaveClass("text-error");
  });
});

// NOTE: Codex r4 on fazer-ai/projects#277. Whether "Cobrar" can go is the server's, and what a
// screen shows of it must not go stale: after any nudge, whatever came back (done, refused, lost),
// the screen reads again what it shows; and a button disabled for the day lets go at the instant
// the server named (`nudgeAvailableAt`, the start of the approver's next day), with no event to
// say so. The clock is the test's (fake timers).
describe("Cobrar's availability does not go stale", () => {
  const nudgeButton = () =>
    screen.queryByRole("button", { name: /^(Nudge|Cobrar)$/ });
  const TOLD =
    /^(Lucas was already told today|Lucas já recebeu um aviso hoje)$/;
  const tick = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });

  test.each([
    ["refused", () => reply(409, { error: "Já avisado hoje" })],
    ["failed", () => reply(500, { error: "Erro" })],
    ["done", () => ({ task: makeTask({ id: "7" }) })],
  ])(
    "the panel reads the task again after a nudge %s",
    async (_name, answer) => {
      let changed = 0;
      const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
      await show(<TaskReview task={mine} onChanged={() => changed++} />, {
        "POST /api/v1/tasks/:id/review/nudge": answer,
      });
      fireEvent.click(nudgeButton() as HTMLElement);
      await waitFor(() => expect(changed).toBe(1));
    },
  );

  test("the panel's button lets go at the start of the approver's next day, and reads the task", async () => {
    fakeTimersAtMidday();
    try {
      let changed = 0;
      const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
      const told = {
        ...mine,
        review: {
          ...mine.review,
          approverToldToday: true,
          nudgeAvailableAt: new Date(Date.now() + 60_000).toISOString(),
        },
      } as Task;
      await show(<TaskReview task={told} onChanged={() => changed++} />);
      expect(nudgeButton()).toBeDisabled();
      await tick(59_000);
      expect(nudgeButton()).toBeDisabled();
      await tick(2_000);
      expect(nudgeButton()).toBeEnabled();
      expect(screen.queryByText(TOLD)).toBeNull();
      expect(changed).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  const stalled = (nudge: string, at: string | null) =>
    ({
      id: "900",
      kind: "review",
      actor: null,
      entityType: "TASK",
      entityId: "7",
      path: "/t/7",
      task: { id: "7", title: "Proposta" },
      project: null,
      excerpt: null,
      dueAt: null,
      readAt: null,
      archivedAt: null,
      createdAt: new Date().toISOString(),
      review: {
        event: "stalled",
        id: "50",
        approver: { id: "2", handle: "lucas", name: "Lucas" },
        requestedBy: { id: "1", handle: "gabriel", name: "Gabriel" },
        nudge,
        nudgeAvailableAt: at,
      },
    }) as never;

  // NOTE: what reads the Inbox again: a list registered with the provider, counted.
  function InboxWith({
    children,
    reads,
  }: {
    children: ReactNode;
    reads: { count: number };
  }) {
    function Probe() {
      useNotificationsLive(async () => {
        reads.count += 1;
      });
      return null;
    }
    return (
      <NotificationsProvider enabled>
        <Probe />
        {children}
      </NotificationsProvider>
    );
  }

  test("the notification's button lets go at the start of the approver's next day, and reads the Inbox", async () => {
    fakeTimersAtMidday();
    try {
      const reads = { count: 0 };
      await show(
        <InboxWith reads={reads}>
          <NotificationItem
            notification={stalled(
              "told_today",
              new Date(Date.now() + 60_000).toISOString(),
            )}
            onOpen={() => {}}
          />
        </InboxWith>,
        { "GET /api/v1/notifications/counts": () => ({ unread: 0 }) },
      );
      expect(nudgeButton()).toBeDisabled();
      const before = reads.count;
      await tick(59_000);
      expect(nudgeButton()).toBeDisabled();
      await tick(2_000);
      expect(nudgeButton()).toBeEnabled();
      expect(screen.queryByText(TOLD)).toBeNull();
      expect(reads.count).toBeGreaterThan(before);
    } finally {
      jest.useRealTimers();
    }
  });

  // NOTE: Codex r7 on #277: a nudge that went through holds the panel's button with the instant it
  // answered even when reading the task again fails, and the next read that lands decides from then.
  test("a nudge sent from the panel holds the button past a failed read, and past any read", async () => {
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    let changed = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/review/nudge": () => ({
        task: {
          ...mine,
          review: {
            ...mine.review,
            approverToldToday: true,
            nudgeAvailableAt: at,
          },
        },
      }),
    });
    restore = api.restore;
    // NOTE: the read after the nudge fails: the panel keeps the task it had.
    const panel = (task: Task) => (
      <Providers>
        <TaskReview
          task={task}
          onChanged={() => {
            changed++;
          }}
        />
      </Providers>
    );
    const view = render(panel(mine));
    await act(async () => {});
    expect(nudgeButton()).toBeEnabled();
    fireEvent.click(nudgeButton() as HTMLElement);
    await waitFor(() => expect(changed).toBe(1));
    await act(async () => {});
    expect(nudgeButton()).toBeDisabled();
    expect(screen.getByText(TOLD)).toBeInTheDocument();
    view.rerender(panel(mine));
    expect(nudgeButton()).toBeDisabled();
    // NOTE: no read releases it before the instant the answer named (Codex r10): the approver
    // cannot become untold for this request before then.
    view.rerender(panel({ ...mine, review: { ...mine.review } } as Task));
    expect(nudgeButton()).toBeDisabled();
  });

  // NOTE: Codex r9 on #277: every `stalled` row armed its own timer, and rows that let go at the
  // same instant each read the Inbox again, every page of it. One schedule for the Inbox: the rows
  // that let go together read it once.
  test("rows that let go at the same instant read the Inbox once", async () => {
    fakeTimersAtMidday();
    try {
      const reads = { count: 0 };
      const at = new Date(Date.now() + 60_000).toISOString();
      const rows = ["900", "901", "902", "903", "904"].map((id, index) => {
        const row = stalled("told_today", at) as unknown as {
          id: string;
          review: { id: string };
        };
        return {
          ...row,
          id,
          review: { ...row.review, id: String(50 + index) },
        } as never;
      });
      await show(
        <InboxWith reads={reads}>
          {rows.map((row, index) => (
            <NotificationItem
              key={String(index)}
              notification={row}
              onOpen={() => {}}
            />
          ))}
        </InboxWith>,
        { "GET /api/v1/notifications/counts": () => ({ unread: 0 }) },
      );
      const buttons = () =>
        screen.queryAllByRole("button", { name: /^(Nudge|Cobrar)$/ });
      expect(buttons().every((button) => button.hasAttribute("disabled"))).toBe(
        true,
      );
      const before = reads.count;
      await tick(61_000);
      expect(buttons()).toHaveLength(5);
      expect(buttons().some((button) => button.hasAttribute("disabled"))).toBe(
        false,
      );
      expect(reads.count - before).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a nudge sent from the notification holds the button until the instant the API sent back", async () => {
    fakeTimersAtMidday();
    try {
      const at = new Date(Date.now() + 60_000).toISOString();
      await show(
        <NotificationItem
          notification={stalled("available", null)}
          onOpen={() => {}}
        />,
        {
          "POST /api/v1/tasks/:id/review/nudge": () => ({
            task: {
              ...makeTask({ id: "7" }),
              review: {
                ...review(lucas, gabriel, 3),
                approverToldToday: true,
                nudgeAvailableAt: at,
              },
            },
          }),
        },
      );
      fireEvent.click(nudgeButton() as HTMLElement);
      await tick(0);
      expect(nudgeButton()).toBeDisabled();
      await tick(59_000);
      expect(nudgeButton()).toBeDisabled();
      await tick(2_000);
      expect(nudgeButton()).toBeEnabled();
    } finally {
      jest.useRealTimers();
    }
  });

  test.each([
    ["refused", () => reply(409, { error: "Já avisado hoje" })],
    ["failed", () => reply(500, { error: "Erro" })],
    ["done", () => ({ task: makeTask({ id: "7" }) })],
  ])(
    "the notification reads the Inbox again after a nudge %s",
    async (_name, answer) => {
      const reads = { count: 0 };
      await show(
        <InboxWith reads={reads}>
          <NotificationItem
            notification={stalled("available", null)}
            onOpen={() => {}}
          />
        </InboxWith>,
        {
          "GET /api/v1/notifications/counts": () => ({ unread: 0 }),
          "POST /api/v1/tasks/:id/review/nudge": answer,
        },
      );
      const before = reads.count;
      fireEvent.click(nudgeButton() as HTMLElement);
      await waitFor(() => expect(reads.count).toBeGreaterThan(before));
    },
  );
});

// NOTE: the verifier on fazer-ai/projects#277 (s59, s30). The panel says what the issue promises,
// "em aprovação com <pessoa> desde <data>": since the day and hour it was asked, in the app's
// short form, or "desde hoje"; how long it has waited may follow. The state is the same for
// everyone who reads it, the approver included, who reads it as with "você".
describe("the panel says since when, to everyone", () => {
  pinClock();
  const line = () => {
    const said = document
      .querySelector("[data-review-wait]")
      ?.cloneNode(true) as HTMLElement | undefined;
    for (const hidden of said?.querySelectorAll("[aria-hidden='true']") ?? []) {
      hidden.remove();
    }
    return said?.textContent ?? null;
  };
  const section = () => {
    const said = document
      .querySelector("[data-review-section]")
      ?.cloneNode(true) as HTMLElement | undefined;
    for (const hidden of said?.querySelectorAll("[aria-hidden='true']") ?? []) {
      hidden.remove();
    }
    return said?.textContent ?? "";
  };
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  test("asked days ago: with whom, since the day and hour, and how long", async () => {
    const task = inReview({ id: "7" }, lucas, gabriel, 3);
    const review = task.review as NonNullable<Task["review"]>;
    await show(<TaskReview task={task} onChanged={() => {}} />);
    const when = shortDateTime(
      review.requestedAt,
      document.documentElement.lang || "en",
      TZ,
    );
    expect(line()).toMatch(
      new RegExp(`^(with Lucas since|com Lucas desde) ${literal(when)}$`),
    );
    expect(
      document
        .querySelector("[data-review-wait] time")
        ?.getAttribute("datetime"),
    ).toBe(review.requestedAt);
    expect(section()).toMatch(/· (3 days ago|há 3 dias)/);
    expect(section()).not.toMatch(/(asked on|pedido em)/);
  });

  test("asked today: since today, and nothing more about when", async () => {
    await show(
      <TaskReview
        task={inReview({ id: "7" }, lucas, gabriel, 0)}
        onChanged={() => {}}
      />,
    );
    expect(line()).toMatch(/^(with Lucas since today|com Lucas desde hoje)$/);
    expect(section()).not.toMatch(/(asked on|pedido em|· (today|hoje))/);
  });

  test("to the approver: in review, with you since then, and who asked", async () => {
    await show(
      <TaskReview
        task={inReview({ id: "7" }, gabriel, ana, 0)}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByText(/^(In review|Em aprovação)$/)).toBeInTheDocument();
    expect(line()).toMatch(/^(with you since today|com você desde hoje)$/);
    expect(section()).toMatch(/(asked by|pedido por)Ana/);
    expect(cards()).toEqual(["ana"]);
    cleanup();
    await show(
      <TaskReview
        task={inReview({ id: "7" }, gabriel, ana, 3)}
        onChanged={() => {}}
      />,
    );
    expect(line()).toMatch(/^(with you since|com você desde) \S/);
    expect(line()).not.toMatch(/(today|hoje)$/);
  });
});

// NOTE: Codex r10 on #277, the fifth round on whether "Cobrar" can go. What the server said of a
// request ("its approver heard today, until T") only moves forward while the request lives, so no
// read, early, late or failed, hands back a button the API would refuse before T; and holds that
// are already over when they are shown read the Inbox again once, not once per row.
describe("Cobrar stays held for the request until the instant the server named", () => {
  const nudgeButtons = () =>
    screen.queryAllByRole("button", { name: /^(Nudge|Cobrar)$/ });
  const panelNudge = () =>
    within(document.querySelector("[data-review-section]") as HTMLElement)
      .queryAllByRole("button", { name: /^(Nudge|Cobrar)$/ })
      .at(0);
  const TOLD =
    /^(Lucas was already told today|Lucas já recebeu um aviso hoje)$/;
  const later = () => new Date(Date.now() + 3_600_000).toISOString();
  const toldTask = (task: Task, at: string) =>
    ({
      ...task,
      review: { ...task.review, approverToldToday: true, nudgeAvailableAt: at },
    }) as Task;
  const panel = (task: Task) => (
    <Providers>
      <TaskReview task={task} onChanged={() => {}} />
    </Providers>
  );
  const stalled = (id: string, nudge: string, at: string | null) =>
    ({
      id,
      kind: "review",
      actor: null,
      entityType: "TASK",
      entityId: "7",
      path: "/t/7",
      task: { id: "7", title: "Proposta" },
      project: null,
      excerpt: null,
      dueAt: null,
      readAt: null,
      archivedAt: null,
      createdAt: new Date().toISOString(),
      review: {
        event: "stalled",
        id: "50",
        approver: { id: "2", handle: "lucas", name: "Lucas" },
        requestedBy: { id: "1", handle: "gabriel", name: "Gabriel" },
        nudge,
        nudgeAvailableAt: at,
      },
    }) as never;

  test("a live read that lands while the nudge is on its way does not undo the hold", async () => {
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
    const at = later();
    let answer: (value: unknown) => void = () => {};
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/review/nudge": () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    });
    restore = api.restore;
    const view = render(panel(mine));
    await act(async () => {});
    fireEvent.click(panelNudge() as HTMLElement);
    await act(async () => {});
    // NOTE: a read made before the nudge, landing while it is out: the approver not told yet.
    view.rerender(panel({ ...mine, review: { ...mine.review } } as Task));
    await act(async () => {
      answer({ task: toldTask(mine, at) });
    });
    await waitFor(() => expect(panelNudge()).toBeDisabled());
    expect(screen.getByText(TOLD)).toBeInTheDocument();
  });

  test("a stale read that lands after the nudge's answer does not enable the button", async () => {
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
    const at = later();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/review/nudge": () => ({
        task: toldTask(mine, at),
      }),
    });
    restore = api.restore;
    const view = render(panel(mine));
    await act(async () => {});
    fireEvent.click(panelNudge() as HTMLElement);
    await waitFor(() => expect(panelNudge()).toBeDisabled());
    view.rerender(panel({ ...mine, review: { ...mine.review } } as Task));
    expect(panelNudge()).toBeDisabled();
    expect(screen.getByText(TOLD)).toBeInTheDocument();
  });

  test("a refusal for the day holds the button with the instant it names, past a failed read", async () => {
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "POST /api/v1/tasks/:id/review/nudge": () =>
        reply(409, {
          error: "O aprovador já foi avisado deste pedido hoje",
          nudgeAvailableAt: later(),
        }),
    });
    restore = api.restore;
    render(panel(mine));
    await act(async () => {});
    fireEvent.click(panelNudge() as HTMLElement);
    await waitFor(() => expect(panelNudge()).toBeDisabled());
    expect(screen.getByText(TOLD)).toBeInTheDocument();
  });

  test("a nudge from the panel holds the same request's row in the Inbox", async () => {
    const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
    await show(
      <>
        <TaskReview task={mine} onChanged={() => {}} />
        <NotificationItem
          notification={stalled("900", "available", null)}
          onOpen={() => {}}
        />
      </>,
      {
        "POST /api/v1/tasks/:id/review/nudge": () => ({
          task: toldTask(mine, later()),
        }),
      },
    );
    expect(nudgeButtons()).toHaveLength(2);
    fireEvent.click(panelNudge() as HTMLElement);
    await waitFor(() =>
      expect(
        nudgeButtons().every((button) => button.hasAttribute("disabled")),
      ).toBe(true),
    );
  });

  test("a hold later than the read's instant keeps the button until the later one", async () => {
    fakeTimersAtMidday();
    try {
      const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
      holdNudge("50", new Date(Date.now() + 120_000).toISOString());
      await show(
        <TaskReview
          task={toldTask(mine, new Date(Date.now() + 60_000).toISOString())}
          onChanged={() => {}}
        />,
      );
      const settle = (ms: number) =>
        act(async () => {
          jest.advanceTimersByTime(ms);
          for (let i = 0; i < 5; i++) await Promise.resolve();
        });
      await settle(61_000);
      expect(panelNudge()).toBeDisabled();
      await settle(60_000);
      expect(panelNudge()).toBeEnabled();
    } finally {
      jest.useRealTimers();
    }
  });

  test("two panels of one task that read it the same way read it once when the hold lets go", async () => {
    fakeTimersAtMidday();
    try {
      let reads = 0;
      const reread = () => {
        reads += 1;
      };
      const mine = inReview({ id: "7", title: "Proposta" }, lucas, gabriel, 3);
      const told = toldTask(mine, new Date(Date.now() + 60_000).toISOString());
      await show(
        <>
          <TaskReview task={told} onChanged={reread} />
          <TaskReview task={told} onChanged={reread} />
        </>,
      );
      expect(nudgeButtons()).toHaveLength(2);
      await act(async () => {
        jest.advanceTimersByTime(61_000);
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(
        nudgeButtons().some((button) => button.hasAttribute("disabled")),
      ).toBe(false);
      expect(reads).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("fifty rows whose hold is already over when shown read the Inbox once", async () => {
    fakeTimersAtMidday();
    try {
      const reads = { count: 0 };
      function Probe() {
        useNotificationsLive(async () => {
          reads.count += 1;
        });
        return null;
      }
      const past = new Date(Date.now() - 1_000).toISOString();
      const rows = Array.from({ length: 50 }, (_, index) => {
        const row = stalled(
          String(900 + index),
          "told_today",
          past,
        ) as unknown as {
          review: object;
        };
        return {
          ...row,
          review: { ...row.review, id: String(500 + index) },
        } as never;
      });
      await show(
        <NotificationsProvider enabled>
          <Probe />
          {rows.map((row, index) => (
            <NotificationItem
              key={String(index)}
              notification={row}
              onOpen={() => {}}
            />
          ))}
        </NotificationsProvider>,
        { "GET /api/v1/notifications/counts": () => ({ unread: 0 }) },
      );
      await act(async () => {
        jest.advanceTimersByTime(10);
        for (let i = 0; i < 5; i++) await Promise.resolve();
      });
      expect(reads.count).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

// NOTE: the rebase over #293 (fazer-ai/projects#288): what a hold reads again when it lets go is one
// of the task views' paced rounds, never a reread of its own around the pace, and the pace never
// keeps the button held past the instant: it lets go on screen at T, and the round confirms it when
// a start is free.
describe("a hold that lets go goes through the paced round", () => {
  test("the button lets go at its instant, and the Inbox is read when the pace allows", async () => {
    const reads = { count: 0 };
    let spend: () => Promise<void> = async () => {};
    function Probe() {
      useNotificationsLive(async () => {
        reads.count += 1;
      });
      spend = useTasksLive().invalidate;
      return null;
    }
    const at = new Date(Date.now() + 600).toISOString();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => COUNTS,
      "GET /api/v1/notifications/counts": () => ({ unread: 0 }),
    });
    restore = api.restore;
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME as never, timezone: TZ, refresh: async () => {} }}
            >
              <TasksLiveProvider
                enabled
                socket={null}
                pace={{ burst: 1, refillMs: 2_000, rateLimitedMs: 1_000 }}
              >
                <NotificationsProvider enabled>
                  <Probe />
                  <NotificationItem
                    notification={
                      {
                        id: "900",
                        kind: "review",
                        actor: null,
                        entityType: "TASK",
                        entityId: "7",
                        path: "/t/7",
                        task: { id: "7", title: "Proposta" },
                        project: null,
                        excerpt: null,
                        dueAt: null,
                        readAt: null,
                        archivedAt: null,
                        createdAt: new Date().toISOString(),
                        review: {
                          event: "stalled",
                          id: "50",
                          approver: { id: "2", handle: "lucas", name: "Lucas" },
                          requestedBy: {
                            id: "1",
                            handle: "gabriel",
                            name: "Gabriel",
                          },
                          nudge: "told_today",
                          nudgeAvailableAt: at,
                        },
                      } as never
                    }
                    onOpen={() => {}}
                  />
                </NotificationsProvider>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    const button = () =>
      screen.queryByRole("button", { name: /^(Nudge|Cobrar)$/ });
    const wait = (ms: number) =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      });
    // NOTE: the one start in the bucket goes to a round now, so the next is 2 s away.
    await act(async () => {
      await spend();
    });
    const base = reads.count;
    expect(button()).toBeDisabled();
    await wait(800);
    expect(button()).toBeEnabled();
    expect(reads.count).toBe(base);
    await waitFor(() => expect(reads.count).toBe(base + 1), { timeout: 3_000 });
  }, 10_000);
});

// NOTE: fazer-ai/projects#336. Whoever asks declares what approving does, and the approver sees it
// on the control before acting: "Aprovar e concluir", or "Aprovar e devolver para <name>", the name
// of the person who asked (an agent's owner when an agent asked), on the panel's button and on the
// row's box, wherever the row is drawn.
describe("what approving does, on every control that approves", () => {
  const lucasAgent = {
    id: "8",
    handle: "lucas-agente",
    name: "Agente de Lucas",
    kind: "AGENT",
    ownerId: "2",
    owner: { id: "2", handle: "lucas", name: "Lucas" },
  };
  const myAgent = {
    id: "9",
    handle: "gabriel-agente",
    name: "Agente de Gabriel",
    kind: "AGENT",
    ownerId: "1",
    owner: { id: "1", handle: "gabriel", name: "Gabriel" },
  };
  const COMPLETE = /^(Approve and complete|Aprovar e concluir)$/;
  const BACK_TO_LUCAS =
    /^(Approve and return to Lucas|Aprovar e devolver para Lucas)$/;

  test("the panel's button says complete, or return to whoever asked", async () => {
    await show(
      <TaskReview
        task={inReview({ id: "7", title: "Proposta" }, gabriel, lucas)}
        onChanged={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: COMPLETE })).toBeInTheDocument();
    cleanup();
    await show(
      <TaskReview
        task={inReview(
          { id: "7", title: "Proposta" },
          gabriel,
          lucas,
          0,
          null,
          "return",
        )}
        onChanged={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", { name: BACK_TO_LUCAS }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: COMPLETE })).toBeNull();
  });

  test("an agent that asked is named by its owner, and one of mine that asked me says you", async () => {
    await show(
      <TaskReview
        task={inReview(
          { id: "7", title: "Proposta" },
          gabriel,
          lucasAgent as never,
          0,
          null,
          "return",
        )}
        onChanged={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", { name: BACK_TO_LUCAS }),
    ).toBeInTheDocument();
    cleanup();
    await show(
      <TaskReview
        task={inReview(
          { id: "7", title: "Proposta" },
          gabriel,
          myAgent as never,
          0,
          null,
          "return",
        )}
        onChanged={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /^(Approve and return to you|Aprovar e devolver para você)$/,
      }),
    ).toBeInTheDocument();
  });

  test("the row's box says the same, with the task's title, on a list and in the Reviews page's list", async () => {
    const back = inReview(
      { id: "7", title: "Proposta" },
      gabriel,
      lucas,
      0,
      null,
      "return",
    );
    const done = inReview({ id: "8", title: "Contrato" }, gabriel, ana);
    await show(
      <ul>
        <TaskRow task={back} />
        <TaskRow task={done} />
      </ul>,
    );
    const ROW_BACK =
      /^(Approve Proposta and return it to Lucas|Aprovar Proposta e devolver para Lucas)$/;
    const ROW_DONE = /^(Approve and complete|Aprovar e concluir) Contrato$/;
    expect(
      screen.getByRole("checkbox", { name: ROW_BACK }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: ROW_DONE }),
    ).toBeInTheDocument();
    cleanup();
    await show(<ReviewQueue side="me" page />, {
      "GET /api/v1/views/reviews": () => ({
        data: [back, done],
        total: 2,
        limit: 200,
        offset: 0,
      }),
    });
    expect(
      await screen.findByRole("checkbox", { name: ROW_BACK }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: ROW_DONE }),
    ).toBeInTheDocument();
  });

  test("approving one that returns says whom it went back to, offers no Undo, and reads again", async () => {
    const task = inReview(
      { id: "7", title: "Proposta" },
      gabriel,
      lucas,
      0,
      null,
      "return",
    );
    let changed = 0;
    const api = await show(
      <TaskReview task={task} onChanged={() => changed++} />,
      {
        "POST /api/v1/tasks/:id/review/approve": () => ({
          task: { ...task, review: null },
          rolled: null,
          effect: "return",
        }),
      },
    );
    fireEvent.click(screen.getByRole("button", { name: BACK_TO_LUCAS }));
    expect(
      await screen.findByText(
        /^(Approved and returned to Lucas|Aprovada e devolvida para Lucas)$/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^(Undo|Desfazer)$/ }),
    ).toBeNull();
    expect(api.writes()).toHaveLength(1);
    expect(api.writes()[0]).toMatchObject({
      path: "/api/v1/tasks/7/review/approve",
      body: { reviewId: "50" },
    });
    await waitFor(() => expect(changed).toBeGreaterThan(0));
  });
});

// NOTE: fazer-ai/projects#336. Asking for a review is also choosing what approving does, with the
// API's default for the reader already chosen: back to me when I am one of the task's assignees (or
// an agent of mine is), complete otherwise, a task with nobody assigned included.
describe("choosing what approving does when asking", () => {
  const people = [
    { ...lucas, email: "l@x.example", avatarUrl: null, owner: null },
  ];
  const assignee = (id: string, ownerId: string | null = null) => ({
    id,
    handle: `p${id}`,
    name: null,
    kind: ownerId ? "AGENT" : "HUMAN",
    avatarUrl: null,
    ownerId,
  });
  const choice = (name: RegExp) => screen.getByRole("radio", { name });
  const COMPLETE = /^(Complete the task|Concluir a tarefa)$/;
  const RETURN = /^(Return it to me|Devolver para mim)$/;

  const ask = async (task: Task) =>
    show(<TaskReview task={task} onChanged={() => {}} />, {
      "GET /api/v1/tasks/:id/review/approvers": (call) => {
        const data = call.query.get("kind") === "AGENT" ? [] : people;
        return { data, total: data.length, limit: 8, offset: 0 };
      },
      "POST /api/v1/tasks/:id/review": () =>
        reply(201, { task: { ...task, review: review(lucas, gabriel) } }),
    });

  const pickLucas = async () => {
    fireEvent.click(
      screen.getByRole("button", { name: /^(Request review|Pedir revisão)$/ }),
    );
    fireEvent.click(await screen.findByRole("option", { name: /^Lucas/ }));
  };

  test.each([
    ["assigned to me", [assignee("1")], RETURN],
    ["assigned to an agent of mine", [assignee("9", "1")], RETURN],
    ["assigned to someone else", [assignee("2")], COMPLETE],
    ["assigned to nobody", [], COMPLETE],
  ] as const)(
    "a task %s comes with the default chosen",
    async (_, assignees, chosen) => {
      await ask(makeTask({ id: "7", assignees: [...assignees] } as never));
      expect(choice(chosen)).toBeChecked();
      expect(choice(chosen === RETURN ? COMPLETE : RETURN)).not.toBeChecked();
    },
  );

  test("the choice is sent with the request, the default or the one picked", async () => {
    const api = await ask(
      makeTask({ id: "7", assignees: [assignee("1")] } as Partial<Task>),
    );
    await pickLucas();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.body).toEqual({
      approverId: "2",
      onApprove: "return",
    });
    cleanup();
    const again = await ask(
      makeTask({ id: "7", assignees: [assignee("1")] } as Partial<Task>),
    );
    fireEvent.click(choice(COMPLETE));
    expect(choice(COMPLETE)).toBeChecked();
    await pickLucas();
    await waitFor(() => expect(again.writes()).toHaveLength(1));
    expect(again.writes()[0]?.body).toEqual({
      approverId: "2",
      onApprove: "complete",
    });
  });
});
