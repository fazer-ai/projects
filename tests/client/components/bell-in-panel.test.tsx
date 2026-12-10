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
import { useRef, useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { useUnsavedChanges } from "@/client/components/Modal";
import { NotificationBell } from "@/client/components/notifications/NotificationBell";
import { TaskPanelHost } from "@/client/components/TaskPanel";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import { NotificationsProvider } from "@/client/contexts/NotificationsContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import { TaskNavigationProvider } from "@/client/lib/taskLinks";
import { installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";

// NOTE: fazer-ai/projects#389. The task panel is a modal sheet over the right edge, where the header's
// bell sits, and a modal hides and blocks everything outside it. So the panel carries the bell in its
// own header: reachable, read by a screen reader, and a notification opened from it moves the panel to
// where it points, as from the header with the panel closed.

let restore: (() => void) | undefined;

afterEach(() => {
  cleanup();
  restore?.();
  restore = undefined;
});

function notification(id: string) {
  return {
    id,
    kind: "mention",
    actor: { id: "2", handle: "bruno", name: "Bruno", kind: "HUMAN" },
    entityType: "TASK",
    entityId: `5${id}`,
    path: `/t/5${id}#c-7${id}`,
    task: { id: `5${id}`, title: `Tarefa ${id}` },
    project: { id: "9", title: "Clientes" },
    excerpt: null,
    dueAt: null,
    readAt: null,
    archivedAt: null,
    createdAt: "2026-09-27T12:00:00.000Z",
  };
}

let where = "";
function Where() {
  const location = useLocation();
  where = `${location.pathname}${location.search}${location.hash}`;
  return null;
}

function DraftBody({ id }: { id: string }) {
  const [draft, setDraft] = useState("");
  useUnsavedChanges(draft !== "");
  return (
    <>
      <p>body of {id}</p>
      <textarea
        aria-label="Draft"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
    </>
  );
}

function GuardedPanel() {
  const guardRef = useRef<(action: () => void) => void>((action) => action());
  return (
    <TaskNavigationProvider guardRef={guardRef}>
      <TaskPanelHost
        enabled
        renderBody={(id) => <DraftBody id={id} />}
        headerActions={<NotificationBell revealLoadingAfterMs={0} />}
        onGuardChange={(guard) => {
          guardRef.current = guard ?? ((action) => action());
        }}
      />
    </TaskNavigationProvider>
  );
}

// NOTE: #405. Makes the second item a comment on project 9 instead of a task.
let projectNotification = false;
// NOTE: #655. Unread notifications older than the two the list returns.
let olderUnread = 0;

function setup() {
  let unread = 2;
  const items = [
    notification("1"),
    projectNotification
      ? {
          ...notification("2"),
          entityType: "PROJECT",
          entityId: "9",
          path: "/p/9#c-77",
          task: null,
        }
      : notification("2"),
  ];
  const api = installFakeApi({
    "GET /api/v1/notifications/counts": () => ({ unread }),
    "GET /api/v1/notifications": () => ({
      data: items,
      total: items.length,
      unread: unread + olderUnread,
      limit: 8,
      offset: 0,
    }),
    "POST /api/v1/notifications/read": (call) => {
      const body = call.body as { ids?: string[] };
      unread = Math.max(0, unread - (body.ids?.length ?? 0));
      return { updated: 1, unread };
    },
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
          <MemoryRouter
            initialEntries={[
              "/",
              {
                pathname: "/t/42",
                state: { backgroundLocation: { pathname: "/" } },
              },
            ]}
            initialIndex={1}
          >
            <TasksLiveProvider enabled socket={sockets.factory}>
              <NotificationsProvider enabled>
                <GuardedPanel />
                <Where />
              </NotificationsProvider>
            </TasksLiveProvider>
          </MemoryRouter>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MeContext.Provider>,
  );
  return { api };
}

describe("the bell in the task panel (#389)", () => {
  test("an open panel carries the bell, and a notification opened from it moves the panel there", async () => {
    const { api } = setup();
    const panel = await screen.findByRole("dialog", { name: /^Task #42/ });
    const bell = await waitFor(() =>
      within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
    );
    fireEvent.click(bell);
    const item = await waitFor(() =>
      within(panel).getByRole("button", { name: /Tarefa 2/ }),
    );
    await act(async () => {
      fireEvent.click(item);
    });
    await waitFor(() => expect(where).toBe("/t/52#c-72"));
    expect(
      await screen.findByRole("dialog", { name: /^Task #52/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("body of 52")).toBeInTheDocument();
    expect(
      api.calls.some((call) => call.path === "/api/v1/notifications/read"),
    ).toBe(true);
  });

  // NOTE: Codex r1 on #404. The bell's "See all notifications" leaves the task for the Inbox, so from
  // the panel it goes through the same guard as a notification: a draft is asked about first.
  test("See all notifications from a panel with a draft asks before leaving", async () => {
    setup();
    const panel = await screen.findByRole("dialog", { name: /^Task #42/ });
    fireEvent.change(within(panel).getByRole("textbox", { name: "Draft" }), {
      target: { value: "half a thought" },
    });
    fireEvent.click(
      await waitFor(() =>
        within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
      ),
    );
    const seeAll = await waitFor(() =>
      within(panel).getByRole("link", { name: /See all notifications/ }),
    );
    await act(async () => {
      fireEvent.click(seeAll);
    });
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(where).toBe("/t/42");
    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));
    await waitFor(() => expect(where).toBe("/inbox"));
  });

  // NOTE: #655. The footer's "N more unread" leaves the task for the Inbox too, so it asks about a
  // draft first, and lands on the unread ones.
  test("N more unread from a panel with a draft asks before leaving", async () => {
    olderUnread = 3;
    try {
      setup();
      const panel = await screen.findByRole("dialog", { name: /^Task #42/ });
      fireEvent.change(within(panel).getByRole("textbox", { name: "Draft" }), {
        target: { value: "half a thought" },
      });
      fireEvent.click(
        await waitFor(() =>
          within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
        ),
      );
      const more = await waitFor(() =>
        within(panel).getByRole("link", { name: "3 more unread" }),
      );
      await act(async () => {
        fireEvent.click(more);
      });
      expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
      expect(where).toBe("/t/42");
      fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));
      await waitFor(() => expect(where).toBe("/inbox?show=unread"));
    } finally {
      olderUnread = 0;
    }
  });

  // NOTE: fazer-ai/projects#1130. The gear leaves the task for the notification settings, so it asks
  // about a draft first, like the footer's links. A click with a modifier is the browser's (a new tab,
  // a window, a download), so it leaves the panel and the draft alone, Alt included (Codex r1 on #1131).
  test("Notification settings from a panel with a draft asks before leaving, and a modified click leaves it alone", async () => {
    setup();
    const panel = await screen.findByRole("dialog", { name: /^Task #42/ });
    fireEvent.change(within(panel).getByRole("textbox", { name: "Draft" }), {
      target: { value: "half a thought" },
    });
    fireEvent.click(
      await waitFor(() =>
        within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
      ),
    );
    const gear = await waitFor(() =>
      within(panel).getByRole("link", { name: "Notification settings" }),
    );
    await act(async () => {
      fireEvent.click(gear, { altKey: true });
    });
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(where).toBe("/t/42");
    fireEvent.click(
      await waitFor(() =>
        within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
      ),
    );
    await act(async () => {
      fireEvent.click(
        await waitFor(() =>
          within(panel).getByRole("link", { name: "Notification settings" }),
        ),
      );
    });
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(where).toBe("/t/42");
    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));
    await waitFor(() => expect(where).toBe("/settings/notifications"));
  });

  // NOTE: the holdout verifier on #404. Escape closed the list and handed the focus back to the bell,
  // whose tooltip opened on that focus, so the second Escape closed only the tooltip, not the panel.
  test("the first Escape closes the bell's list, the second closes the panel", async () => {
    setup();
    const panel = await screen.findByRole("dialog", { name: /^Task #42/ });
    const bell = await waitFor(() =>
      within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
    );
    fireEvent.click(bell);
    await waitFor(() =>
      within(panel).getByRole("button", { name: /Tarefa 2/ }),
    );
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
    });
    await waitFor(() => expect(document.activeElement).toBe(bell));
    expect(screen.queryByRole("tooltip")).toBeNull();
    await act(async () => {
      fireEvent.keyDown(bell, { key: "Escape" });
    });
    await waitFor(() => expect(where).toBe("/"));
  });

  // NOTE: Codex r3 on #404. Opening a notification closes the list too, and that close came back to the
  // bell with its tooltip open, so Escape closed the tooltip and not the panel.
  test("after a notification opens from the panel's bell, Escape closes the panel", async () => {
    setup();
    const panel = await screen.findByRole("dialog", { name: /^Task #42/ });
    fireEvent.click(
      await waitFor(() =>
        within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
      ),
    );
    const item = await waitFor(() =>
      within(panel).getByRole("button", { name: /Tarefa 2/ }),
    );
    await act(async () => {
      fireEvent.click(item);
    });
    await waitFor(() => expect(where).toBe("/t/52#c-72"));
    await act(async () => {});
    expect(screen.queryByRole("tooltip")).toBeNull();
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
    });
    await waitFor(() => expect(where).toBe("/"));
  });

  // NOTE: Codex r4 on #404. The bell is the first control of the panel's header, so the dialog's
  // initial focus landed on it and opened its tooltip, and the first Escape closed the tooltip, not
  // the panel. The initial focus stays where it was before the bell, on the close button.
  test("an opening panel puts the focus on its close button, and Escape closes it", async () => {
    setup();
    const panel = await screen.findByRole("dialog", { name: /^Task #42/ });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(panel).getByRole("button", { name: /^Close$/ }),
      ),
    );
    expect(screen.queryByRole("tooltip")).toBeNull();
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
    });
    await waitFor(() => expect(where).toBe("/"));
  });
});

// NOTE: fazer-ai/projects#405. Opening a notification marks it read only once the navigation goes
// through: with a draft, "Keep editing" leaves it unread on the server, and "Discard" marks it.
describe("a notification opened over a draft (#405)", () => {
  const reads = (api: { calls: { path: string; body?: unknown }[] }) =>
    api.calls.filter((call) => call.path === "/api/v1/notifications/read");

  async function openOverDraft(name: RegExp) {
    const { api } = setup();
    const panel = await screen.findByRole("dialog", { name: /^Task #42/ });
    fireEvent.change(within(panel).getByRole("textbox", { name: "Draft" }), {
      target: { value: "half a thought" },
    });
    fireEvent.click(
      await waitFor(() =>
        within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
      ),
    );
    const row = await waitFor(() =>
      within(panel).getByRole("button", { name }),
    );
    await act(async () => {
      fireEvent.click(row);
    });
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    return { api };
  }

  test("Keep editing leaves a task's notification unread, and Discard marks it", async () => {
    const { api } = await openOverDraft(/Tarefa 2/);
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(where).toBe("/t/42");
    expect(reads(api)).toHaveLength(0);
    const panel = screen.getByRole("dialog", { name: /^Task #42/ });
    expect(within(panel).getByRole("textbox", { name: "Draft" })).toHaveValue(
      "half a thought",
    );
    fireEvent.click(
      within(panel).getByRole("button", { name: /Inbox, 2 unread/ }),
    );
    const row = await waitFor(() =>
      within(panel).getByRole("button", { name: /Tarefa 2/ }),
    );
    await act(async () => {
      fireEvent.click(row);
    });
    fireEvent.click(await screen.findByRole("button", { name: /^Discard$/ }));
    await waitFor(() => expect(where).toBe("/t/52#c-72"));
    await waitFor(() => expect(reads(api)).toHaveLength(1));
    expect(reads(api)[0]?.body).toEqual({ ids: ["2"] });
  });

  test("Keep editing leaves a project's notification unread", async () => {
    projectNotification = true;
    try {
      const { api } = await openOverDraft(/Clientes/);
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(where).toBe("/t/42");
      expect(reads(api)).toHaveLength(0);
      fireEvent.click(
        within(screen.getByRole("dialog", { name: /^Task #42/ })).getByRole(
          "button",
          { name: /Inbox, 2 unread/ },
        ),
      );
      const row = await waitFor(() =>
        within(screen.getByRole("dialog", { name: /^Task #42/ })).getByRole(
          "button",
          { name: /Clientes/ },
        ),
      );
      await act(async () => {
        fireEvent.click(row);
      });
      fireEvent.click(await screen.findByRole("button", { name: /^Discard$/ }));
      await waitFor(() => expect(where).toBe("/p/9#c-77"));
      await waitFor(() => expect(reads(api)).toHaveLength(1));
    } finally {
      projectNotification = false;
    }
  });
});
