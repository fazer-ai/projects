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
} from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { NotificationBell } from "@/client/components/notifications/NotificationBell";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import {
  NOTIFICATIONS_DEBOUNCE_MS,
  NotificationsProvider,
} from "@/client/contexts/NotificationsContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import { installFakeApi, reply } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";

// NOTE: Criterion 2 of fazer-ai/projects#88 on the web: the header shows the server's live unread
// count, opening an item marks it read and opens the task, and "Mark all read" zeroes the count.

holdMidday();

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

function notification(id: string, readAt: string | null = null) {
  return {
    id,
    kind: "mention",
    actor: { id: "2", handle: "bruno", name: "Bruno", kind: "HUMAN" },
    entityType: "TASK",
    entityId: `5${id}`,
    path: `/t/5${id}`,
    task: { id: `5${id}`, title: `Tarefa ${id}` },
    project: { id: "9", title: "Clientes" },
    excerpt: null,
    dueAt: null,
    readAt,
    archivedAt: null,
    createdAt: "2026-09-27T12:00:00.000Z",
  };
}

function Where() {
  const location = useLocation();
  return (
    <output data-testid="where">{location.pathname + location.search}</output>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function page(items: ReturnType<typeof notification>[], unread: number) {
  return { data: items, total: items.length, unread, limit: 8, offset: 0 };
}

// NOTE: the loading rows wait 300ms by default. A test about the window BEFORE they show holds it
// open ("never"), one about the rows themselves shows them at once ("now"), so no test races the
// clock on a loaded machine (as in popover-in-modal.test.tsx).
const REVEAL = { default: undefined, never: 3_600_000, now: 0 } as const;

function setup({
  list,
  reveal = "default",
  unreadFails = false,
}: {
  list?: () => Promise<ReturnType<typeof page> | ReturnType<typeof reply>>;
  reveal?: keyof typeof REVEAL;
  unreadFails?: boolean;
} = {}) {
  let unread = 2;
  const items = [notification("1"), notification("2")];
  const api = installFakeApi({
    "GET /api/v1/notifications/counts": () => ({ unread }),
    "GET /api/v1/notifications": () => list?.() ?? page(items, unread),
    "POST /api/v1/notifications/read": (call) => {
      const body = call.body as { ids?: string[]; all?: boolean };
      const before = unread;
      unread = body.all ? 0 : Math.max(0, unread - (body.ids?.length ?? 0));
      return { updated: before - unread, unread };
    },
    "POST /api/v1/notifications/unread": () =>
      unreadFails ? reply(500, { error: "x" }) : { updated: 1, unread },
  });
  restore = api.restore;
  const sockets = fakeSockets();
  render(
    <MeContext.Provider
      value={{
        me: undefined,
        timezone: "America/Sao_Paulo",
        refresh: async () => {},
      }}
    >
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={["/minhas"]}>
            <TasksLiveProvider enabled socket={sockets.factory}>
              <NotificationsProvider enabled>
                <NotificationBell revealLoadingAfterMs={REVEAL[reveal]} />
                <Where />
              </NotificationsProvider>
            </TasksLiveProvider>
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MeContext.Provider>,
  );
  return {
    api,
    sockets,
    setUnread: (n: number) => {
      unread = n;
    },
  };
}

const badge = () => screen.queryByTestId("notification-badge");
const settle = () =>
  act(
    () =>
      new Promise((resolve) =>
        setTimeout(resolve, NOTIFICATIONS_DEBOUNCE_MS * 2),
      ),
  );

describe("NotificationBell", () => {
  test("shows the server's unread count and follows notifications.changed live", async () => {
    const { sockets, setUnread } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    expect(
      screen.getByRole("button", { name: /inbox, 2 unread/i }),
    ).toBeInTheDocument();
    setUnread(3);
    act(() => {
      sockets.opened[0]?.open();
    });
    await settle();
    await waitFor(() => expect(badge()?.textContent).toBe("3"));
    setUnread(4);
    act(() => {
      sockets.opened[0]?.message({ type: "notifications.changed" });
    });
    await waitFor(() => expect(badge()?.textContent).toBe("4"));
  });

  // NOTE: Codex r7 on fazer-ai/projects#92: a task leaving the person's sight (moved into a private
  // project, deleted) arrives as `tasks.changed`, not as an Inbox event, and the server's list and
  // count leave its notification out. The bell rereads on it too.
  test("rereads the count when a task changes, since a task out of sight leaves the count", async () => {
    const { sockets, setUnread } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    act(() => {
      sockets.opened[0]?.open();
    });
    await settle();
    setUnread(1);
    act(() => {
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "51",
        projectId: "9",
        action: "moved",
      });
    });
    await waitFor(() => expect(badge()?.textContent).toBe("1"));
  });

  // NOTE: fazer-ai/projects#288. A file added to a task notifies nobody and hides nothing, and a
  // batch of them reread the count once per file.
  test("does not reread the count when only a task's attachments changed", async () => {
    const { api, sockets } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    act(() => {
      sockets.opened[0]?.open();
    });
    await settle();
    const counts = () =>
      api.calls.filter((c) => c.path === "/api/v1/notifications/counts").length;
    const before = counts();
    for (let i = 0; i < 3; i++) {
      act(() => {
        sockets.opened[0]?.message({
          type: "tasks.changed",
          taskId: "51",
          projectId: "9",
          action: "attachments",
        });
      });
      await settle();
    }
    expect(counts()).toBe(before);
  });

  // NOTE: Codex r1 on fazer-ai/projects#293. The Inbox rereads through the same hold a 429 sets on
  // the task views: what arrives during it is read once the hold is over.
  test("a 429 holds the count's reread until the window resets, then reads it once", async () => {
    const { api, sockets, setUnread } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    act(() => {
      sockets.opened[0]?.open();
    });
    await settle();
    const counts = () =>
      api.calls.filter((c) => c.path === "/api/v1/notifications/counts").length;
    const before = counts();
    act(() => {
      window.dispatchEvent(
        new CustomEvent("api:rate-limited", {
          detail: { headers: new Headers({ "RateLimit-Reset": "2" }) },
        }),
      );
    });
    setUnread(5);
    for (let i = 0; i < 3; i++) {
      act(() => {
        sockets.opened[0]?.message({ type: "notifications.changed" });
      });
      await settle();
    }
    expect(counts()).toBe(before);
    await waitFor(() => expect(badge()?.textContent).toBe("5"), {
      timeout: 3000,
    });
    expect(counts()).toBe(before + 1);
  });

  // NOTE: Codex r17 on fazer-ai/projects#92: taking the reader off a private project, or making a
  // public one private, reaches the people who could see it as `projects.changed`, with no
  // `tasks.changed` of its own, and the server's list and count now leave those notifications out.
  test("rereads the count when a project changes, since a project out of sight leaves the count", async () => {
    const { sockets, setUnread } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    act(() => {
      sockets.opened[0]?.open();
    });
    await settle();
    setUnread(1);
    act(() => {
      sockets.opened[0]?.message({
        type: "projects.changed",
        projectId: "9",
        action: "updated",
      });
    });
    await waitFor(() => expect(badge()?.textContent).toBe("1"));
  });

  test("opening an item marks it read and opens its task", async () => {
    const { api } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    const item = await screen.findByRole("button", { name: /Tarefa 1/ });
    fireEvent.click(item);
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/t/51"),
    );
    await waitFor(() =>
      expect(api.writes().map((c) => [c.path, c.body])).toEqual([
        ["/api/v1/notifications/read", { ids: ["1"] }],
      ]),
    );
    await waitFor(() => expect(badge()?.textContent).toBe("1"));
    expect(api.writes()[0]?.headers["idempotency-key"]).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#1408. The row may say read when it was just marked unread somewhere else.
  test("opening an item that looks read marks it read too", async () => {
    const { api } = setup({
      list: async () => page([notification("1", "2026-09-27T13:00:00Z")], 2),
    });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Tarefa 1/ }));
    await waitFor(() =>
      expect(api.writes().map((c) => [c.path, c.body])).toEqual([
        ["/api/v1/notifications/read", { ids: ["1"] }],
      ]),
    );
  });

  // NOTE: fazer-ai/projects#1408. The dot marks the opposite of what the row is and opens nothing.
  test("the dot marks one read and unread again, without opening it", async () => {
    const readAt: Record<string, string | null> = { "1": null };
    const { api, setUnread } = setup({
      list: async () => page([notification("1", readAt["1"])], 1),
    });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    const dot = await screen.findByRole("button", { name: "Mark read" });
    readAt["1"] = "2026-09-27T13:00:00.000Z";
    fireEvent.click(dot);
    const back = await screen.findByRole("button", { name: "Mark unread" });
    // NOTE: the same element, so the keyboard focus stays on it.
    expect(back).toBe(dot);
    await waitFor(() => expect(badge()?.textContent).toBe("1"));
    readAt["1"] = null;
    setUnread(2);
    fireEvent.click(back);
    await screen.findByRole("button", { name: "Mark read" });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    expect(api.writes().map((c) => [c.path, c.body])).toEqual([
      ["/api/v1/notifications/read", { ids: ["1"] }],
      ["/api/v1/notifications/unread", { ids: ["1"] }],
    ]);
    expect(screen.getByTestId("where").textContent).toBe("/minhas");
  });

  test("a failed mark says so and a double click writes once", async () => {
    const { api } = setup({
      list: async () => page([notification("1", "2026-09-27T13:00:00Z")], 2),
      unreadFails: true,
    });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    const dot = await screen.findByRole("button", { name: "Mark unread" });
    fireEvent.click(dot);
    fireEvent.click(dot);
    await screen.findByText("Could not mark the notification as unread");
    expect(api.writes()).toHaveLength(1);
  });

  test("an archived notification has no dot to press", async () => {
    setup({
      list: async () =>
        page(
          [
            {
              ...notification("1", "2026-09-27T13:00:00Z"),
              archivedAt: "2026-09-27T14:00:00Z",
            } as unknown as ReturnType<typeof notification>,
          ],
          2,
        ),
    });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    await screen.findByRole("button", { name: /Tarefa 1/ });
    expect(
      screen.queryAllByRole("button", { name: /^Mark (un)?read$/ }),
    ).toEqual([]);
  });

  test("Mark all read zeroes the count", async () => {
    const { api } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    fireEvent.click(
      await screen.findByRole("button", { name: /mark all read/i }),
    );
    // NOTE: asserted on the badge's text, not on the element: each failing poll of
    // `expect(element).toBeNull()` formats the element, inside the open popover, for its message,
    // about a second of CPU per poll, which took this test past Bun's 5s on a loaded machine
    // (fazer-ai/projects#96).
    await waitFor(() => expect(badge()?.textContent).toBeUndefined());
    expect(api.writes().map((c) => c.body)).toEqual([{ all: true }]);
    expect(
      screen.getByRole("button", { name: /^inbox$/i }),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#655. With the unread ones first (#228), a notification just read jumped
  // below every unread one on the next reread, and out of the panel past eight unread: it looked
  // like a bug. The panel asks for the newest eight, so reading one never moves it.
  test("the panel asks for the newest eight, not the unread ones first", async () => {
    const { api } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    await screen.findByRole("button", { name: /Tarefa 1/ });
    const lists = api.calls.filter(
      (c) => c.method === "GET" && c.path === "/api/v1/notifications",
    );
    expect(lists.map((c) => c.query.toString())).toEqual([
      "grouped=true&limit=8",
    ]);
  });

  // NOTE: fazer-ai/projects#655, keeping what #228 fixed: an unread notification older than the
  // newest eight is behind the badge and not in the panel, so the footer counts them and opens the
  // Inbox on the unread ones. The count is the list's own `unread`, read in the same answer.
  test("counts the unread ones the panel leaves out, and opens the Inbox on them", async () => {
    const items = [
      notification("1"),
      notification("2", "2026-09-27T13:00:00.000Z"),
      notification("3"),
    ];
    setup({ list: async () => page(items, 7) });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    const more = await screen.findByRole("link", { name: "5 more unread" });
    fireEvent.click(more);
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe(
        "/inbox?show=unread",
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull(),
    );
  });

  // NOTE: fazer-ai/projects#1130. The gear in the panel's header leads to the notification
  // settings and closes the panel; while the panel is out of sight it does nothing, like the footer.
  test("the gear in the panel's header opens the notification settings and closes the panel", async () => {
    setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    await screen.findByRole("button", { name: /Tarefa 1/ });
    const gear = screen.getByRole("link", { name: "Notification settings" });
    expect(gear).toHaveAttribute("href", "/settings/notifications");
    fireEvent.click(gear);
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe(
        "/settings/notifications",
      ),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull(),
    );
  });

  test("says nothing more when every unread one is in the panel", async () => {
    const items = [
      notification("1"),
      notification("2", "2026-09-27T13:00:00.000Z"),
    ];
    setup({ list: async () => page(items, 1) });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    fireEvent.click(screen.getByRole("button", { name: /inbox, 2 unread/i }));
    await screen.findByRole("button", { name: /Tarefa 1/ });
    expect(screen.queryByRole("link", { name: /more unread/ })).toBeNull();
    expect(
      screen.getByRole("link", { name: /see all notifications/i }),
    ).toBeInTheDocument();
  });

  test("a count past 99 is shown as 99+", async () => {
    const { setUnread, sockets } = setup();
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    setUnread(250);
    act(() => {
      sockets.opened[0]?.message({ type: "notifications.changed" });
    });
    await waitFor(() => expect(badge()?.textContent).toBe("99+"));
  });
});

// NOTE: fazer-ai/projects#243. The panel loads its list when it opens, so it used to be drawn with
// the loading rows (345px tall) and shrink into the list (146px for one notification) a moment
// later, or grow into a long one. It now follows the picker's lifecycle (useLoadOnOpen): out of
// sight until the first answer, the loading rows only after a moment, and once they showed, the
// panel's full height until it closes. The frames themselves are measured in Chromium
// (layout-tests/layout.test.ts).
describe("the bell's panel keeps one size on screen", () => {
  const open = () =>
    fireEvent.click(screen.getByRole("button", { name: /^inbox/i }));
  const HELD = "h-[min(32rem,calc(100dvh-5rem))]";

  test("it stays out of sight until its first answer, then shows the list", async () => {
    const gate = deferred<ReturnType<typeof page>>();
    setup({ list: () => gate.promise, reveal: "never" });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    open();
    const box = await screen.findByRole("dialog", { name: "Inbox" });
    expect(box).toHaveAttribute("data-ready", "false");
    expect(box).toHaveAttribute("data-floating-hidden");
    expect(box).toHaveClass("opacity-0");
    expect(screen.queryByText("Loading...")).toBeNull();
    await act(async () => {
      gate.resolve(page([notification("1")], 1));
    });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    expect(box).not.toHaveAttribute("data-floating-hidden");
    expect(box).not.toHaveClass("opacity-0");
    expect(box).not.toHaveClass(HELD);
    expect(screen.getByRole("button", { name: /Tarefa 1/ })).toBeVisible();
  });

  // NOTE: Radix puts the focus in the panel as it opens, on "Mark all read", while the panel is still
  // out of sight; neither it nor the link may act on what nobody has seen.
  test("nothing in the panel acts while it is out of sight", async () => {
    const gate = deferred<ReturnType<typeof page>>();
    const { api } = setup({ list: () => gate.promise, reveal: "never" });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    open();
    const box = await screen.findByRole("dialog", { name: "Inbox" });
    expect(box).toHaveAttribute("data-ready", "false");
    fireEvent.click(screen.getByRole("button", { name: /mark all read/i }));
    fireEvent.click(screen.getByRole("link", { name: /see all/i }));
    fireEvent.click(
      screen.getByRole("link", { name: "Notification settings" }),
    );
    await settle();
    expect(api.writes()).toEqual([]);
    expect(screen.getByTestId("where").textContent).toBe("/minhas");
  });

  // NOTE: fazer-ai/projects#1130, the holdout verifier on #1131. A Tab right after the bell opens
  // lands on the gear while the panel is still out of sight, when its tooltip is off; once the panel
  // shows, the gear that keeps the keyboard focus shows its tooltip, as a Tab to it would.
  test("the gear focused while the panel is out of sight shows its tooltip once the panel shows", async () => {
    const gate = deferred<ReturnType<typeof page>>();
    setup({ list: () => gate.promise, reveal: "never" });
    await waitFor(() => expect(badge()?.textContent).toBe("2"));
    open();
    const box = await screen.findByRole("dialog", { name: "Inbox" });
    expect(box).toHaveAttribute("data-ready", "false");
    const gear = screen.getByRole("link", { name: "Notification settings" });
    act(() => gear.focus());
    expect(screen.queryByRole("tooltip")).toBeNull();
    await act(async () => {
      gate.resolve(page([notification("1")], 2));
    });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    expect(
      await screen.findByRole("tooltip", { name: "Notification settings" }),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r1 on #247. Shown is a latch of the opening: a retry after a fast failure loads
  // again, and the panel already on screen must not vanish until that answer lands.
  test("a retry after a failed first answer keeps the panel on screen", async () => {
    let calls = 0;
    const retry = deferred<ReturnType<typeof page>>();
    setup({
      list: async () =>
        calls++ === 0 ? reply(500, { error: "boom" }) : retry.promise,
      reveal: "never",
    });
    open();
    const box = await screen.findByRole("dialog", { name: "Inbox" });
    const again = await screen.findByRole("button", { name: "Retry" });
    expect(box).toHaveAttribute("data-ready", "true");
    fireEvent.click(again);
    await waitFor(() => expect(calls).toBe(2));
    expect(box).toHaveAttribute("data-ready", "true");
    expect(box).not.toHaveAttribute("data-floating-hidden");
    expect(box).not.toHaveClass("opacity-0");
    await act(async () => {
      retry.resolve(page([notification("1")], 1));
    });
    await screen.findByRole("button", { name: /Tarefa 1/ });
    expect(box).toHaveAttribute("data-ready", "true");
  });

  // NOTE: Codex r2 on #247. Visible is the latch's call; what the panel shows while a retry loads is
  // DataBoundary's. After a fast failure the loading rows were never revealed, so a retry showed the
  // same error with Retry still enabled, and each click sent another request. The retry now shows
  // its progress where the error is, at the panel's size, with Retry busy and disabled.
  test("a retry after a fast failure shows its progress in place, and a second click sends nothing", async () => {
    let calls = 0;
    const retry = deferred<ReturnType<typeof page>>();
    setup({
      list: async () =>
        calls++ === 0 ? reply(500, { error: "boom" }) : retry.promise,
      reveal: "never",
    });
    open();
    const box = await screen.findByRole("dialog", { name: "Inbox" });
    const again = await screen.findByRole("button", { name: "Retry" });
    expect(again).toBeEnabled();
    fireEvent.click(again);
    await waitFor(() => expect(again).toBeDisabled());
    expect(again).toHaveAttribute("aria-busy", "true");
    fireEvent.click(again);
    await settle();
    expect(calls).toBe(2);
    expect(box).toHaveAttribute("data-ready", "true");
    await act(async () => {
      retry.resolve(page([notification("1")], 1));
    });
    await screen.findByRole("button", { name: /Tarefa 1/ });
    expect(calls).toBe(2);
  });

  test("an empty answer is an answer too: the empty state shows at its own size", async () => {
    setup({ list: async () => page([], 0) });
    open();
    const box = await screen.findByRole("dialog", { name: "Inbox" });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    expect(screen.getByText("Nothing here")).toBeInTheDocument();
    expect(box).not.toHaveClass(HELD);
  });

  test("a slow first answer shows the loading rows at the panel's full height, and a short answer keeps it", async () => {
    const gate = deferred<ReturnType<typeof page>>();
    setup({ list: () => gate.promise, reveal: "now" });
    open();
    const box = await screen.findByRole("dialog", { name: "Inbox" });
    await waitFor(() => expect(box).toHaveAttribute("data-ready", "true"));
    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(box).toHaveClass(HELD);
    await act(async () => {
      gate.resolve(page([notification("1")], 1));
    });
    await screen.findByRole("button", { name: /Tarefa 1/ });
    expect(screen.queryByText("Loading...")).toBeNull();
    expect(box).toHaveClass(HELD);
  });

  test("reopening loads afresh, out of sight again, not from the list it closed with", async () => {
    let calls = 0;
    const firstAnswer = deferred<ReturnType<typeof page>>();
    const laterAnswer = deferred<ReturnType<typeof page>>();
    setup({
      list: () => (calls++ === 0 ? firstAnswer : laterAnswer).promise,
      reveal: "never",
    });
    open();
    const first = await screen.findByRole("dialog", { name: "Inbox" });
    await act(async () => {
      firstAnswer.resolve(page([notification("1")], 1));
    });
    await waitFor(() => expect(first).toHaveAttribute("data-ready", "true"));
    expect(first).not.toHaveAttribute("inert");
    fireEvent.keyDown(first, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Inbox" })).toBeNull(),
    );
    open();
    const again = await screen.findByRole("dialog", { name: "Inbox" });
    expect(again).toHaveAttribute("data-ready", "false");
    expect(again).toHaveAttribute("data-floating-hidden");
    expect(calls).toBe(2);
  });
});
