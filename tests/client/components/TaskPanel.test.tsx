/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { TooltipProvider } from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useState } from "react";
import {
  BrowserRouter,
  type Location,
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { MarkdownView } from "@/client/components/MarkdownView";
import { useRequestClose, useUnsavedChanges } from "@/client/components/Modal";
import { TaskPanelHost } from "@/client/components/TaskPanel";
import { ToastProvider } from "@/client/components/Toast";
import {
  setAnswerStoreForTests,
  setOfflineUser,
} from "@/client/lib/offlineCache";
import {
  replayQueue,
  resetOfflineQueueForTests,
  resolveTemporaryIdForTests,
} from "@/client/lib/offlineQueue";
import { backgroundLocationOf, openTaskAt } from "@/client/lib/taskLinks";

// NOTE: names are matched loosely where the copy interpolates: some files in this process replace
// react-i18next with a stub that returns the default untouched ("Task #{{id}}"), and which one
// ran last depends on discovery order.
const PANEL = { name: /^Task #/ };

let currentLocation: Location | null = null;

function LocationProbe() {
  currentLocation = useLocation();
  return null;
}

// The same two lines as ViewRoutes, without the session lookup it adds on top.
function Views() {
  const location = useLocation();
  return (
    <Routes location={backgroundLocationOf(location) ?? location}>
      <Route path="/" element={<p>today view</p>} />
      <Route path="/proximas" element={<p>upcoming view</p>} />
      <Route path="/t/:id" element={<p>today view</p>} />
    </Routes>
  );
}

function DraftBody() {
  const [draft, setDraft] = useState("");
  useUnsavedChanges(draft !== "");
  return (
    <textarea
      aria-label="Draft"
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
    />
  );
}

// A stand-in for TaskLinks's own linked-task click: a dirty draft plus a link that funnels its
// navigation through `requestClose`, exactly the way `TaskLinks.tsx` does (round 3 review target).
function LinkBody({ taskId }: { taskId: string }) {
  const [draft, setDraft] = useState("");
  useUnsavedChanges(draft !== "");
  const requestClose = useRequestClose();
  const navigate = useNavigate();
  const location = useLocation();
  return (
    <>
      <textarea
        aria-label="Draft"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      {taskId === "42" && (
        <button
          type="button"
          onClick={() =>
            requestClose(() =>
              openTaskAt(location, navigate, "99", undefined, { stack: true }),
            )
          }
        >
          Go to linked task
        </button>
      )}
    </>
  );
}

type Entry = string | { pathname: string; state?: unknown };

function renderAt(
  entries: Entry[],
  options: { enabled?: boolean; withDraft?: boolean; realBody?: boolean } = {},
) {
  const { enabled = true, withDraft = false, realBody = false } = options;
  // NOTE: the real body fetches the task; only the test of an id that cannot name one (which never
  // reaches the network) uses it.
  const body = withDraft ? () => <DraftBody /> : () => <p>task body</p>;
  // NOTE: the toast of the header's Copy link (fazer-ai/projects#463), as the app's shell provides.
  return render(
    <TooltipProvider>
      <ToastProvider>
        <MemoryRouter
          initialEntries={entries}
          initialIndex={entries.length - 1}
        >
          <Views />
          <TaskPanelHost
            enabled={enabled}
            {...(!realBody && { renderBody: body })}
          />
          <LocationProbe />
        </MemoryRouter>
      </ToastProvider>
    </TooltipProvider>,
  );
}

// What useOpenTask pushes when a task is opened from the upcoming view.
const FROM_UPCOMING: Entry[] = [
  "/proximas",
  {
    pathname: "/t/42",
    state: {
      backgroundLocation: {
        pathname: "/proximas",
        search: "",
        hash: "",
        state: null,
        key: "upcoming",
      },
    },
  },
];

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("TaskPanelHost", () => {
  afterEach(() => {
    cleanup();
    currentLocation = null;
  });

  test("a deep link opens the panel over the default view", () => {
    renderAt(["/t/42"]);
    expect(screen.getByRole("dialog", PANEL)).toBeInTheDocument();
    expect(screen.getByText("today view")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1410.
  describe("expanded", () => {
    const OPEN = { name: "Expand task" };
    const BACK = { name: "Collapse task" };
    const isSheet = () =>
      !screen.getByRole("dialog", PANEL).className.includes("lg:w-full");

    test("the button covers the window and goes back, on the same address, keeping the draft and the focus", () => {
      renderAt(FROM_UPCOMING, { withDraft: true });
      const draft = screen.getByLabelText("Draft");
      fireEvent.change(draft, { target: { value: "half a comment" } });
      expect(isSheet()).toBe(true);
      const button = screen.getByRole("button", OPEN);
      button.focus();
      fireEvent.click(button);
      expect(isSheet()).toBe(false);
      expect(currentLocation?.pathname).toBe("/t/42");
      expect(screen.getByRole("button", BACK)).toHaveFocus();
      expect(screen.getByLabelText("Draft")).toBe(draft);
      fireEvent.click(screen.getByRole("button", BACK));
      expect(isSheet()).toBe(true);
      expect(screen.getByLabelText("Draft")).toBe(draft);
      expect(draft).toHaveValue("half a comment");
    });

    test("a link to another task stays expanded, and the next task opened from a view starts on the side", async () => {
      let go: ReturnType<typeof useNavigate> = () => {};
      let at: Location | null = null;
      function Opener() {
        go = useNavigate();
        at = useLocation();
        return null;
      }
      render(
        <TooltipProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={["/proximas"]}>
              <Views />
              <TaskPanelHost
                enabled
                renderBody={(id) => <LinkBody taskId={id} />}
              />
              <Opener />
              <LocationProbe />
            </MemoryRouter>
          </ToastProvider>
        </TooltipProvider>,
      );
      const open = (id: string) =>
        act(async () => openTaskAt(at as Location, go, id));
      await open("42");
      fireEvent.click(screen.getByRole("button", OPEN));
      fireEvent.click(screen.getByText("Go to linked task"));
      await flush();
      expect(currentLocation?.pathname).toBe("/t/99");
      expect(isSheet()).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await flush();
      expect(currentLocation?.pathname).toBe("/proximas");
      await open("42");
      expect(isSheet()).toBe(true);
    });
  });

  // NOTE: fazer-ai/projects#1361.
  test("a task still waiting to reach the server is titled without its temporary id, and by its number once it has one", () => {
    renderAt(["/t/offline-k1"]);
    expect(
      screen.getByRole("dialog", { name: "Task not synced yet" }),
    ).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("offline-k1");
    act(() => resolveTemporaryIdForTests("offline-k1", "99"));
    expect(screen.getByRole("dialog", PANEL)).toBeInTheDocument();
    expect(screen.queryByText("Task not synced yet")).toBeNull();
    resetOfflineQueueForTests();
  });

  // NOTE: fazer-ai/projects#1488.
  describe("the address of a task created offline, once it has a number", () => {
    const WAITING: Entry[] = [
      "/proximas",
      {
        pathname: "/t/offline-k1",
        state: { backgroundLocation: { pathname: "/proximas" } },
      },
    ];
    const number = async () => {
      act(() => resolveTemporaryIdForTests("offline-k1", "99"));
      await flush();
    };
    afterEach(() => resetOfflineQueueForTests());

    test("is the number's, on the same panel, and closing leads to the view", async () => {
      renderAt(WAITING, { withDraft: true });
      const body = screen.getByRole("textbox", { name: "Draft" });
      await number();
      expect(currentLocation?.pathname).toBe("/t/99");
      expect(screen.getByRole("textbox", { name: "Draft" })).toBe(body);
      fireEvent.keyDown(screen.getByRole("dialog", PANEL), { key: "Escape" });
      await flush();
      expect(currentLocation?.pathname).toBe("/proximas");
    });

    // NOTE: a body given another id reads the task from nothing: its skeleton, and what it held is gone.
    test("the open panel's body keeps the id it has, and one opened again gets the number", async () => {
      const ids: string[] = [];
      let go: ReturnType<typeof useNavigate> = () => {};
      function Opener() {
        go = useNavigate();
        return null;
      }
      render(
        <TooltipProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={WAITING} initialIndex={1}>
              <TaskPanelHost
                enabled
                renderBody={(id) => {
                  ids.push(id);
                  return <p>task body</p>;
                }}
              />
              <Opener />
              <LocationProbe />
            </MemoryRouter>
          </ToastProvider>
        </TooltipProvider>,
      );
      await number();
      expect(currentLocation?.pathname).toBe("/t/99");
      expect(new Set(ids)).toEqual(new Set(["offline-k1"]));
      fireEvent.keyDown(screen.getByRole("dialog", PANEL), { key: "Escape" });
      await flush();
      await act(async () => go("/t/99"));
      expect(ids.at(-1)).toBe("99");
    });

    test("on a deep link, keeps what follows it, and closing leads to the default view", async () => {
      renderAt(["/t/offline-k1#descricao"]);
      await number();
      expect(currentLocation?.pathname).toBe("/t/99");
      expect(currentLocation?.hash).toBe("#descricao");
      fireEvent.keyDown(screen.getByRole("dialog", PANEL), { key: "Escape" });
      await flush();
      expect(currentLocation?.pathname).toBe("/");
    });

    test("a temporary id not sent yet keeps its address", async () => {
      renderAt(WAITING);
      await flush();
      expect(currentLocation?.pathname).toBe("/t/offline-k1");
    });
  });

  // NOTE: fazer-ai/projects#1488. On the browser's own history, which the discard guard writes to.
  // layout-tests/layout.test.ts goes on with Back, which happy-dom does not walk as a browser does.
  test("with a draft in the panel, the address changes under the guard, and the draft stays", async () => {
    const { happyDOM } = window as unknown as {
      happyDOM: { setURL(url: string): void };
    };
    const before = window.location.href;
    happyDOM.setURL("http://localhost:3000/t/offline-k1");
    render(
      <TooltipProvider>
        <ToastProvider>
          <BrowserRouter>
            <TaskPanelHost enabled renderBody={() => <DraftBody />} />
            <LocationProbe />
          </BrowserRouter>
        </ToastProvider>
      </TooltipProvider>,
    );
    const draft = () => screen.getByRole("textbox", { name: "Draft" });
    fireEvent.change(draft(), { target: { value: "half a thought" } });
    await flush();
    const entries = window.history.length;
    act(() => resolveTemporaryIdForTests("offline-k1", "99"));
    await flush();
    expect(window.location.pathname).toBe("/t/99");
    expect(window.history.length).toBe(entries);
    expect(draft()).toHaveValue("half a thought");
    fireEvent.keyDown(screen.getByRole("dialog", PANEL), { key: "Escape" });
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await flush();
    cleanup();
    resetOfflineQueueForTests();
    happyDOM.setURL(before);
  });

  // NOTE: fazer-ai/projects#1366. Its create was discarded, or was made on another device.
  test("a temporary id nothing stands behind is titled as not found, as the panel says, once the queue is read", async () => {
    setAnswerStoreForTests({
      get: async () => undefined,
      put: async () => {},
      drop: async () => {},
      list: async () => [],
      remove: async () => {},
    } as never);
    try {
      await setOfflineUser("7");
      renderAt(["/t/offline-gone"]);
      expect(
        screen.getByRole("dialog", { name: "Task not synced yet" }),
      ).toBeInTheDocument();
      await act(async () => void (await replayQueue()));
      expect(
        screen.getByRole("dialog", { name: "Task not found" }),
      ).toBeInTheDocument();
    } finally {
      cleanup();
      setAnswerStoreForTests(null);
      await setOfflineUser(null);
      resetOfflineQueueForTests();
    }
  });

  test("opened from a view, that view stays behind the panel", () => {
    renderAt(FROM_UPCOMING);
    expect(screen.getByRole("dialog", PANEL)).toBeInTheDocument();
    expect(screen.getByText("upcoming view")).toBeInTheDocument();
    expect(screen.queryByText("today view")).toBeNull();
  });

  test("Escape on a deep link replaces the task with the default view", async () => {
    renderAt(["/t/42"]);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(currentLocation?.pathname).toBe("/");
  });

  test("Escape returns to the view the task was opened from", async () => {
    renderAt(FROM_UPCOMING);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(currentLocation?.pathname).toBe("/proximas");
    expect(screen.getByText("upcoming view")).toBeInTheDocument();
  });

  test("the close button does the same", async () => {
    renderAt(FROM_UPCOMING);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await flush();
    expect(currentLocation?.pathname).toBe("/proximas");
  });

  test("an id that cannot name a task says so without a request", () => {
    renderAt(["/t/abc"], { realBody: true });
    expect(screen.getByText("Task not found")).toBeInTheDocument();
  });

  test("nothing opens while nobody is signed in", () => {
    renderAt(["/t/42"], { enabled: false });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a draft is not lost: closing asks first, and keeping it stays on the task", async () => {
    renderAt(FROM_UPCOMING, { withDraft: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Draft" }), {
      target: { value: "half a thought" },
    });

    fireEvent.keyDown(screen.getByRole("dialog", PANEL), {
      key: "Escape",
    });
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await flush();
    expect(currentLocation?.pathname).toBe("/t/42");
    expect(screen.getByRole("textbox", { name: "Draft" })).toHaveValue(
      "half a thought",
    );

    fireEvent.keyDown(screen.getByRole("dialog", PANEL), {
      key: "Escape",
    });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await flush();
    expect(currentLocation?.pathname).toBe("/proximas");
  });

  test("closing a linked task reached from a dirty panel returns to the ORIGINAL view, not the task left behind", async () => {
    // NOTE: task 42 (opened from /proximas) is dirty; confirming the discard used to REPLACE its
    // history entry with task 99's before the Back-guard's own cleanup (queued by releasing the
    // guard) had run, burying the guard's own sentinel under 99 instead of A's now-gone entry.
    // Closing 99 then walked back into that leftover sentinel, which read as task 42, and reopened
    // it instead of returning to /proximas (round 3 review, TaskLinks.tsx via Modal's suppressGuard).
    render(
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter
            initialEntries={FROM_UPCOMING}
            initialIndex={FROM_UPCOMING.length - 1}
          >
            <Views />
            <TaskPanelHost
              renderBody={(id) => <LinkBody key={id} taskId={id} />}
              enabled
            />
            <LocationProbe />
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Draft" }), {
      target: { value: "half a thought" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Go to linked task" }));
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await flush();
    expect(currentLocation?.pathname).toBe("/t/99");

    fireEvent.keyDown(screen.getByRole("dialog", PANEL), { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(currentLocation?.pathname).toBe("/proximas");
  });

  test("closing a task reached through a markdown link returns to the ORIGINAL view, not the default", async () => {
    // NOTE: `GuardedMarkdownLink` used a plain `navigate(href)`, with no `backgroundLocation` state,
    // so `ViewRoutes` fell back to the default (Today) view underneath the destination panel, and
    // closing it landed there instead of the view the user actually came from (round 4 review).
    // `safeMarkdownUrl` resolves the href against `window.location.href`, which happy-dom preloads
    // as `about:blank` (no base to resolve a relative path against, so it would drop the href and
    // render plain text): give it a real origin, as `MarkdownView.test.tsx` does.
    type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
    const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
    happyDom().setURL("http://localhost:3000/");
    try {
      function MarkdownBody({ taskId }: { taskId: string }) {
        return taskId === "42" ? (
          <MarkdownView markdown="veja a [tarefa relacionada](/t/99)" />
        ) : (
          <p>task body</p>
        );
      }
      render(
        <TooltipProvider>
          <ToastProvider>
            <MemoryRouter
              initialEntries={FROM_UPCOMING}
              initialIndex={FROM_UPCOMING.length - 1}
            >
              <Views />
              <TaskPanelHost
                renderBody={(id) => <MarkdownBody key={id} taskId={id} />}
                enabled
              />
              <LocationProbe />
            </MemoryRouter>
          </ToastProvider>
        </TooltipProvider>,
      );

      fireEvent.click(screen.getByRole("link", { name: "tarefa relacionada" }));
      await flush();
      expect(currentLocation?.pathname).toBe("/t/99");

      fireEvent.keyDown(screen.getByRole("dialog", PANEL), { key: "Escape" });
      await flush();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(currentLocation?.pathname).toBe("/proximas");
    } finally {
      happyDom().setURL("about:blank");
    }
  });
});

// Round 32 review, findings 2 and 3: `onGuardChange` is how this panel hands its OWN guarded close
// to every caller of `useOpenTask()` outside it (a capture toast, a keyboard shortcut, the search
// box), through `ViewRoutes`'s `guardRef`. `taskLinks.test.tsx` proves `TaskNavigationProvider`
// itself routes through whatever guard it is handed; this proves `TaskPanelHost` hands it the RIGHT
// one -- the live panel's own `useRequestClose()` while dirty, and a plain "run it" once there is no
// panel left to guard.
describe("TaskPanelHost: onGuardChange publishes this panel's own guarded close", () => {
  afterEach(() => {
    cleanup();
    currentLocation = null;
  });

  test("the published guard defers an action while the panel is dirty, and runs it once discarded", async () => {
    let guard: ((action: () => void) => void) | null = null;
    render(
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter
            initialEntries={FROM_UPCOMING}
            initialIndex={FROM_UPCOMING.length - 1}
          >
            <Views />
            <TaskPanelHost
              renderBody={() => <DraftBody />}
              enabled
              onGuardChange={(g) => {
                guard = g;
              }}
            />
            <LocationProbe />
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Draft" }), {
      target: { value: "half a thought" },
    });

    let ran = false;
    // NOTE: a block, not an expression: the guard answers a promise (fazer-ai/projects#388), and an
    // `act` callback that returns one becomes an async act nobody awaits.
    act(() => {
      guard?.(() => {
        ran = true;
      });
    });
    expect(ran).toBe(false);
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await flush();
    expect(ran).toBe(true);
  });

  test("the published guard falls back to running immediately once no panel is open", async () => {
    let guard: ((action: () => void) => void) | null = null;
    render(
      <TooltipProvider>
        <ToastProvider>
          <MemoryRouter initialEntries={["/t/42"]}>
            <Views />
            <TaskPanelHost
              enabled
              onGuardChange={(g) => {
                guard = g ?? ((action) => action());
              }}
            />
            <LocationProbe />
          </MemoryRouter>
        </ToastProvider>
      </TooltipProvider>,
    );

    fireEvent.keyDown(screen.getByRole("dialog", PANEL), { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();

    let ran = false;
    // NOTE: a block, not an expression: the guard answers a promise (fazer-ai/projects#388), and an
    // `act` callback that returns one becomes an async act nobody awaits.
    act(() => {
      guard?.(() => {
        ran = true;
      });
    });
    expect(ran).toBe(true);
  });
});
