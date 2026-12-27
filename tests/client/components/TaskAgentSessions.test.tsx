/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { act, useEffect, useRef } from "react";
import { MemoryRouter, useLocation } from "react-router";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { Modal, useModalController } from "@/client/components/Modal";
import { ToastProvider } from "@/client/components/Toast";
import {
  previewsOf,
  relativeTime,
  shortCwd,
  TaskAgentSessions,
} from "@/client/components/tasks/TaskAgentSessions";
import { MeContext } from "@/client/contexts/MeContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import { advanceNowForTests } from "@/client/hooks/useNow";
import type { AgentSession } from "@/client/lib/agentSessions";
import { expectEmptyState } from "@/tests/utils/empty-state";
import { installFakeApi, reply } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";

// NOTE: fazer-ai/projects#1033. The task panel lists the person's agent sessions on the task, each
// with the command that reopens it, and draws nothing while there are none.

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

const ME = { user: { id: "1", handle: "lucas", name: "Lucas" } } as never;

function session(overrides: Partial<AgentSession>): AgentSession {
  return {
    id: "7",
    taskId: "12",
    client: "claude-code",
    sessionId: "5d2dafb1",
    cwd: "/home/lucas/work/site",
    url: null,
    wrote: true,
    firstSeenAt: "2026-12-01T18:00:00.000Z",
    lastSeenAt: "2026-12-01T19:30:00.000Z",
    agent: { id: "3", handle: "lucas-agent", name: "Agente de Lucas" },
    ...overrides,
  } as AgentSession;
}

function Harness() {
  const confirm = useModalController<ConfirmPayload>();
  return (
    <>
      <TaskAgentSessions taskId="12" confirm={confirm} />
      <ConfirmDialog modal={confirm} />
    </>
  );
}

function mount(sockets = fakeSockets()) {
  render(
    <MemoryRouter>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: ME, timezone: "UTC", refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={sockets.factory}>
              <Harness />
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

function serve(
  list: AgentSession[],
  templates: Record<string, string> | (() => unknown) = {},
  // NOTE: whether the person has a session on some other task: the panel's empty state shows only
  // while there is none anywhere (fazer-ai/projects#1039).
  anyRecorded = true,
  routes: Parameters<typeof installFakeApi>[0] = {},
) {
  let current = list;
  let deleteFails = 0;
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/tasks/:id/agent-sessions": (call) => {
      const limit = Number(call.query.get("limit") ?? 20);
      const offset = Number(call.query.get("offset") ?? 0);
      return {
        data: current.slice(offset, offset + limit),
        total: current.length,
        limit,
        offset,
        anyRecorded: anyRecorded || current.length > 0,
      };
    },
    "GET /api/v1/me/resume-command-templates":
      typeof templates === "function" ? templates : () => ({ templates }),
    "DELETE /api/v1/agent-sessions/:id": (call) => {
      const id = call.path.split("/").pop() as string;
      current = current.filter((s) => s.id !== id);
      // NOTE: the removal lands and its answer is lost, as many times as asked.
      if (deleteFails > 0) {
        deleteFails -= 1;
        return reply(503, { error: "down" });
      }
      return { deleted: { id } };
    },
    ...routes,
  });
  restore = api.restore;
  return {
    ...api,
    set(next: AgentSession[]) {
      current = next;
    },
    failDeletes(times: number) {
      deleteFails = times;
    },
    recordElsewhere() {
      anyRecorded = true;
    },
  };
}

const copyCommand = (command: string) =>
  screen.findByRole("button", {
    name: `Copy the command that reopens this session: ${command}`,
  });

// NOTE: the chevron's menu (fazer-ai/projects#1042), where the whole command, the other copies, the
// agent, the edit link and the removal live.
async function openMenu(client = "Claude Code") {
  const trigger = await screen.findByRole("button", {
    name: `More ways to copy the ${client} session`,
  });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
  return screen.findByRole("menu");
}

describe("TaskAgentSessions", () => {
  // NOTE: fazer-ai/projects#1041.
  test("with sessions of two agents, each agent's name opens the card that leads to its owner", async () => {
    serve(
      [
        session({ id: "1" }),
        session({
          id: "2",
          agent: { id: "4", handle: "lucas-robo", name: "Robô" },
        } as Partial<AgentSession>),
      ],
      {},
      true,
      {
        "GET /api/v1/people/:handle": () => ({
          id: "4",
          handle: "lucas-robo",
          name: "Robô",
          kind: "AGENT",
          timezone: "UTC",
          avatarUrl: null,
          owner: { id: "1", handle: "lucas", name: "Lucas", avatarUrl: null },
        }),
      },
    );
    mount();
    const name = await screen.findByRole("button", { name: "Robô: open card" });
    // NOTE: a long name is cut, so the session's own title keeps its room.
    expect(within(name).getByText("Robô")).toHaveClass("max-w-32", "truncate");
    fireEvent.click(name);
    const card = await screen.findByRole("dialog", { name: "Robô's card" });
    expect(
      await within(card).findByRole("link", { name: "Lucas" }),
    ).toHaveAttribute("href", "/pessoas/lucas");
  });

  test("draws nothing when the person has no session on the task", async () => {
    const api = serve([]);
    mount();
    await waitFor(() =>
      expect(api.calls.some((c) => c.path.endsWith("/agent-sessions"))).toBe(
        true,
      ),
    );
    expect(screen.queryByText("Agent sessions")).toBeNull();
  });

  test("offers the default command, entering the session's folder first", async () => {
    serve([session({})]);
    mount();
    expect(await screen.findByText("Agent sessions")).toBeInTheDocument();
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(
      await copyCommand("cd /home/lucas/work/site && claude --resume 5d2dafb1"),
    ).toBeInTheDocument();
    expect(screen.getByText("…/work/site")).toBeInTheDocument();
  });

  test("the whole command is read in the menu, a click away and never a hover", async () => {
    // NOTE: fazer-ai/projects#1042: a long command ended in "..." with no way to read it.
    const cwd = `/home/lucas/${"a-very-long-folder-name/".repeat(10)}site`;
    serve([session({ cwd })]);
    mount();
    const command = `cd ${cwd} && claude --resume 5d2dafb1`;
    await copyCommand(command);
    expect(screen.queryByText(command)).toBeNull();
    const menu = await openMenu();
    expect(within(menu).getByText(command)).toBeInTheDocument();
    expect(document.querySelector("[data-agent-session] [title]")).toBeNull();
  });

  test("an agent's directory reaches the command quoted, never as shell syntax", async () => {
    serve([session({ cwd: "/tmp/$(rm -rf ~)" })]);
    mount();
    expect(
      await copyCommand("cd '/tmp/$(rm -rf ~)' && claude --resume 5d2dafb1"),
    ).toBeInTheDocument();
  });

  test("a client with no command copies the session ID as it is, not a command", async () => {
    // NOTE: Codex r2 on #1037: the id alone, pasted, would run as a command.
    serve([session({ client: "cursor", sessionId: "rm" })]);
    mount();
    expect(
      await screen.findByRole("button", { name: /Copy the session ID: rm/ }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /reopens/ })).toBeNull();
    // NOTE: Codex r3 on #1037: told apart on sight, not only by its accessible name.
    expect(screen.getByText("Copy session ID")).toBeInTheDocument();
  });

  test("Copy waits for the person's commands, and a failed read offers a retry", async () => {
    // NOTE: Codex r1 on #1037: an unread template map is not "the defaults".
    let fail = true;
    serve([session({})], () =>
      fail
        ? reply(503, { error: "down" })
        : { templates: { "claude-code": "cr {id}" } },
    );
    mount();
    expect(
      await screen.findByText("Could not load your commands."),
    ).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(
      screen.queryByRole("button", { name: /claude --resume/ }),
    ).toBeNull();
    fail = false;
    fireEvent.click(retry);
    expect(await copyCommand("cr 5d2dafb1")).toBeInTheDocument();
  });

  test("a failed read of the sessions says so, with a retry", async () => {
    let fail = true;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/agent-sessions": () =>
        fail
          ? reply(503, { error: "down" })
          : {
              data: [session({})],
              total: 1,
              limit: 20,
              offset: 0,
              anyRecorded: true,
            },
      "GET /api/v1/me/resume-command-templates": () => ({ templates: {} }),
    });
    restore = api.restore;
    mount();
    expect(await screen.findByText("Agent sessions")).toBeInTheDocument();
    fail = false;
    fireEvent.click(await screen.findByRole("button", { name: /Retry/ }));
    expect(await screen.findByText("Claude Code")).toBeInTheDocument();
  });

  test("older sessions come a page at a time", async () => {
    serve(
      Array.from({ length: 25 }, (_, i) =>
        session({ id: String(100 + i), sessionId: `s${i}` }),
      ),
    );
    mount();
    const more = await screen.findByRole("button", {
      name: "Show 5 older sessions",
    });
    expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(20);
    fireEvent.click(more);
    await waitFor(() =>
      expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(
        25,
      ),
    );
    expect(screen.queryByRole("button", { name: /older session/ })).toBeNull();
  });

  test("a reread that finds the same list keeps the older pages on screen", async () => {
    // NOTE: Codex r4 on #1037: every unrelated task change rereads the views.
    const sockets = fakeSockets();
    const rows = Array.from({ length: 25 }, (_, i) =>
      session({ id: String(100 + i), sessionId: `s${i}` }),
    );
    const api = serve(rows);
    mount(sockets);
    act(() => sockets.opened[0]?.open());
    fireEvent.click(
      await screen.findByRole("button", { name: "Show 5 older sessions" }),
    );
    await waitFor(() =>
      expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(
        25,
      ),
    );
    const reads = () =>
      api.calls.filter((c) => c.path.endsWith("/agent-sessions")).length;
    const before = reads();
    // NOTE: Codex r5 on #1037: a touch moved the newest row's lastSeenAt, nothing else.
    api.set([
      session({
        ...rows[0],
        lastSeenAt: "2026-12-01T23:59:00.000Z" as never,
      }),
      ...rows.slice(1),
    ]);
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "77",
        projectId: "1",
        action: "updated",
      }),
    );
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(25);
  });

  test("a later page that only repeats rows reads the list again", async () => {
    // NOTE: Codex r7 on #1037: a touch moved an older row to the top, which sends no event.
    const rows = Array.from({ length: 21 }, (_, i) =>
      session({ id: String(100 + i), sessionId: `s${i}` }),
    );
    const api = serve(rows);
    mount();
    const more = await screen.findByRole("button", {
      name: "Show 1 older session",
    });
    const last = rows[20] as AgentSession;
    api.set([last, ...rows.slice(0, 20)]);
    fireEvent.click(more);
    await waitFor(() =>
      expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(
        20,
      ),
    );
    expect(
      screen.getByRole("button", { name: /claude --resume s20$/ }),
    ).toBeTruthy();
  });

  test("the person's commands are not read while no row needs one", async () => {
    // NOTE: Codex r7 on #1037.
    const api = serve([session({ url: "https://example.com/s/1" })]);
    mount();
    await screen.findByRole("link", { name: /Open/ });
    expect(
      api.calls.some((c) => c.path.endsWith("/resume-command-templates")),
    ).toBe(false);
  });

  test("a change to the list drops the older pages, which belong to the list before it", async () => {
    // NOTE: Codex r3 on #1037: a row added shifts every offset after it.
    const sockets = fakeSockets();
    const rows = Array.from({ length: 25 }, (_, i) =>
      session({ id: String(100 + i), sessionId: `s${i}` }),
    );
    const api = serve(rows);
    mount(sockets);
    act(() => sockets.opened[0]?.open());
    fireEvent.click(
      await screen.findByRole("button", { name: "Show 5 older sessions" }),
    );
    await waitFor(() =>
      expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(
        25,
      ),
    );
    api.set([session({ id: "99", sessionId: "new" }), ...rows]);
    act(() =>
      sockets.opened[0]?.message({
        type: "agent-sessions.changed",
        taskId: "12",
      }),
    );
    expect(
      await screen.findByRole("button", { name: "Show 6 older sessions" }),
    ).toBeInTheDocument();
    expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(20);
  });

  test("a session linked by an agent shows up on the open panel at once", async () => {
    // NOTE: Codex r1 on #1037: a touch writes no task, so only this event tells the panel.
    const sockets = fakeSockets();
    const api = serve([]);
    mount(sockets);
    act(() => sockets.opened[0]?.open());
    await waitFor(() =>
      expect(api.calls.some((c) => c.path.endsWith("/agent-sessions"))).toBe(
        true,
      ),
    );
    api.set([session({})]);
    act(() =>
      sockets.opened[0]?.message({
        type: "agent-sessions.changed",
        taskId: "12",
      }),
    );
    expect(await screen.findByText("Agent sessions")).toBeInTheDocument();
  });

  test("each row carries its client's mark, the same the settings show", async () => {
    serve([
      session({}),
      session({ id: "8", client: "codex", sessionId: "c1" }),
      session({ id: "9", client: "cursor", sessionId: "rm" }),
    ]);
    mount();
    await screen.findByText("Agent sessions");
    await waitFor(() =>
      expect(document.querySelectorAll("[data-client-mark]")).toHaveLength(3),
    );
    const marks = [...document.querySelectorAll("[data-client-mark]")].map(
      (el) =>
        `${el.getAttribute("data-client-icon")}:${el.getAttribute("data-client-mark")}`,
    );
    expect(marks.sort()).toEqual([
      "claude-code:claude",
      "codex:codex",
      "cursor:generic",
    ]);
  });

  test("the person's own template replaces the default", async () => {
    serve([session({})], { "claude-code": "cr {id}" });
    mount();
    expect(await copyCommand("cr 5d2dafb1")).toBeInTheDocument();
  });

  test("a session that only read the task waits behind a toggle", async () => {
    serve([session({}), session({ id: "8", client: "codex", wrote: false })]);
    mount();
    const toggle = await screen.findByRole("button", {
      name: "Also read by 1 session",
    });
    expect(screen.queryByText("Codex")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText("Codex")).toBeInTheDocument();
  });

  test("a session with an address opens it instead of copying a command", async () => {
    serve([session({ url: "https://example.com/s/1" })]);
    mount();
    const open = await screen.findByRole("link", { name: /Open/ });
    expect(open.getAttribute("href")).toBe("https://example.com/s/1");
    expect(screen.queryByRole("button", { name: /Copy/ })).toBeNull();
  });

  test("removing asks first, then the row leaves", async () => {
    const api = serve([session({})]);
    mount();
    const menu = await openMenu();
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Remove from this task" }),
      );
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.path).toBe("/api/v1/agent-sessions/7");
    await waitFor(() =>
      expect(screen.queryByText("Agent sessions")).toBeNull(),
    );
  });

  test("a person with no session anywhere sees how to set up the recording", async () => {
    // NOTE: fazer-ai/projects#1039 (the empty state #1033 asked for).
    serve([], {}, false);
    mount();
    expect(await screen.findByText("Agent sessions")).toBeInTheDocument();
    // NOTE: fazer-ai/projects#1343. An empty state whose action is the guide.
    const state = expectEmptyState(screen.getByText("No agent sessions yet"));
    const guide = within(state).getByRole("link", {
      name: "How to set up session recording",
    });
    // NOTE: fazer-ai/projects#1034. The plugin records sessions; Settings → Agents installs it.
    expect(guide.getAttribute("href")).toBe("/settings/agents");
    expect(guide.getAttribute("target")).toBeNull();
  });

  test("the setup hint leaves once a session lands on another task", async () => {
    // NOTE: Codex r1 on #1040: the empty state hangs on every task's sessions.
    const sockets = fakeSockets();
    const api = serve([], {}, false);
    mount(sockets);
    await screen.findByRole("link", {
      name: "How to set up session recording",
    });
    api.recordElsewhere();
    act(() =>
      sockets.opened[0]?.message({
        type: "agent-sessions.changed",
        taskId: "99",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "How to set up session recording" }),
      ).toBeNull(),
    );
  });

  test("a burst of changes is one read in flight and one after it", async () => {
    // NOTE: Codex r3 on #1040: a bulk link announces up to 200 tasks.
    const sockets = fakeSockets();
    const api = serve([], {}, false);
    mount(sockets);
    await screen.findByRole("link", {
      name: "How to set up session recording",
    });
    const reads = () =>
      api.calls.filter((c) => c.path.endsWith("/agent-sessions")).length;
    const before = reads();
    act(() => {
      for (let i = 0; i < 50; i++) {
        sockets.opened[0]?.message({
          type: "agent-sessions.changed",
          taskId: String(100 + i),
        });
      }
    });
    await waitFor(() => expect(reads()).toBe(before + 2));
    expect(reads()).toBe(before + 2);
  });

  test("each row carries its client's mark, and its menu names its agent", async () => {
    // NOTE: fazer-ai/projects#1039, the agent moved into the menu by #1042.
    serve([
      session({}),
      session({ id: "8", client: "codex", sessionId: "c1" }),
      session({ id: "9", client: "cursor", sessionId: "k1" }),
    ]);
    mount();
    await screen.findByText("Codex");
    const marks = [...document.querySelectorAll("[data-client-icon]")].map(
      (icon) => icon.getAttribute("data-client-icon"),
    );
    expect(marks).toEqual(["claude-code", "codex", "cursor"]);
    // NOTE: one agent on every row: its name is not repeated on each.
    expect(screen.queryByText("Agente de Lucas")).toBeNull();
    const menu = await openMenu("Codex");
    expect(
      within(menu).getByText(/^Agente de Lucas · Codex · /),
    ).toBeInTheDocument();
    // NOTE: as text, no link to the agent's page (Gabriel, 03/12/2026).
    expect(
      within(menu).queryByRole("menuitem", { name: "Agente de Lucas" }),
    ).toBeNull();
  });

  test("a row shows the title the person gave the session, or the client", async () => {
    // NOTE: fazer-ai/projects#1042.
    serve([
      session({ title: "Fix the login" } as Partial<AgentSession>),
      session({ id: "8", client: "codex", sessionId: "c1" }),
    ]);
    mount();
    expect(await screen.findByText("Fix the login")).toBeInTheDocument();
    expect(screen.queryByText("Claude Code")).toBeNull();
    expect(screen.getByText("Codex")).toBeInTheDocument();
  });

  test("with sessions of two agents, each row names its agent", async () => {
    serve([
      session({}),
      session({
        id: "8",
        sessionId: "c1",
        agent: { id: "4", handle: "ci-bot", name: "CI" },
      }),
    ]);
    mount();
    expect(await screen.findByText("Agente de Lucas")).toBeInTheDocument();
    expect(screen.getByText("CI")).toBeInTheDocument();
  });

  test("each copy of the menu puts exactly its value on the clipboard", async () => {
    const written: string[] = [];
    const real = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    });
    try {
      serve([session({})]);
      mount();
      for (const item of ["Copy command", "Copy folder", "Copy session ID"]) {
        const menu = await openMenu();
        act(() => {
          fireEvent.click(within(menu).getByRole("menuitem", { name: item }));
        });
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      }
      await waitFor(() => expect(written).toHaveLength(3));
      expect(written).toEqual([
        "cd /home/lucas/work/site && claude --resume 5d2dafb1",
        "/home/lucas/work/site",
        "5d2dafb1",
      ]);
      const menu = await openMenu();
      expect(
        within(menu)
          .getByRole("menuitem", { name: "Edit my command" })
          .getAttribute("href"),
      ).toBe("/settings/agents");
    } finally {
      // NOTE: happy-dom's clipboard is a getter on the prototype, so there may be no own property
      // to put back: the mock is deleted, or later tests would write into this one's array.
      if (real) Object.defineProperty(navigator, "clipboard", real);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test("a link of the menu leaves only through the panel's discard question", async () => {
    // NOTE: Codex r1 on #1043: a plain link unmounted the panel's unsent comment.
    function DirtyPanel() {
      const panel = useModalController();
      const opened = useRef(false);
      useEffect(() => {
        if (opened.current) return;
        opened.current = true;
        panel.open();
      }, [panel]);
      return (
        <Modal modal={panel} title="Task" unsavedChanges>
          <Harness />
        </Modal>
      );
    }
    function Where() {
      return <span data-testid="where">{useLocation().pathname}</span>;
    }
    serve([session({})]);
    render(
      <MemoryRouter initialEntries={["/t/12"]}>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME, timezone: "UTC", refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={fakeSockets().factory}>
                <Where />
                <DirtyPanel />
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    const menu = await openMenu();
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Edit my command" }),
      );
    });
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(screen.getByTestId("where").textContent).toBe("/t/12");
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    });
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/settings/agents"),
    );
  });

  test("the setup link leaves only through the panel's discard question", async () => {
    // NOTE: Codex r1 on #1058: the empty state's link to Settings → Agents dropped a draft.
    function DirtyPanel() {
      const panel = useModalController();
      const opened = useRef(false);
      useEffect(() => {
        if (opened.current) return;
        opened.current = true;
        panel.open();
      }, [panel]);
      return (
        <Modal modal={panel} title="Task" unsavedChanges>
          <Harness />
        </Modal>
      );
    }
    function Where() {
      return <span data-testid="where">{useLocation().pathname}</span>;
    }
    serve([], {}, false);
    render(
      <MemoryRouter initialEntries={["/t/12"]}>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME, timezone: "UTC", refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={fakeSockets().factory}>
                <Where />
                <DirtyPanel />
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    const link = await screen.findByRole("link", {
      name: "How to set up session recording",
    });
    act(() => {
      fireEvent.click(link);
    });
    expect(await screen.findByText("Discard changes?")).toBeInTheDocument();
    expect(screen.getByTestId("where").textContent).toBe("/t/12");
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    });
    await waitFor(() =>
      expect(screen.getByTestId("where").textContent).toBe("/settings/agents"),
    );
  });

  test("a session with an address offers no command, whatever the other rows are", async () => {
    // NOTE: Codex r1 on #1043: the command showed on it only when a row without an address was
    // loaded next to it.
    serve([
      session({ url: "https://claude.ai/code/session_1" }),
      session({ id: "8", sessionId: "second", client: "codex" }),
    ]);
    mount();
    const rows = await screen.findAllByRole("button", {
      name: /More ways to copy/,
    });
    expect(rows).toHaveLength(2);
    const menu = await openMenu();
    expect(
      within(menu).queryByRole("menuitem", { name: "Copy command" }),
    ).toBeNull();
    expect(
      within(menu).getByRole("menuitem", { name: "Copy session ID" }),
    ).toBeInTheDocument();
  });

  test("the menu shows the folder and the id unless its first line already carries them", () => {
    // NOTE: Codex r3 on #1043.
    const base = { url: null, cwd: "/home/lucas/site", sessionId: "5d2d" };
    expect(
      previewsOf(base, "cd /home/lucas/site && claude --resume 5d2d"),
    ).toEqual(["cd /home/lucas/site && claude --resume 5d2d"]);
    expect(previewsOf(base, "cr 5d2d")).toEqual([
      "cr 5d2d",
      "/home/lucas/site",
    ]);
    expect(previewsOf(base, null)).toEqual(["/home/lucas/site", "5d2d"]);
    expect(
      previewsOf({ ...base, url: "https://claude.ai/code/x" }, null),
    ).toEqual(["https://claude.ai/code/x", "/home/lucas/site", "5d2d"]);
    expect(previewsOf({ ...base, cwd: null }, null)).toEqual(["5d2d"]);
  });

  test("the menu ends with the agent and when the session was last seen", async () => {
    // NOTE: fazer-ai/projects#1042, the verifier's s1.
    serve([session({})]);
    mount();
    const menu = await openMenu();
    expect(menu.lastElementChild?.textContent).toMatch(
      /^Agente de Lucas · Claude Code · last seen /,
    );
  });

  test("a session seen after the clock's last tick reads as now, never in the future", () => {
    // NOTE: Codex r2 on #1043.
    const tick = Date.parse("2026-12-02T12:00:00Z");
    expect(relativeTime("2026-12-02T12:00:20Z", "en", tick)).toBe("now");
    expect(relativeTime("2026-12-02T11:59:00Z", "en", tick)).toBe(
      "1 minute ago",
    );
  });

  test("how long ago follows the page's clock while the panel stays open", async () => {
    // NOTE: Codex r1 on #1043.
    serve([
      session({
        lastSeenAt: new Date(Date.now() - 10 * 60_000).toISOString() as never,
      }),
    ]);
    mount();
    expect(await screen.findByText("10 minutes ago")).toBeInTheDocument();
    act(() => advanceNowForTests(2 * 3_600_000));
    expect(await screen.findByText("2 hours ago")).toBeInTheDocument();
  });

  test("two changes in a row both reach the open panel", async () => {
    // NOTE: Codex r8 on #1037: a reread that started at once left its marker behind, and every
    // later change was ignored until the panel remounted.
    const sockets = fakeSockets();
    const api = serve([session({})]);
    mount(sockets);
    // NOTE: the socket is never opened, so no reread of its open can stand in for the signal's.
    await screen.findByText("Claude Code");
    const signal = () =>
      act(() =>
        sockets.opened[0]?.message({
          type: "agent-sessions.changed",
          taskId: "12",
        }),
      );
    api.set([session({}), session({ id: "8", sessionId: "second" })]);
    signal();
    await waitFor(() =>
      expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(2),
    );
    api.set([
      session({}),
      session({ id: "8", sessionId: "second" }),
      session({ id: "9", sessionId: "third" }),
    ]);
    signal();
    await waitFor(() =>
      expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(3),
    );
  });

  test("an empty older page that contradicts the total reads the list again", async () => {
    // NOTE: Codex r9 on #1037: the last row was removed and its event missed.
    const rows = Array.from({ length: 21 }, (_, i) =>
      session({ id: String(100 + i), sessionId: `s${i}` }),
    );
    const api = serve(rows);
    mount();
    const more = await screen.findByRole("button", {
      name: "Show 1 older session",
    });
    api.set(rows.slice(0, 20));
    fireEvent.click(more);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /older session/ }),
      ).toBeNull(),
    );
    expect(document.querySelectorAll("[data-agent-session]")).toHaveLength(20);
  });

  test("retrying a removal whose answer was lost sends the same key", async () => {
    // NOTE: Codex r9 on #1037: a new key turned the retry into a 404.
    const api = serve([session({})]);
    api.failDeletes(1);
    mount();
    const menu = await openMenu();
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Remove from this task" }),
      );
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "Remove" }),
      ).not.toBeDisabled(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const keys = api.writes().map((call) => call.headers["idempotency-key"]);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });

  test("the folder shows its last two parts", () => {
    expect(shortCwd("/home/lucas/work/site")).toBe("…/work/site");
    expect(shortCwd("C:\\Users\\lucas\\site")).toBe("…/lucas/site");
    expect(shortCwd("/srv")).toBe("/srv");
  });
});
