/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useEffect, useState } from "react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "@/client/components/Toast";
import type { RowSession } from "@/client/components/tasks/RowAgentSession";
import { TaskListProvider } from "@/client/components/tasks/TaskListContext";
import { TaskRow } from "@/client/components/tasks/TaskRow";
import { MeContext } from "@/client/contexts/MeContext";
import {
  TasksLiveProvider,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import {
  patchResumeTemplates,
  resetRowResumeTemplatesForTests,
} from "@/client/lib/agentSessions";
import type { Task } from "@/client/lib/tasks";
import { deferred, installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";
import { findToast } from "../utils/toasts";

holdMidday();

// NOTE: fazer-ai/projects#1237. A row whose task has a session of the reader's that wrote on it
// copies that session's resume command from the list, without opening the task.

const ME = { user: { id: "1", handle: "lucas", name: "Lucas" } } as never;
const TEMPLATES = "GET /api/v1/me/resume-command-templates";

let restore: (() => void) | null = null;
let written: string[] = [];
let realClipboard: PropertyDescriptor | undefined;

beforeEach(() => {
  resetRowResumeTemplatesForTests();
  written = [];
  realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => void written.push(text) },
  });
});

afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  if (realClipboard)
    Object.defineProperty(navigator, "clipboard", realClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

function Providers({ children }: { children: ReactNode }) {
  return (
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: ME, timezone: "UTC", refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={null}>
              <TaskListProvider>{children}</TaskListProvider>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>
  );
}

function session(overrides: Partial<RowSession> = {}): RowSession {
  return {
    ownerId: "1",
    client: "claude-code",
    sessionId: "5d2dafb1",
    cwd: "/home/lucas/work/site",
    url: null,
    title: "fix login",
    lastSeenAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
    ...overrides,
  };
}

function mount(lastAgentSession: RowSession | null, title = "Pagar o DAS") {
  render(
    <Providers>
      <ul>
        <TaskRow task={makeTask({ id: "7", title, lastAgentSession })} />
      </ul>
    </Providers>,
  );
}

function serve(handler: () => unknown) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    [TEMPLATES]: handler,
  });
  restore = api.restore;
  return api;
}

const chip = (name: RegExp) => screen.findByRole("button", { name });

describe("the agent session on a task row", () => {
  test("copies the default command at once, and the toast names the session", async () => {
    const api = serve(() => ({ templates: {} }));
    mount(session());
    const button = await chip(
      /^Copy the command that reopens fix login · …\/work\/site, 3h ago$/,
    );
    await waitFor(() =>
      expect(
        api.calls.filter((c) => c.path.endsWith("templates")),
      ).toHaveLength(1),
    );
    act(() => {
      fireEvent.click(button);
    });
    await waitFor(() =>
      expect(written).toEqual([
        "cd /home/lucas/work/site && claude --resume 5d2dafb1",
      ]),
    );
    expect(
      await screen.findByText("Command copied: fix login · …/work/site"),
    ).toBeInTheDocument();
  });

  test("copies the person's own command, and names a session with no title by its client", async () => {
    serve(() => ({ templates: { codex: "cdx {id}" } }));
    mount(session({ client: "codex", title: null, cwd: null }));
    const button = await chip(/^Copy the command that reopens Codex, /);
    await waitFor(() => expect(button).toBeInTheDocument());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      fireEvent.click(button);
    });
    await waitFor(() => expect(written).toEqual(["cdx 5d2dafb1"]));
    expect(
      await screen.findByText("Command copied: Codex"),
    ).toBeInTheDocument();
  });

  test("a client with no command copies its session id, never a command made of it", async () => {
    serve(() => ({ templates: {} }));
    mount(session({ client: "cursor", title: null }));
    const button = await chip(/^Copy the session ID of cursor · …\/work\/site/);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      fireEvent.click(button);
    });
    await waitFor(() => expect(written).toEqual(["5d2dafb1"]));
  });

  test("a session with an address opens it, and reads no command", async () => {
    const api = serve(() => ({ templates: {} }));
    const opened: unknown[][] = [];
    const realOpen = window.open;
    window.open = ((...args: unknown[]) => {
      opened.push(args);
      return null;
    }) as typeof window.open;
    try {
      mount(session({ url: "https://cursor.example/s/1" }));
      act(() => {
        fireEvent.click(
          screen.getByRole("button", { name: /^Open the session fix login/ }),
        );
      });
      expect(opened[0]?.[0]).toBe("https://cursor.example/s/1");
      expect(written).toEqual([]);
      expect(api.calls.some((c) => c.path.endsWith("templates"))).toBe(false);
    } finally {
      window.open = realOpen;
    }
  });

  test("a click before the commands arrive copies nothing and says so", async () => {
    const later = deferred<unknown>();
    serve(() => later.promise);
    mount(session());
    const button = await chip(/^Copy the command that reopens fix login/);
    act(() => {
      fireEvent.click(button);
    });
    expect(
      await findToast("Your resume commands were not loaded yet. Try again."),
    ).toBeInTheDocument();
    expect(written).toEqual([]);
    await act(async () => {
      later.resolve({ templates: {} });
      await later.promise;
    });
  });

  test("a row with no session draws no chip, reads no command and offers nothing in its menu", async () => {
    const api = serve(() => ({ templates: {} }));
    mount(null);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.querySelector("[data-row-session]")).toBeNull();
    expect(api.calls.some((c) => c.path.endsWith("templates"))).toBe(false);
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Pagar o DAS" }),
      { button: 0, ctrlKey: false },
    );
    await screen.findByRole("menu");
    expect(
      screen.queryByRole("menuitem", { name: /agent session/ }),
    ).toBeNull();
  });

  test("the row's menu copies the same command", async () => {
    serve(() => ({ templates: {} }));
    mount(session());
    await chip(/^Copy the command that reopens fix login/);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "Actions for Pagar o DAS" }),
      { button: 0, ctrlKey: false },
    );
    const item = await screen.findByRole("menuitem", {
      name: /^Copy agent session command/,
    });
    // NOTE: a phone has no tooltip: the item itself says which session, where and when, as the chip.
    expect(item.textContent).toBe(
      "Copy agent session command3h agofix login · …/work/site",
    );
    act(() => {
      fireEvent.click(item);
    });
    await waitFor(() =>
      expect(written).toEqual([
        "cd /home/lucas/work/site && claude --resume 5d2dafb1",
      ]),
    );
  });

  test("two rows with sessions read the commands once", async () => {
    const api = serve(() => ({ templates: {} }));
    render(
      <Providers>
        <ul>
          <TaskRow task={makeTask({ id: "7", lastAgentSession: session() })} />
          <TaskRow
            task={makeTask({
              id: "8",
              title: "Emitir nota",
              lastAgentSession: session({ sessionId: "abc" }),
            })}
          />
        </ul>
      </Providers>,
    );
    await waitFor(() =>
      expect(document.querySelectorAll("[data-row-session]")).toHaveLength(2),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(api.calls.filter((c) => c.path.endsWith("templates"))).toHaveLength(
      1,
    );
  });

  test("a session that starts writing on a task reaches its row without a reload", async () => {
    // NOTE: the event reaches only the session's owner, and every view rereads on it.
    let server: Task = makeTask({ id: "7", lastAgentSession: null });
    let reads = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      [TEMPLATES]: () => ({ templates: {} }),
      "GET /api/v1/tasks/:id": () => {
        reads += 1;
        return server;
      },
    });
    restore = api.restore;
    function View() {
      const [task, setTask] = useState<Task | null>(null);
      const read = async () => {
        const res = await fetch("/api/v1/tasks/7");
        setTask((await res.json()) as Task);
      };
      useTasksLive(read);
      // biome-ignore lint/correctness/useExhaustiveDependencies: the first read, once on mount
      useEffect(() => {
        void read();
      }, []);
      return <ul>{task && <TaskRow task={task} />}</ul>;
    }
    const sockets = fakeSockets();
    render(
      <MemoryRouter>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME, timezone: "UTC", refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={sockets.factory}>
                <TaskListProvider>
                  <View />
                </TaskListProvider>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("button", { name: "Actions for Pagar o DAS" });
    act(() => sockets.opened[0]?.open());
    await waitFor(() => expect(reads).toBeGreaterThan(0));
    // NOTE: past the open's own reread (debounced), so only the event can bring the session.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    const before = reads;
    expect(document.querySelector("[data-row-session]")).toBeNull();
    server = { ...server, lastAgentSession: session() };
    act(() =>
      sockets.opened[0]?.message({
        type: "agent-sessions.changed",
        taskId: "7",
      }),
    );
    expect(
      await chip(/^Copy the command that reopens fix login/),
    ).toBeInTheDocument();
    expect(reads).toBeGreaterThan(before);
  });

  test("a crowded strip drops the session's time first, before the labels and the comment count, and keeps its mark", async () => {
    // NOTE: happy-dom lays nothing out: the strip needs 300px plus 60 for the chip with its time (20
    // with the mark alone) and 40 for the comment count, in 380px.
    serve(() => ({ templates: {} }));
    const drawn = (meta: HTMLElement) => {
      const chip = meta.querySelector("[data-row-session]");
      const comments = meta.querySelector("[data-comments]");
      return {
        time: chip !== null && (chip.textContent ?? "").trim() !== "",
        comments: comments !== null && !comments.classList.contains("sr-only"),
      };
    };
    const scroll = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollWidth",
    );
    const client = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientWidth",
    );
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (!this.hasAttribute("data-row-meta")) return 0;
        const now = drawn(this);
        return 300 + (now.time ? 60 : 20) + (now.comments ? 40 : 0);
      },
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute("data-row-meta") ? 380 : 0;
      },
    });
    try {
      render(
        <Providers>
          <ul>
            <TaskRow
              task={makeTask({
                id: "7",
                commentsCount: 2,
                priority: 3,
                labels: [
                  { id: "1", title: "fiscal", color: null },
                  { id: "2", title: "cliente", color: null },
                ],
                lastAgentSession: session(),
              })}
            />
          </ul>
        </Providers>,
      );
      const meta = document.querySelector("[data-row-meta]") as HTMLElement;
      await waitFor(() => expect(drawn(meta).time).toBe(false));
      expect(drawn(meta).comments).toBe(true);
      expect(meta.querySelectorAll("[data-label]")).toHaveLength(2);
      expect(
        meta.querySelector("[data-row-session] [data-client-icon]"),
      ).not.toBeNull();
      // NOTE: folded, its name still says when the session was seen.
      expect(
        screen.getByRole("button", {
          name: /^Copy the command that reopens fix login · …\/work\/site, 3h ago$/,
        }),
      ).toBeInTheDocument();
    } finally {
      for (const [name, original] of [
        ["scrollWidth", scroll],
        ["clientWidth", client],
      ] as const) {
        if (original)
          Object.defineProperty(HTMLElement.prototype, name, original);
        else Reflect.deleteProperty(HTMLElement.prototype, name);
      }
    }
  });

  test("a session seen in the last minute reads now, not a count of seconds", async () => {
    serve(() => ({ templates: {} }));
    mount(session({ lastSeenAt: new Date(Date.now() - 11_000).toISOString() }));
    expect(
      await chip(
        /^Copy the command that reopens fix login · …\/work\/site, now$/,
      ),
    ).toBeInTheDocument();
  });
  test("a save made under another account never becomes this person's command", async () => {
    let mine = "lucas {id}";
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      [TEMPLATES]: () => ({ templates: { "claude-code": mine } }),
      "PATCH /api/v1/me/resume-command-templates": () => ({
        templates: { "claude-code": "ana {id}" },
      }),
    });
    restore = api.restore;
    const reads = () =>
      api.calls.filter(
        (c) => c.method === "GET" && c.path.endsWith("templates"),
      ).length;
    mount(session());
    const button = await chip(/^Copy the command that reopens fix login/);
    await waitFor(() => expect(reads()).toBe(1));
    // NOTE: ana signed in on this tab and saved hers; lucas is back on the list.
    mine = "lucas2 {id}";
    await act(async () => {
      await patchResumeTemplates({ "claude-code": "ana {id}" });
    });
    await waitFor(() => expect(reads()).toBe(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      fireEvent.click(button);
    });
    await waitFor(() => expect(written).toEqual(["lucas2 5d2dafb1"]));
  });
  test("a save that overtakes a read in flight starts the next read, and the old answer never lands", async () => {
    const first = deferred<unknown>();
    let answer: () => unknown = () => first.promise;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      [TEMPLATES]: () => answer(),
      "PATCH /api/v1/me/resume-command-templates": () => ({
        templates: { "claude-code": "new {id}" },
      }),
    });
    restore = api.restore;
    const reads = () =>
      api.calls.filter(
        (c) => c.method === "GET" && c.path.endsWith("templates"),
      ).length;
    mount(session());
    const button = await chip(/^Copy the command that reopens fix login/);
    await waitFor(() => expect(reads()).toBe(1));
    answer = () => ({ templates: { "claude-code": "new {id}" } });
    await act(async () => {
      await patchResumeTemplates({ "claude-code": "new {id}" });
    });
    await waitFor(() => expect(reads()).toBe(2));
    await act(async () => {
      first.resolve({ templates: { "claude-code": "old {id}" } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    act(() => {
      fireEvent.click(button);
    });
    await waitFor(() => expect(written).toEqual(["new 5d2dafb1"]));
  });
  test("a row read for someone else, before another person signed in on this browser, offers nothing", async () => {
    const api = serve(() => ({ templates: {} }));
    mount(session({ ownerId: "2" }));
    await screen.findByText("Pagar o DAS");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(
      screen.queryByRole("button", { name: /reopens|session/i }),
    ).toBeNull();
    expect(api.calls.filter((c) => c.path.endsWith("templates"))).toHaveLength(
      0,
    );
  });
  test("the tooltip names the session, its client, when it was seen, its folder and what a click does", async () => {
    serve(() => ({ templates: {} }));
    mount(session());
    const button = await chip(/^Copy the command that reopens fix login/);
    act(() => {
      fireEvent.focus(button);
    });
    const tip = await screen.findByRole("tooltip");
    const text = tip.textContent ?? "";
    expect(text).toStartWith("fix loginClaude Code");
    expect(text).toContain("last seen 3 hours ago · ");
    expect(text).toContain("/home/lucas/work/site");
    expect(text).toEndWith("Click to copy the command");
  });
  test("the tooltip shows the whole folder when it fits and the last two folders when it would wrap", async () => {
    serve(() => ({ templates: {} }));
    const width = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollWidth",
    );
    // NOTE: jsdom lays nothing out: the folder reports wider than its box, as a long one does.
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get() {
        return this.hasAttribute("data-row-session-folder") &&
          this.textContent.startsWith("/")
          ? 500
          : 0;
      },
    });
    try {
      mount(session());
      const button = await chip(/^Copy the command that reopens fix login/);
      act(() => {
        fireEvent.focus(button);
      });
      const tip = await screen.findByRole("tooltip");
      await waitFor(() =>
        expect(
          tip.querySelector("[data-row-session-folder]")?.textContent,
        ).toBe("…/work/site"),
      );
    } finally {
      if (width)
        Object.defineProperty(HTMLElement.prototype, "scrollWidth", width);
      else
        delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
    }
  });
});
