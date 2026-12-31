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
import { MemoryRouter, useLocation } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { fakeCallsInFlight, installFakeApi } from "../utils/fakeApi";
import { raiseWaitCeiling } from "../utils/waitCeiling";

// NOTE: The real English catalogue, whatever another file registered: the rows are asserted by
// their translated text.
await stubModule("react-i18next", reactI18nextMock());

// NOTE: the live reread the Inbox registers, kept so a test can fire it as a socket signal would.
let liveRefetch: (() => Promise<void>) | null = null;
const { useNotificationsLive: realUseNotificationsLive } = await import(
  "@/client/contexts/NotificationsContext"
);
await stubModule("@/client/contexts/NotificationsContext", {
  useNotificationsLive: (refetch: () => Promise<void>) => {
    liveRefetch = refetch;
    return realUseNotificationsLive(refetch);
  },
});

// NOTE: a 429's hold over the tab's rereads, which a test can raise (`useLiveHold`).
let holding = false;
let holdChecks = 0;
const heldMs = () => {
  holdChecks += 1;
  return holding ? 5 : 0;
};
await stubModule("@/client/contexts/TasksLiveContext", {
  useLiveHold: () => heldMs,
});

const { ToastProvider } = await import("@/client/components/Toast");
const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
const { INBOX_PAGE_SIZE, InboxPage } = await import("@/client/pages/InboxPage");

// NOTE: The Inbox page of fazer-ai/projects#88: newest first as the server sends it, filters by
// unread, archived and kind in the address, marks read and archives per row, and pages on.

raiseWaitCeiling();

let restore: (() => void) | null = null;
afterEach(() => {
  holding = false;
  cleanup();
  restore?.();
  restore = null;
});

function notification(id: number, readAt: string | null = null) {
  return {
    id: String(id),
    kind: id === 2 ? "agent_created" : "assignment",
    actor:
      id === 2
        ? {
            id: "3",
            handle: "ana-agente",
            name: "Agente da Ana",
            kind: "AGENT",
            owner: { id: "4", handle: "ana", name: "Ana" },
          }
        : {
            id: "2",
            handle: "bruno",
            name: "Bruno",
            kind: "HUMAN",
            owner: null,
          },
    entityType: "TASK",
    entityId: String(100 + id),
    path: `/t/${100 + id}`,
    task: { id: String(100 + id), title: `Tarefa ${id}` },
    project: null,
    excerpt: id === 1 ? "Olha isso" : null,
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

function setup(path = "/inbox", total = 2) {
  const rows = Array.from({ length: total }, (_, i) =>
    notification(i + 1, i === 1 ? "2026-09-27T13:00:00.000Z" : null),
  );
  const api = installFakeApi({
    "GET /api/v1/notifications": (call) => {
      const offset = Number(call.query.get("offset") ?? 0);
      const limit = Number(call.query.get("limit") ?? 50);
      return {
        data: rows.slice(offset, offset + limit),
        total: rows.length,
        unread: 12,
        kindUnread: call.query.get("kind") ? 2 : 12,
        limit,
        offset,
      };
    },
    "POST /api/v1/notifications/read": () => ({ updated: 1, unread: 0 }),
    "POST /api/v1/notifications/archive": () => ({ updated: 1, unread: 0 }),
  });
  restore = api.restore;
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MemoryRouter initialEntries={[path]}>
          <InboxPage />
          <Where />
        </MemoryRouter>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  return api;
}

const reads = (api: ReturnType<typeof installFakeApi>) =>
  api.calls.filter((c) => c.method === "GET").map((c) => c.query.toString());

describe("InboxPage", () => {
  test("lists what the server sends, the unread ones marked, with a row action each", async () => {
    setup();
    const first = await screen.findByText("#101 Tarefa 1");
    const row = first.closest("li") as HTMLElement;
    expect(within(row).getByText("Unread")).toBeInTheDocument();
    expect(within(row).getByText("Olha isso")).toBeInTheDocument();
    expect(
      within(row).getByRole("button", { name: /mark read/i }),
    ).toBeInTheDocument();
    const second = screen
      .getByText("#102 Tarefa 2")
      .closest("li") as HTMLElement;
    expect(within(second).queryByText("Unread")).toBeNull();
    expect(
      within(second).queryByRole("button", { name: /mark read/i }),
    ).toBeNull();
    expect(
      within(second).getByRole("button", { name: /archive/i }),
    ).toBeInTheDocument();
    // NOTE: An agent's notification says whose agent it is.
    expect(within(second).getByText("Agente da Ana")).toBeInTheDocument();
    expect(within(second).getByText("(agent of Ana)")).toBeInTheDocument();
    expect(within(row).queryByText(/agent of/)).toBeNull();
  });

  test("the row's button says all of the line: the target as its name, then who did what and when, the excerpt and Unread only when it is", async () => {
    // NOTE: the whole line used to be the button's name. Since the line also holds the person
    // card (fazer-ai/projects#248) the button is the target, and what a screen reader hears on it
    // must still be the whole line, unread state included (Codex r3 on #252).
    setup();
    const unread = await screen.findByRole("button", { name: "#101 Tarefa 1" });
    const first = unread.getAttribute("aria-describedby")?.split(" ") ?? [];
    const said = (ids: string[]) =>
      ids.map((id) => document.getElementById(id)?.textContent ?? "(missing)");
    expect(said(first)).toEqual([
      expect.stringMatching(/^Bruno assigned you a task.+/),
      "Olha isso",
      "Unread",
    ]);
    expect(unread).toHaveAccessibleDescription(/Unread$/);

    const read = screen.getByRole("button", { name: "#102 Tarefa 2" });
    const second = read.getAttribute("aria-describedby")?.split(" ") ?? [];
    expect(said(second)).toEqual([
      expect.stringMatching(
        /^Agente da Ana \(agent of Ana\) created a task for you.+/,
      ),
    ]);
    expect(read).not.toHaveAccessibleDescription(/Unread/);
  });

  // NOTE: fazer-ai/projects#1130. The gear in the header leads to the notification settings.
  test("the gear in the header opens the notification settings", async () => {
    setup();
    await screen.findByText("#101 Tarefa 1");
    const gear = screen.getByRole("link", { name: "Notification settings" });
    expect(gear).toHaveAttribute("href", "/settings/notifications");
    fireEvent.click(gear);
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe(
        "/settings/notifications",
      ),
    );
  });

  test("the filters live in the address and reach the API", async () => {
    const api = setup("/inbox?show=unread&kind=mention");
    await screen.findByText("#101 Tarefa 1");
    expect(reads(api)[0]).toBe(
      "unread=true&kind=mention&grouped=true&limit=50",
    );
    fireEvent.click(screen.getByRole("radio", { name: /archived/i }));
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe(
        "/inbox?show=archived&kind=mention",
      ),
    );
    await waitFor(() =>
      expect(reads(api).at(-1)).toBe(
        "kind=mention&archived=true&grouped=true&limit=50",
      ),
    );
    fireEvent.change(screen.getByRole("combobox", { name: /kind/i }), {
      target: { value: "" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe(
        "/inbox?show=archived",
      ),
    );
  });

  // NOTE: fazer-ai/projects#1251. A saved link to a kind this person is not offered (bug reports, for
  // someone not an instance operator or with the reports off) reads as all kinds: the select shows
  // all kinds and the list asks for all of them, so the two never disagree.
  test("a kind the person is not offered reads as all kinds", async () => {
    const api = setup("/inbox?kind=bug_report");
    await screen.findByText("#101 Tarefa 1");
    expect(reads(api)[0]).toBe("grouped=true&limit=50");
    expect(
      (screen.getByRole("combobox", { name: /kind/i }) as HTMLSelectElement)
        .value,
    ).toBe("");
    expect(screen.queryByRole("option", { name: "Bug reports" })).toBeNull();
  });

  test("marking one read and archiving one write that notification, each with its own key", async () => {
    const api = setup();
    const row = (await screen.findByText("#101 Tarefa 1")).closest(
      "li",
    ) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /mark read/i }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    fireEvent.click(within(row).getByRole("button", { name: /archive/i }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    expect(api.writes().map((c) => [c.path, c.body])).toEqual([
      ["/api/v1/notifications/read", { ids: ["1"] }],
      ["/api/v1/notifications/archive", { ids: ["1"] }],
    ]);
    const keys = api.writes().map((c) => c.headers["idempotency-key"]);
    expect(keys[0]).toBeTruthy();
    expect(keys[0]).not.toBe(keys[1]);
  });

  test("Mark all read is one request", async () => {
    const api = setup();
    await screen.findByText("#101 Tarefa 1");
    fireEvent.click(screen.getByRole("button", { name: /mark all read/i }));
    await waitFor(() =>
      expect(api.writes().map((c) => c.body)).toEqual([{ all: true }]),
    );
  });

  // NOTE: fazer-ai/projects#228. Filtered to mentions it said "Unread (12)" next to two rows, and
  // "Mark all read" marked every kind, the ones the filter hid included.
  test("filtered by kind, the unread count is that kind's and Mark all read marks only that kind", async () => {
    const api = setup("/inbox?kind=mention");
    await screen.findByText("#101 Tarefa 1");
    expect(screen.getByRole("radio", { name: /^Unread\s*2$/ })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: /mark all read/i }));
    await waitFor(() =>
      expect(api.writes().map((c) => c.body)).toEqual([
        { all: true, kinds: ["mention"] },
      ]),
    );
  });

  test("with no kind, the unread count is the whole one", async () => {
    setup();
    await screen.findByText("#101 Tarefa 1");
    expect(screen.getByRole("radio", { name: /^Unread\s*12$/ })).toBeDefined();
  });

  test("an empty Inbox says so", async () => {
    setup("/inbox?show=unread", 0);
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
  });
});

// NOTE: fazer-ai/projects#974. "Load more" reads only the next page, from the id of the last row on
// screen, and adds it at the end: the rows already there stay mounted, and a live reread refreshes
// them down to the last one loaded without emptying the list.
describe("Inbox paged by cursor", () => {
  function cursorSetup(
    count: number,
    options: { failing?: boolean; legacy?: boolean } = {},
  ) {
    let rows = Array.from({ length: count }, (_, i) => notification(count - i));
    let hold: Promise<void> | null = null;
    let holds: (query: URLSearchParams) => boolean = () => true;
    // NOTE: how many handlers reached a hold, so a test waits on the handler, not on the call.
    let held = 0;
    let failing = options.failing ?? false;
    let kindUnread = 0;
    let fromCopy = false;
    const api = installFakeApi({
      "GET /api/v1/notifications": async (call) => {
        if (hold && holds(call.query)) {
          held += 1;
          await hold;
        }
        if (failing) throw new TypeError("Failed to fetch");
        const limit = Number(call.query.get("limit") ?? 50);
        if (options.legacy) {
          // NOTE: a replica from before #974: no cursor, pages by offset.
          const offset = Number(call.query.get("offset") ?? 0);
          return {
            data: rows.slice(offset, offset + limit),
            total: rows.length,
            unread: 0,
            kindUnread: 0,
            limit,
            offset,
          };
        }
        const before = call.query.get("before");
        const through = call.query.get("through");
        const matching = rows.filter(
          (row) =>
            (!before || Number(row.id) < Number(before)) &&
            (!through || Number(row.id) >= Number(through)),
        );
        // NOTE: as the service: a page of at most `limit`, with a cursor only when a row lies below.
        const data = matching.slice(0, limit);
        const last = data.at(-1);
        const page = {
          data,
          total: rows.length,
          unread: 0,
          kindUnread,
          limit,
          offset: 0,
          nextCursor: last && matching.length > limit ? last.id : null,
        };
        if (!fromCopy) return page;
        return new Response(JSON.stringify(page), {
          headers: {
            "content-type": "application/json",
            [OFFLINE_CACHED_HEADER]: "2026-12-31T10:00:00.000Z",
          },
        });
      },
      "POST /api/v1/notifications/read": () => ({ updated: 1, unread: 0 }),
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={["/inbox"]}>
            <InboxPage />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    return {
      api,
      add: (id: number) => {
        rows = [notification(id), ...rows];
      },
      insert: (id: number) => {
        rows = [...rows, notification(id)].sort(
          (a, b) => Number(b.id) - Number(a.id),
        );
      },
      remove: (ids: number[]) => {
        rows = rows.filter((row) => !ids.includes(Number(row.id)));
      },
      // NOTE: one task's row, named by its newest notification, in place of the rows of `drop`.
      groupAs: (drop: number[], ids: number[]) => {
        const newest = Math.max(...ids);
        const row = {
          ...notification(newest),
          task: { id: "900", title: "Agrupada" },
          group:
            ids.length > 1
              ? {
                  count: ids.length,
                  ids: ids.map(String),
                  actors: [notification(newest).actor],
                  path: "/t/900",
                  items: [notification(newest)],
                  moreComments: 0,
                }
              : null,
        };
        rows = [
          ...rows.filter((r) => !drop.includes(Number(r.id))),
          row as unknown as ReturnType<typeof notification>,
        ].sort((a, b) => Number(b.id) - Number(a.id));
      },
      setKindUnread: (n: number) => {
        kindUnread = n;
      },
      answerFromCopy: () => {
        fromCopy = true;
      },
      fail: (on: boolean) => {
        failing = on;
      },
      heldCount: () => held,
      holdReads: (which: (query: URLSearchParams) => boolean = () => true) => {
        holds = which;
        let release = () => {};
        const mine = new Promise<void>((resolve) => {
          release = resolve;
        });
        hold = mine;
        return () => {
          // NOTE: a later hold stays up when an earlier one is released.
          if (hold === mine) hold = null;
          release();
        };
      },
    };
  }

  test("Load more reads only the next page from the last row's id, and the rows on screen stay mounted", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { api } = cursorSetup(total);
    const firstRow = (
      await screen.findByText(`#${100 + total} Tarefa ${total}`)
    ).closest("li") as HTMLElement;
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#101 Tarefa 1");
    expect(
      screen.getByText(`#${100 + total} Tarefa ${total}`).closest("li") ===
        firstRow,
    ).toBe(true);
    expect(reads(api)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=4",
    ]);
    expect(screen.getAllByRole("listitem")).toHaveLength(total);
    expect(screen.queryByRole("button", { name: /load more/i })).toBeNull();
  });

  test("a live reread keeps the list on screen and reads it down to the last row loaded", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { api, add, holdReads } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#101 Tarefa 1");
    add(total + 1);
    const release = holdReads();
    const reread = liveRefetch?.();
    // NOTE: while the reread is in flight, every row loaded is still there.
    await waitFor(() => expect(reads(api).length).toBe(3));
    expect(screen.getAllByRole("listitem")).toHaveLength(total);
    release();
    await act(async () => {
      await reread;
    });
    await screen.findByText(`#${100 + total + 1} Tarefa ${total + 1}`);
    // NOTE: the first page, the same read as the first load, then the page below it as Load more asks
    // for it, so the offline copy holds both under the requests the Inbox makes when it reopens.
    expect(reads(api).slice(2)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=5",
    ]);
    expect(screen.getAllByRole("listitem")).toHaveLength(total + 1);
  });

  test("Load more clicked while a reread is out waits for it and continues below the rows it left", async () => {
    const total = 2 * INBOX_PAGE_SIZE + 3;
    const { api, holdReads } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    const release = holdReads();
    const reread = liveRefetch?.();
    await waitFor(() => expect(reads(api).length).toBe(3));
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    // NOTE: the page is not asked while the reread is out: it would land under rows the reread then
    // replaces, and vanish.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reads(api)).toHaveLength(3);
    release();
    await act(async () => {
      await reread;
    });
    await screen.findByText("#101 Tarefa 1");
    expect(reads(api)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=54",
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=54",
      "grouped=true&limit=50&before=4",
    ]);
    expect(screen.getAllByRole("listitem")).toHaveLength(total);
  });

  test("a reread asked while Load more is out reads down to the page it added", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { api, add, holdReads } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    const release = holdReads((q) => q.has("before"));
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() => expect(reads(api).length).toBe(2));
    add(total + 1);
    const reread = liveRefetch?.();
    release();
    await act(async () => {
      await reread;
    });
    await screen.findByText(`#${100 + total + 1} Tarefa ${total + 1}`);
    expect(reads(api)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=4",
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=5",
    ]);
    expect(screen.getByText("#101 Tarefa 1")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(total + 1);
  });

  test("a reread after every row loaded went elsewhere shows what is left from the top", async () => {
    const total = 2 * INBOX_PAGE_SIZE + 3;
    const { api, add, remove } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    // NOTE: another tab archived every row loaded; three older ones remain.
    remove(Array.from({ length: 2 * INBOX_PAGE_SIZE }, (_, i) => total - i));
    await act(async () => {
      await liveRefetch?.();
    });
    await screen.findByText("#103 Tarefa 3");
    expect(reads(api).slice(2)).toEqual(["grouped=true&limit=50"]);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /load more/i })).toBeNull();
    // NOTE: the list started over with no mark, so the next arrival rereads the first page whole.
    add(total + 1);
    await act(async () => {
      await liveRefetch?.();
    });
    await screen.findByText(`#${100 + total + 1} Tarefa ${total + 1}`);
    expect(reads(api).slice(3)).toEqual(["grouped=true&limit=50"]);
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
  });

  test("before Load more, a reread reads the first page alone and the list does not grow", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { api, add } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    add(total + 1);
    add(total + 2);
    await act(async () => {
      await liveRefetch?.();
    });
    await screen.findByText(`#${100 + total + 2} Tarefa ${total + 2}`);
    expect(reads(api)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50",
    ]);
    expect(screen.getAllByRole("listitem")).toHaveLength(INBOX_PAGE_SIZE);
  });

  test("an older row that starts matching after the end was reached brings Load more back", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { remove, insert } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    // NOTE: the end of the list is reached with rows 4 to 53; rows 1 to 3 are out of the filter.
    remove([1, 2, 3]);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /load more/i })).toBeNull(),
    );
    // NOTE: another tab archives row 2, below the tail, into this filter.
    insert(2);
    await act(async () => {
      await liveRefetch?.();
    });
    await screen.findByRole("button", { name: /load more/i });
  });

  test("arrivals at the top do not bring Load more back once the end was reached", async () => {
    const total = 2 * INBOX_PAGE_SIZE + 3;
    const { add } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    add(total + 1);
    add(total + 2);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#101 Tarefa 1");
    expect(screen.queryByRole("button", { name: /load more/i })).toBeNull();
  });

  test("Retry after a failed first load shows the retry as busy", async () => {
    const total = 3;
    const { fail, holdReads } = cursorSetup(total, { failing: true });
    const retry = await screen.findByRole("button", {
      name: /try again|retry/i,
    });
    fail(false);
    const release = holdReads();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /try again|retry/i }),
      ).toHaveAttribute("aria-busy", "true"),
    );
    release();
    await screen.findByText("#103 Tarefa 3");
  });

  test("a reread that fails keeps the rows on screen", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { fail } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fail(true);
    await act(async () => {
      await liveRefetch?.();
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(INBOX_PAGE_SIZE);
    expect(
      screen.getByRole("button", { name: /load more/i }),
    ).toBeInTheDocument();
  });
  test("a page asked for the old filter lands nowhere once the filter changes", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { api, holdReads } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    const release = holdReads((q) => q.has("before"));
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() => expect(reads(api).length).toBe(2));
    fireEvent.change(screen.getByRole("combobox", { name: /kind/i }), {
      target: { value: "comment" },
    });
    // NOTE: the new filter's first page does not wait for the old filter's read still out.
    await waitFor(() =>
      expect(reads(api).at(-1)).toBe("kind=comment&grouped=true&limit=50"),
    );
    await waitFor(() =>
      expect(screen.getAllByRole("listitem")).toHaveLength(INBOX_PAGE_SIZE),
    );
    // NOTE: and when that old read answers at last, it lands nowhere.
    release();
    await act(async () => {
      await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(INBOX_PAGE_SIZE);
    expect(screen.queryByText("#101 Tarefa 1")).toBeNull();
  });

  test("a reread of a list several pages long goes down page by page to the last row", async () => {
    const total = 3 * INBOX_PAGE_SIZE + 3;
    const { api, add } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText(`#${100 + total - 99} Tarefa ${total - 99}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    add(total + 1);
    await act(async () => {
      await liveRefetch?.();
    });
    await screen.findByText(`#${100 + total + 1} Tarefa ${total + 1}`);
    expect(reads(api).slice(3)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=105",
      "grouped=true&limit=50&before=55",
      "grouped=true&limit=50&before=5",
    ]);
    // NOTE: the last page read goes below the tail; the rows under it stay for Load more.
    expect(screen.getAllByRole("listitem")).toHaveLength(total - 2);
    expect(
      screen.getByRole("button", { name: /load more/i }),
    ).toBeInTheDocument();
  });

  test("against a replica from before the cursor, Load more does not ask the same page forever", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { api } = cursorSetup(total, { legacy: true });
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /load more/i })).toBeNull(),
    );
    expect(reads(api)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=4",
    ]);
    expect(screen.getAllByRole("listitem")).toHaveLength(INBOX_PAGE_SIZE);
  });

  test("arrivals never grow the list past where Load more left it", async () => {
    const total = 4 * INBOX_PAGE_SIZE + 3;
    const { api, add } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText(`#${100 + total - 99} Tarefa ${total - 99}`);
    for (const id of [total + 1, total + 2]) {
      add(id);
      await act(async () => {
        await liveRefetch?.();
      });
      await screen.findByText(`#${100 + id} Tarefa ${id}`);
    }
    // NOTE: each reread reads down to the row Load more left at the bottom (104) and stops there.
    expect(reads(api).slice(-3)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=156",
      "grouped=true&limit=50&before=106",
    ]);
    // NOTE: and shows the rows down to it, never the ones under it, which wait for Load more.
    expect(screen.getAllByRole("listitem")).toHaveLength(
      2 * INBOX_PAGE_SIZE + 2,
    );
    expect(
      screen.getByRole("button", { name: /load more/i }),
    ).toBeInTheDocument();
    // NOTE: Load more shows the rows the reread read under the mark and asks below the last of
    // them, the request that page continues with, the one the offline copy holds.
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#106 Tarefa 6");
    expect(reads(api).at(-1)).toBe("grouped=true&limit=50&before=56");
    expect(screen.getAllByRole("listitem")).toHaveLength(4 * INBOX_PAGE_SIZE);
  });
  // NOTE: fazer-ai/projects#1673. A task's row is named by its newest notification: retracted, the row comes
  // back under a lower id, here one page below the last row on screen (11).
  async function withGroupLast() {
    const tools = cursorSetup(2 * INBOX_PAGE_SIZE + 10);
    tools.groupAs([11, 1], [11, 1]);
    // NOTE: the first page was read before the group took its place at the bottom, which is below it.
    await screen.findByText("#210 Tarefa 110");
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#900 Agrupada");
    expect(screen.getAllByRole("listitem")).toHaveLength(2 * INBOX_PAGE_SIZE);
    return tools;
  }

  test("the last row stays when its newest notification is retracted and it moves below", async () => {
    const { api, groupAs, remove } = await withGroupLast();
    groupAs([11], [1]);
    await act(async () => {
      await liveRefetch?.();
    });
    expect(screen.getAllByText("#900 Agrupada")).toHaveLength(1);
    expect(screen.getByText("#102 Tarefa 2")).toBeInTheDocument();
    expect(reads(api).slice(-3)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=61",
      "grouped=true&limit=50&before=10",
    ]);
    // NOTE: and it stays on the rereads that follow, whose mark is now the row's own.
    await act(async () => {
      await liveRefetch?.();
    });
    expect(screen.getAllByText("#900 Agrupada")).toHaveLength(1);
    // NOTE: the rows above it, on screen since it moved, do not leave with it.
    remove([1]);
    await act(async () => {
      await liveRefetch?.();
    });
    expect(screen.queryByText("#900 Agrupada")).toBeNull();
    expect(screen.getByText("#102 Tarefa 2")).toBeInTheDocument();
  });

  test("Load more before the reread brings that row once, under its new id", async () => {
    const { groupAs } = await withGroupLast();
    groupAs([11], [1]);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#102 Tarefa 2");
    expect(screen.getAllByText("#900 Agrupada")).toHaveLength(1);
    expect(screen.getAllByRole("listitem").at(-1)).toHaveTextContent(
      "Agrupada",
    );
  });

  test("a page of the offline copy that still has that row where it was adds nothing", async () => {
    const { groupAs, answerFromCopy } = await withGroupLast();
    groupAs([], [1]);
    answerFromCopy();
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#102 Tarefa 2");
    expect(screen.getAllByText("#900 Agrupada")).toHaveLength(1);
    expect(screen.getAllByRole("listitem").at(-1)).toHaveTextContent(
      "Tarefa 2",
    );
  });

  test("the last row gone for good leaves the list where Load more left it", async () => {
    const { remove } = await withGroupLast();
    remove([11]);
    await act(async () => {
      await liveRefetch?.();
    });
    expect(screen.queryByText("#900 Agrupada")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(
      2 * INBOX_PAGE_SIZE - 1,
    );
    expect(screen.queryByText("#110 Tarefa 10")).toBeNull();
    expect(
      screen.getByRole("button", { name: /load more/i }),
    ).toBeInTheDocument();
  });

  test("every row on screen gone with the last one starts the list over with one page", async () => {
    const { api, groupAs, remove } = cursorSetup(5 * INBOX_PAGE_SIZE);
    groupAs([151, 1], [151, 1]);
    await screen.findByText("#350 Tarefa 250");
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#900 Agrupada");
    remove(Array.from({ length: 2 * INBOX_PAGE_SIZE }, (_, i) => 151 + i));
    await act(async () => {
      await liveRefetch?.();
    });
    expect(screen.queryByText("#900 Agrupada")).toBeNull();
    const shown = screen.getAllByRole("listitem").map((row) => row.textContent);
    expect(shown).toHaveLength(INBOX_PAGE_SIZE);
    await act(async () => {
      await liveRefetch?.();
    });
    expect(
      screen.getAllByRole("listitem").map((row) => row.textContent),
    ).toEqual(shown);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await waitFor(() =>
      expect(screen.getAllByRole("listitem")).toHaveLength(2 * INBOX_PAGE_SIZE),
    );
    expect(reads(api).at(-1)).toContain("before=");
  });

  test("a tab left open through many arrivals catches up with one page more than it showed", async () => {
    const total = 2 * INBOX_PAGE_SIZE + 3;
    const { api, add } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    for (let id = total + 1; id <= total + 4 * INBOX_PAGE_SIZE; id += 1)
      add(id);
    const before = reads(api).length;
    await act(async () => {
      await liveRefetch?.();
    });
    const newest = total + 4 * INBOX_PAGE_SIZE;
    await screen.findByText(`#${100 + newest} Tarefa ${newest}`);
    expect(reads(api).length - before).toBe(3);
    expect(screen.getAllByRole("listitem")).toHaveLength(3 * INBOX_PAGE_SIZE);
    expect(
      screen.getByRole("button", { name: /load more/i }),
    ).toBeInTheDocument();
  });

  test("Load more shows the rows the reread kept off screen even when the page below cannot load", async () => {
    const total = 4 * INBOX_PAGE_SIZE + 3;
    const { api, add, fail } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText(`#${100 + total - 99} Tarefa ${total - 99}`);
    add(total + 1);
    await act(async () => {
      await liveRefetch?.();
    });
    await screen.findByText(`#${100 + total + 1} Tarefa ${total + 1}`);
    fail(true);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    // NOTE: rows 103 to 55 were read by the reread under the mark (104); they show although the page
    // below them fails.
    await screen.findByText(/could not load more notifications/i);
    expect(screen.getByText("#155 Tarefa 55")).toBeInTheDocument();
    expect(screen.queryByText("#154 Tarefa 54")).toBeNull();
    expect(reads(api).at(-1)).toBe("grouped=true&limit=50&before=55");
  });
  test("arrivals one at a time never raise what the reread reads", async () => {
    const total = 2 * INBOX_PAGE_SIZE + 3;
    const { api, add } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    // NOTE: two arrivals one at a time take the list past two pages of rows on screen.
    for (const id of [total + 1, total + 2]) {
      add(id);
      await act(async () => {
        await liveRefetch?.();
      });
    }
    for (let id = total + 3; id < total + 3 + 3 * INBOX_PAGE_SIZE; id += 1)
      add(id);
    const before = reads(api).length;
    await act(async () => {
      await liveRefetch?.();
    });
    // NOTE: two pages asked, so a reread reads three at most, whatever the rows on screen.
    expect(reads(api).length - before).toBe(3);
    expect(screen.getAllByRole("listitem")).toHaveLength(3 * INBOX_PAGE_SIZE);
  });

  test("a Load more queued behind a reread that found the end asks nothing", async () => {
    const total = 2 * INBOX_PAGE_SIZE + 3;
    const { api, remove, holdReads } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    remove([1, 2, 3]);
    const release = holdReads();
    const reread = liveRefetch?.();
    await waitFor(() => expect(reads(api).length).toBe(3));
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    release();
    await act(async () => {
      await reread;
      await waitFor(() => expect(fakeCallsInFlight()).toBe(0));
    });
    expect(reads(api)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=54",
      "grouped=true&limit=50",
      "grouped=true&limit=50&before=54",
    ]);
    expect(screen.queryByRole("button", { name: /load more/i })).toBeNull();
  });
  test("Load more answered by the server brings its counts, the newest", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { setKindUnread } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    setKindUnread(4);
    await act(async () => {
      await liveRefetch?.();
    });
    const markAll = screen.getByRole("button", { name: /mark all read/i });
    await waitFor(() => expect(markAll).toBeEnabled());
    // NOTE: another tab read everything while this one's socket was down.
    setKindUnread(0);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#101 Tarefa 1");
    expect(markAll).toBeDisabled();
  });
  test("a reread of several pages shows the counts of the last page the server answered", async () => {
    const total = 2 * INBOX_PAGE_SIZE + 3;
    const { api, setKindUnread, holdReads } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    setKindUnread(4);
    const release = holdReads((q) => q.has("before"));
    const reread = liveRefetch?.();
    await waitFor(() => expect(reads(api).length).toBe(4));
    // NOTE: another tab reads everything between the reread's two requests.
    setKindUnread(0);
    release();
    await act(async () => {
      await reread;
    });
    expect(
      screen.getByRole("button", { name: /mark all read/i }),
    ).toBeDisabled();
  });
  test("a reread that fails over an empty list shows the error and Retry", async () => {
    const { fail } = cursorSetup(0);
    await screen.findByText(/nothing here|all caught up/i);
    fail(true);
    await act(async () => {
      await liveRefetch?.();
    });
    await screen.findByRole("button", { name: /try again|retry/i });
  });

  test("a reread whose next page fails keeps the counts its first page brought", async () => {
    const total = 2 * INBOX_PAGE_SIZE + 3;
    const { api, setKindUnread, holdReads, fail } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    setKindUnread(4);
    fireEvent.click(screen.getByRole("button", { name: /load more/i }));
    await screen.findByText("#104 Tarefa 4");
    await act(async () => {
      await liveRefetch?.();
    });
    const markAll = screen.getByRole("button", { name: /mark all read/i });
    await waitFor(() => expect(markAll).toBeEnabled());
    setKindUnread(0);
    const release = holdReads((q) => q.has("before"));
    const reread = liveRefetch?.();
    const count = reads(api).length;
    await waitFor(() => expect(reads(api).length).toBe(count + 2));
    fail(true);
    release();
    await act(async () => {
      await reread;
    });
    expect(markAll).toBeDisabled();
    expect(screen.getByText("#104 Tarefa 4")).toBeInTheDocument();
  });
  test("Retry stays busy until the last reread asked while it ran settles", async () => {
    const { api, fail, holdReads, heldCount } = cursorSetup(3, {
      failing: true,
    });
    const retry = await screen.findByRole("button", {
      name: /try again|retry/i,
    });
    const releaseFirst = holdReads();
    fireEvent.click(retry);
    // NOTE: the retry's handler is at its hold before the live reread is queued behind it.
    await act(async () => {
      await waitFor(() => expect(heldCount()).toBe(1));
    });
    const live = liveRefetch?.();
    const releaseSecond = holdReads();
    releaseFirst();
    // NOTE: the first retry failed (the fake still fails) and the live reread's handler holds.
    await act(async () => {
      await waitFor(() => expect(heldCount()).toBe(2));
    });
    expect(reads(api)).toHaveLength(3);
    expect(fakeCallsInFlight()).toBe(1);
    expect(
      screen.getByRole("button", { name: /try again|retry/i }),
    ).toHaveAttribute("aria-busy", "true");
    fail(false);
    releaseSecond();
    await act(async () => {
      await live;
    });
    await screen.findByText("#103 Tarefa 3");
  });
  test("a reread queued while a 429 holds the tab waits for the hold to end", async () => {
    const total = INBOX_PAGE_SIZE + 3;
    const { api } = cursorSetup(total);
    await screen.findByText(`#${100 + total} Tarefa ${total}`);
    holding = true;
    holdChecks = 0;
    const reread = liveRefetch?.();
    // NOTE: the read asks again and again whether the hold is over, and sends nothing while it holds.
    await waitFor(() => expect(holdChecks).toBeGreaterThan(3));
    expect(reads(api)).toEqual(["grouped=true&limit=50"]);
    holding = false;
    await act(async () => {
      await reread;
    });
    expect(reads(api)).toEqual([
      "grouped=true&limit=50",
      "grouped=true&limit=50",
    ]);
  });
});

// NOTE: fazer-ai/projects#1350. A row of several notifications of one task is opened, marked and archived
// whole, and opens where the server says the row leads.
describe("a row of several notifications", () => {
  async function openGrouped(ids: string[]) {
    const row = {
      ...notification(1),
      id: ids[0],
      group: {
        count: ids.length,
        ids,
        actors: [notification(1).actor],
        path: "/t/101#c-7",
        items: [notification(1)],
        moreComments: 0,
      },
    };
    const api = installFakeApi({
      "GET /api/v1/notifications": () => ({
        data: [row],
        total: 1,
        unread: 1,
        kindUnread: 1,
        limit: 50,
        offset: 0,
        nextCursor: null,
      }),
      "POST /api/v1/notifications/read": () => ({ updated: 1, unread: 0 }),
      "POST /api/v1/notifications/archive": () => ({ updated: 1, unread: 0 }),
    });
    restore = api.restore;
    function Hash() {
      return <output data-testid="hash">{useLocation().hash}</output>;
    }
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={["/inbox"]}>
            <InboxPage />
            <Hash />
            <Where />
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const button = await screen.findByRole("button", { name: "#101 Tarefa 1" });
    const sent = (what: string) =>
      api.calls
        .filter((call) => call.path === `/api/v1/notifications/${what}`)
        .map((call) => (call.body as { ids: string[] }).ids);
    return { button, sent };
  }

  test("a click opens the row's place and marks every one of it read", async () => {
    const { button, sent } = await openGrouped(["9", "8", "7"]);
    fireEvent.click(button);
    await waitFor(() => expect(sent("read")).toEqual([["9", "8", "7"]]));
    expect(screen.getByTestId("where").textContent).toBe("/t/101");
    expect(screen.getByTestId("hash").textContent).toBe("#c-7");
  });

  test("the dot and Archive take all of it", async () => {
    const { sent } = await openGrouped(["9", "8"]);
    fireEvent.click(screen.getByRole("button", { name: /^mark read$/i }));
    await waitFor(() => expect(sent("read")).toEqual([["9", "8"]]));
    fireEvent.click(screen.getByRole("button", { name: /^archive$/i }));
    await waitFor(() => expect(sent("archive")).toEqual([["9", "8"]]));
  });

  test("a row of hundreds goes in one write, so it stays one row", async () => {
    const ids = Array.from({ length: 450 }, (_, i) => String(1000 - i));
    const { button, sent } = await openGrouped(ids);
    fireEvent.click(button);
    await waitFor(() =>
      expect(sent("read").map((batch) => batch.length)).toEqual([450]),
    );
    expect(sent("read").flat()).toEqual(ids);
  });
});
