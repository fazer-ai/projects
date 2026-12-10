/// <reference lib="dom" />

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import {
  Link,
  type Location,
  MemoryRouter,
  NavLink,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import {
  Modal,
  useModalController,
  useUnsavedChanges,
} from "@/client/components/Modal";
import {
  NavGuardProvider,
  pageEntryKey,
  useConfirmLeave,
} from "@/client/components/NavGuard";

// NOTE: fazer-ai/projects#29. A page form (a `useUnsavedChanges` outside any modal) with unsaved
// edits asks before an in-app link, the browser's Back or a guarded programmatic navigation takes
// the reader off the page; a clean one never asks, a modified click is the browser's (another tab),
// and reload or tab close is the native prompt's.

// NOTE: the address the page is at, as a BrowserRouter keeps it: the guard reads the current path
// from `window.location` (happy-dom starts at about:blank, where no link resolves).
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;
beforeEach(() => happyDom().setURL("http://localhost:3000/settings/profile"));
afterAll(() => happyDom().setURL("about:blank"));

let modifiedClickPrevented = false;
afterEach(() => {
  cleanup();
  if (modifiedClickPrevented) {
    document.removeEventListener("click", swallowDefault);
    modifiedClickPrevented = false;
  }
});

// NOTE: stands in for the browser opening another tab on a modified click: the page itself does not
// navigate, which happy-dom would otherwise try to do for an anchor nobody prevented.
function swallowDefault(event: Event) {
  event.preventDefault();
}

function ProfileForm() {
  const [name, setName] = useState("");
  useUnsavedChanges(name !== "");
  return (
    <input
      aria-label="Name"
      value={name}
      onChange={(event) => setName(event.target.value)}
    />
  );
}

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

let apiDocsClicks = 0;
let leave: ((run: () => unknown) => void) | null = null;
let go: ((to: string) => void) | null = null;
function Controls() {
  leave = useConfirmLeave();
  const navigate = useNavigate();
  go = (to) => navigate(to);
  return null;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/settings/profile"]}>
      <NavGuardProvider>
        <nav>
          <Link to="/minhas">My tasks</Link>
          <NavLink to="/settings/preferences">Preferences</NavLink>
          <Link to="/t/5">Open a task</Link>
          <Link to="/settings/profile?tab=x">Same page</Link>
          <a href="https://example.com/docs">Elsewhere on the web</a>
          {/* NOTE: a link in a layer still out of sight (useLoadOnOpen), which does nothing on a click. */}
          <div data-floating-hidden="">
            <Link to="/minhas" onClick={(event) => event.preventDefault()}>
              Hidden panel link
            </Link>
          </div>
          <a href="/minhas" target="_blank" rel="noreferrer">
            My tasks in a new tab
          </a>
          {/* NOTE: a same-origin link the router does not own (a markdown link to the API docs). */}
          <a
            href="/api/docs"
            onClick={(event) => {
              apiDocsClicks += 1;
              event.preventDefault();
            }}
          >
            API docs
          </a>
        </nav>
        <Routes>
          <Route path="/settings/profile" element={<ProfileForm />} />
          <Route path="*" element={<p>Somewhere else</p>} />
        </Routes>
        <Where />
        <Controls />
      </NavGuardProvider>
    </MemoryRouter>,
  );
}

const where = () => screen.getByTestId("where").textContent;
const dialog = () => screen.queryByRole("dialog", { name: "Discard changes?" });
const edit = () =>
  fireEvent.change(screen.getByLabelText("Name"), {
    target: { value: "Gabriel J." },
  });

// NOTE: Discard releases the Back trap, whose cleanup traversal pops the guard's own sentinel, and
// the navigation waits for it to land (`afterHistorySettles`). happy-dom may never deliver that
// popstate once it is at a real URL, so the test delivers it, as a browser would.
async function discardAndLand() {
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  await act(async () => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
}

function beforeUnloadIsArmed(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("NavGuardProvider", () => {
  beforeEach(() => {
    apiDocsClicks = 0;
  });

  test("a dirty page asks before a settings tab or a sidebar link; Keep editing stays with the edits, Discard goes", async () => {
    renderPage();
    edit();
    for (const name of ["Preferences", "My tasks"]) {
      fireEvent.click(screen.getByRole("link", { name }));
      expect(dialog()).not.toBeNull();
      expect(where()).toBe("/settings/profile");
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(dialog()).toBeNull());
      expect(where()).toBe("/settings/profile");
      expect(screen.getByLabelText("Name")).toHaveValue("Gabriel J.");
    }
    fireEvent.click(screen.getByRole("link", { name: "My tasks" }));
    // NOTE: the cleanup traversal stays out until the test delivers it. Left to happy-dom it lands
    // or not depending on the entries earlier tests left in the shared window's history, which a
    // randomized order turns into a failure.
    const back = window.history.back.bind(window.history);
    window.history.back = () => undefined;
    try {
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      // NOTE: not before the Back trap's cleanup traversal has landed (`afterHistorySettles`).
      await act(async () => {});
      expect(where()).toBe("/settings/profile");
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
    } finally {
      window.history.back = back;
    }
    await waitFor(() => expect(where()).toBe("/minhas"));
    expect(dialog()).toBeNull();
    // NOTE: the form left with its page, so nothing holds the reader any more (at the address a
    // BrowserRouter would now be at).
    happyDom().setURL("http://localhost:3000/minhas");
    await act(async () => {});
    fireEvent.click(screen.getByRole("link", { name: "Preferences" }));
    expect(dialog()).toBeNull();
    expect(where()).toBe("/settings/preferences");
  });

  test("a dirty page asks before the browser's Back; Discard then goes back", async () => {
    renderPage();
    edit();
    await act(async () => {});
    const back = window.history.back.bind(window.history);
    let backs = 0;
    window.history.back = () => {
      backs += 1;
      back();
    };
    try {
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(dialog()).not.toBeNull();
      expect(screen.getByLabelText("Name")).toHaveValue("Gabriel J.");
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
      await waitFor(() => expect(dialog()).toBeNull());
      expect(backs).toBe(0);
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await discardAndLand();
      // NOTE: one traversal pops the guard's own sentinel, the next is the reader's Back.
      await waitFor(() => expect(backs).toBe(2));
    } finally {
      window.history.back = back;
    }
  });

  // NOTE: Codex r2 on #162. The page as the first entry of a new tab: Back after Discard has nowhere
  // to go, the location never moves, and the guard used to stay down for good.
  test("a dirty page on a tab's first entry: Back, Discard, nothing behind it, and the page is guarded again", async () => {
    renderPage();
    edit();
    await act(async () => {});
    const back = window.history.back.bind(window.history);
    let backs = 0;
    window.history.back = () => {
      backs += 1;
    };
    try {
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(dialog()).not.toBeNull();
      await discardAndLand();
      await waitFor(() => expect(backs).toBe(2));
      expect(where()).toBe("/settings/profile");
      await waitFor(
        async () => {
          await act(async () => {
            window.dispatchEvent(new PopStateEvent("popstate"));
          });
          expect(dialog()).not.toBeNull();
        },
        { timeout: 2000 },
      );
      expect(screen.getByLabelText("Name")).toHaveValue("Gabriel J.");
    } finally {
      window.history.back = back;
    }
  });

  test("a leave still waiting for the Back trap's cleanup is not stood up again before it runs", async () => {
    renderPage();
    edit();
    fireEvent.click(screen.getByRole("link", { name: "My tasks" }));
    // NOTE: the cleanup traversal stays out until the test delivers it.
    const back = window.history.back.bind(window.history);
    window.history.back = () => undefined;
    try {
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      await waitFor(() => expect(where()).toBe("/minhas"));
      expect(dialog()).toBeNull();
    } finally {
      window.history.back = back;
    }
  });

  test("stood up again after a leave that went nowhere, the page still answers Back after a dialog opened over it", async () => {
    function Over() {
      const modal = useModalController();
      const [text, setText] = useState("");
      const confirm = useConfirmLeave();
      return (
        <>
          <button type="button" onClick={() => confirm(() => modal.open())}>
            Rename
          </button>
          <Modal modal={modal} title="Rename" unsavedChanges={text !== ""}>
            <input
              aria-label="New name"
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
          </Modal>
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={["/settings/profile"]}>
        <NavGuardProvider>
          <ProfileForm />
          <Over />
        </NavGuardProvider>
      </MemoryRouter>,
    );
    edit();
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    await discardAndLand();
    fireEvent.change(await screen.findByLabelText("New name"), {
      target: { value: "Operação" },
    });
    // NOTE: the grace runs out with the dialog open, and the page's guard comes back under it.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    const back = window.history.back.bind(window.history);
    let backs = 0;
    window.history.back = () => {
      backs += 1;
    };
    try {
      await act(async () => {
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(dialog()).not.toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Rename" })).toBeNull(),
      );
      // NOTE: the dialog's Discard, not the page's: nobody went back.
      expect(backs).toBe(0);
      expect(screen.getByLabelText("Name")).toHaveValue("Gabriel J.");
    } finally {
      window.history.back = back;
    }
  });

  test("a confirmed leave drops the page's native unload prompt, and a leave that went nowhere brings it back", async () => {
    renderPage();
    edit();
    expect(beforeUnloadIsArmed()).toBe(true);
    act(() => leave?.(() => undefined));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await act(async () => {});
    // NOTE: a leave that unloads the document is not asked about a second time.
    expect(beforeUnloadIsArmed()).toBe(false);
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => expect(beforeUnloadIsArmed()).toBe(true), {
      timeout: 2000,
    });
  });

  test("the page's Back trap is keyed to the page's entry: under a task panel, the view behind it", () => {
    const page = { pathname: "/settings/profile", key: "page" } as Location;
    expect(
      pageEntryKey({
        pathname: "/t/5",
        key: "task",
        state: { backgroundLocation: page },
      } as Location),
    ).toBe("page");
    expect(pageEntryKey(page)).toBe("page");
  });

  test("a clean page is never asked about: links, Back and a guarded navigation all go at once", async () => {
    renderPage();
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(dialog()).toBeNull();
    let ran = false;
    act(() => leave?.(() => (ran = true)));
    expect(ran).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: "Preferences" }));
    expect(dialog()).toBeNull();
    expect(where()).toBe("/settings/preferences");
  });

  test("a Cmd, Ctrl or middle click on a link opens another tab: no dialog, and the page keeps its edits", () => {
    renderPage();
    edit();
    document.addEventListener("click", swallowDefault);
    modifiedClickPrevented = true;
    const link = screen.getByRole("link", { name: "My tasks" });
    fireEvent.click(link, { metaKey: true });
    fireEvent.click(link, { ctrlKey: true });
    fireEvent.click(link, { button: 1 });
    expect(dialog()).toBeNull();
    expect(where()).toBe("/settings/profile");
    expect(screen.getByLabelText("Name")).toHaveValue("Gabriel J.");
  });

  test("a link to another site or to another tab is the browser's: the native prompt covers it, no dialog", () => {
    renderPage();
    edit();
    document.addEventListener("click", swallowDefault);
    modifiedClickPrevented = true;
    fireEvent.click(screen.getByRole("link", { name: "Elsewhere on the web" }));
    fireEvent.click(
      screen.getByRole("link", { name: "My tasks in a new tab" }),
    );
    expect(dialog()).toBeNull();
    expect(where()).toBe("/settings/profile");
  });

  test("reload or tab close with a dirty page fires the native prompt, and a clean page does not", () => {
    renderPage();
    expect(beforeUnloadIsArmed()).toBe(false);
    edit();
    expect(beforeUnloadIsArmed()).toBe(true);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "" } });
    expect(beforeUnloadIsArmed()).toBe(false);
  });

  test("a link that keeps the page mounted is not asked about: the same path with another query, or a task's panel over it", () => {
    renderPage();
    edit();
    fireEvent.click(screen.getByRole("link", { name: "Same page" }));
    expect(dialog()).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Open a task" }));
    expect(dialog()).toBeNull();
    expect(where()).toBe("/t/5");
  });

  // NOTE: fazer-ai/projects#1130, Codex r3 on #1131. A Tab and Enter right after the bell opens reach
  // a link of its panel before the panel shows, and that link does nothing: no dialog for it either.
  test("a link in a layer still out of sight is not asked about", () => {
    renderPage();
    edit();
    fireEvent.click(screen.getByRole("link", { name: "Hidden panel link" }));
    expect(dialog()).toBeNull();
    expect(where()).toBe("/settings/profile");
  });

  test("a guarded programmatic navigation asks first while dirty, and runs on Discard", async () => {
    renderPage();
    edit();
    let ran = false;
    act(() => leave?.(() => (ran = true)));
    expect(ran).toBe(false);
    expect(dialog()).not.toBeNull();
    await discardAndLand();
    await waitFor(() => expect(ran).toBe(true));
  });

  test("a guarded leave that returns a promise keeps the page stood down until it settles, however long past the grace it takes (Codex r5 on #162)", async () => {
    renderPage();
    edit();
    let finish: (() => void) | null = null;
    act(() =>
      leave?.(() =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }).then(() => go?.("/minhas")),
      ),
    );
    await discardAndLand();
    await waitFor(() => expect(finish).not.toBeNull());
    // NOTE: a slow logout: the request is still out well past the 300 ms grace.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(beforeUnloadIsArmed()).toBe(false);
    expect(where()).toBe("/settings/profile");
    await act(async () => {
      finish?.();
    });
    await waitFor(() => expect(where()).toBe("/minhas"));
    expect(dialog()).toBeNull();
  });

  test("a guarded leave whose promise settles without moving stands the page up again after the grace", async () => {
    renderPage();
    edit();
    let finish: (() => void) | null = null;
    act(() =>
      leave?.(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      ),
    );
    await discardAndLand();
    await waitFor(() => expect(finish).not.toBeNull());
    await act(async () => {
      finish?.();
    });
    await waitFor(() => expect(beforeUnloadIsArmed()).toBe(true), {
      timeout: 2000,
    });
    expect(where()).toBe("/settings/profile");
  });

  test("a link the router does not own is asked about, and Discard replays its own click instead of routing it", async () => {
    renderPage();
    edit();
    fireEvent.click(screen.getByRole("link", { name: "API docs" }));
    expect(dialog()).not.toBeNull();
    expect(apiDocsClicks).toBe(0);
    await discardAndLand();
    await waitFor(() => expect(apiDocsClicks).toBe(1));
    expect(where()).toBe("/settings/profile");
  });

  test("a form still mounted after a confirmed leave is guarded again once the location moved", async () => {
    render(
      <MemoryRouter initialEntries={["/settings/profile"]}>
        <NavGuardProvider>
          <Link to="/minhas">My tasks</Link>
          <NavLink to="/settings/preferences">Preferences</NavLink>
          <ProfileForm />
          <Where />
        </NavGuardProvider>
      </MemoryRouter>,
    );
    edit();
    fireEvent.click(screen.getByRole("link", { name: "My tasks" }));
    await discardAndLand();
    await waitFor(() => expect(where()).toBe("/minhas"));
    expect(screen.getByLabelText("Name")).toHaveValue("Gabriel J.");
    // NOTE: the address a BrowserRouter would now be at (this test's router is in memory).
    happyDom().setURL("http://localhost:3000/minhas");
    await act(async () => {});
    fireEvent.click(screen.getByRole("link", { name: "Preferences" }));
    expect(dialog()).not.toBeNull();
    expect(where()).toBe("/minhas");
  });
});

// NOTE: Codex r1 on #162. The board's ghost row opts out of the page guard: its Back trap sat under
// the task panel a row opens, so Back closed the panel without the panel's own confirmation.
describe("a form with pageGuard: false (the board's ghost row)", () => {
  beforeEach(() => happyDom().setURL("http://localhost:3000/minhas"));

  function GhostRow() {
    const [title, setTitle] = useState("");
    useUnsavedChanges(title !== "", { pageGuard: false });
    return (
      <input
        aria-label="New task"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
      />
    );
  }

  function Panel() {
    const modal = useModalController();
    const [text, setText] = useState("");
    return (
      <>
        <button type="button" onClick={() => modal.open()}>
          Open task
        </button>
        <Modal modal={modal} title="Task" unsavedChanges={text !== ""}>
          <input
            aria-label="Task title"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </Modal>
      </>
    );
  }

  function renderBoard() {
    render(
      <MemoryRouter initialEntries={["/minhas"]}>
        <NavGuardProvider>
          <Link to="/settings/profile">Settings</Link>
          <GhostRow />
          <Panel />
          <Where />
        </NavGuardProvider>
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("New task"), {
      target: { value: "Comprar" },
    });
  }

  test("a confirmed leave of the page form leaves the draft's own native prompt in place", async () => {
    render(
      <MemoryRouter initialEntries={["/minhas"]}>
        <NavGuardProvider>
          <GhostRow />
          <ProfileForm />
          <Controls />
        </NavGuardProvider>
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText("New task"), {
      target: { value: "Comprar" },
    });
    edit();
    act(() => leave?.(() => undefined));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await act(async () => {});
    expect(beforeUnloadIsArmed()).toBe(true);
  });

  test("a typed draft alone asks nothing in the app: a link goes at once, and reload keeps the native prompt", () => {
    renderBoard();
    expect(beforeUnloadIsArmed()).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: "Settings" }));
    expect(dialog()).toBeNull();
    expect(where()).toBe("/settings/profile");
  });

  test("with a task panel open and edited over the draft, Back asks the panel's confirmation, and Discard closes the panel only", async () => {
    renderBoard();
    fireEvent.click(screen.getByRole("button", { name: "Open task" }));
    fireEvent.change(await screen.findByLabelText("Task title"), {
      target: { value: "Pagar o DAS de outubro" },
    });
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(dialog()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Task" })).toBeNull(),
    );
    expect(where()).toBe("/minhas");
    expect(screen.getByLabelText("New task")).toHaveValue("Comprar");
  });
});
