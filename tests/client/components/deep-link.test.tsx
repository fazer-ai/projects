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
  within,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import {
  type Location,
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { MarkdownView } from "@/client/components/MarkdownView";
import { TaskPanelHost } from "@/client/components/TaskPanel";
import { ToastProvider } from "@/client/components/Toast";
import { MeContext } from "@/client/contexts/MeContext";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
} from "@/client/contexts/TasksLiveContext";
import { backgroundLocationOf } from "@/client/lib/taskLinks";
import { resetTaskMutationsForTests } from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { InboxPage } from "@/client/pages/InboxPage";
import {
  deferred,
  type FakeCall,
  installFakeApi,
  reply,
} from "../utils/fakeApi";
import { UNPACED } from "../utils/livePace";
import { holdMidday } from "../utils/middayClock";
import { makeTask } from "../utils/taskFixture";
import { raiseWaitCeiling } from "../utils/waitCeiling";

// NOTE: fazer-ai/projects#340. A notification opens where it points, from the address: the panel
// reads `#c-<id>`, `#descricao` or `#revisao`, brings that place into view once (older comments
// read until it is there), tints it for about two seconds and moves the focus to it; what is not
// there opens at the top with a notice. And every comment has a "⋯" menu with "Copy link".
//
// NOTE: copy is matched in both languages: which react-i18next another file in this process
// stubbed last depends on discovery order.

// NOTE: spelled out rather than imported from `deepLink.ts`, so the file also runs against a tree
// without it (the red proof) and fails on what the panel does, not on an import.
const DEEP_LINK_ATTR = "data-deeplink-target";
const DEEP_LINK_HIGHLIGHT_MS = 2000;

const TZ = "America/Sao_Paulo";
const ME = {
  user: { id: "1", handle: "gabriel", name: "Gabriel", timezone: TZ },
};
const STATUSES = [
  {
    id: "2",
    name: "A fazer",
    category: "TODO",
    color: "#3b82f6",
    sortOrder: 1,
    isDefault: true,
    externalId: null,
  },
];

function comment(id: string, body = `Comentário ${id}`, authorId = "2") {
  const author =
    authorId === "1"
      ? {
          id: "1",
          handle: "gabriel",
          name: "Gabriel",
          kind: "HUMAN",
          avatarUrl: null,
        }
      : {
          id: "2",
          handle: "lucas",
          name: "Lucas Moreira",
          kind: "HUMAN",
          avatarUrl: null,
        };
  return {
    id,
    entityType: "TASK",
    entityId: "1",
    authorId,
    author,
    authorVia: "WEB",
    body,
    mentionUserIds: [],
    mentionedHandles: [],
    reactions: [],
    editedAt: null,
    createdAt: "2026-09-02T12:00:00.000Z",
    updatedAt: "2026-09-02T12:00:00.000Z",
  };
}

type FakeComment = ReturnType<typeof comment>;

// NOTE: the comments route as the API pages it: oldest first, `limit` and `offset`.
function commentsRoute(all: () => FakeComment[]) {
  return (call: FakeCall) => {
    const rows = all();
    const limit = Number(call.query.get("limit") ?? 200);
    const offset = Number(call.query.get("offset") ?? 0);
    return {
      data: rows.slice(offset, offset + limit),
      total: rows.length,
      limit,
      offset,
    };
  };
}

let scrolled: Array<{ element: Element; options: unknown }> = [];
let reducedMotion = false;
let copied: string[] = [];
const realScrollIntoView = Element.prototype.scrollIntoView;
const realMatchMedia = window.matchMedia;
const realClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
raiseWaitCeiling();

holdMidday();

let restore: (() => void) | null = null;
// NOTE: a page with an origin (happy-dom starts on about:blank, whose origin is "null"), so the
// copied address and a pasted one are real absolute URLs.
const ORIGIN = "https://projects.example.com";
type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

beforeEach(() => {
  happyDom().setURL(`${ORIGIN}/`);
  scrolled = [];
  copied = [];
  reducedMotion = false;
  Element.prototype.scrollIntoView = function (
    this: Element,
    options?: unknown,
  ) {
    scrolled.push({ element: this, options });
  } as typeof Element.prototype.scrollIntoView;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("prefers-reduced-motion") && reducedMotion,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
});

afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
  Element.prototype.scrollIntoView = realScrollIntoView;
  window.matchMedia = realMatchMedia;
  if (realClipboard)
    Object.defineProperty(navigator, "clipboard", realClipboard);
  happyDom().setURL("about:blank");
});

let currentLocation: Location | null = null;
let navigateTo: (to: string) => void = () => {};
let pushTo: (to: string) => void = () => {};
let goBack: () => void = () => {};
let openOver: (to: string) => void = () => {};
function Probe() {
  const location = useLocation();
  const navigate = useNavigate();
  currentLocation = location;
  navigateTo = (to) => navigate(to, { replace: true, state: location.state });
  pushTo = (to) => navigate(to, { state: location.state });
  goBack = () => navigate(-1);
  // NOTE: what opening a notification does: the task pushed over the view on screen.
  openOver = (to) => navigate(to, { state: { backgroundLocation: location } });
  return null;
}

// NOTE: the two lines of `ViewRoutes` that matter here: the view behind the panel, and the panel.
function Views() {
  const location = useLocation();
  return (
    <Routes location={backgroundLocationOf(location) ?? location}>
      <Route path="/inbox" element={<InboxPage />} />
      <Route path="/t/:id" element={<p>today view</p>} />
    </Routes>
  );
}

function setup(
  entry: string,
  {
    task = makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
    comments = [comment("9")],
    routes = {},
  }: {
    task?: Task;
    comments?: FakeComment[] | (() => FakeComment[]);
    routes?: Parameters<typeof installFakeApi>[0];
  } = {},
) {
  const all = typeof comments === "function" ? comments : () => comments;
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/tasks/:id": () => task,
    "GET /api/v1/tasks/:id/comments": commentsRoute(all),
    "GET /api/v1/statuses": () => ({ data: STATUSES }),
    "GET /api/v1/labels": () => ({ data: [] }),
    "GET /api/v1/people": () => ({ data: [], total: 0, limit: 8, offset: 0 }),
    ...routes,
  });
  restore = api.restore;
  render(<Shell entry={entry} />);
  return api;
}

// NOTE: who the reader is, settable from a test: a cold link can have the task before `/me`.
let setShellMe: (me: unknown, settled?: boolean) => void = () => {};
let initialMe: unknown = ME;
function MeSwitch({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ me: unknown; settled: boolean }>({
    me: initialMe,
    settled: initialMe !== undefined,
  });
  setShellMe = (me, settled = me !== undefined) => setState({ me, settled });
  return (
    <MeContext.Provider
      value={{
        me: state.me as never,
        timezone: TZ,
        refresh: async () => {},
        meSettled: state.settled,
      }}
    >
      {children}
    </MeContext.Provider>
  );
}

function Shell({ entry, children }: { entry: string; children?: ReactNode }) {
  return (
    <MemoryRouter initialEntries={[entry]}>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeSwitch>
            <TasksLiveProvider enabled socket={null} pace={UNPACED}>
              <Views />
              <TaskPanelHost enabled />
              {children}
              <Probe />
            </TasksLiveProvider>
          </MeSwitch>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>
  );
}

const commentItem = (id: string) =>
  document.querySelector<HTMLElement>(`[data-comment-id="${id}"]`);

async function revealed(element: () => Element | null, timeout?: number) {
  await waitFor(
    () =>
      expect(scrolled.some((call) => call.element === element())).toBe(true),
    timeout === undefined ? undefined : { timeout },
  );
}

const reads = (api: { calls: FakeCall[] }, pattern: RegExp) =>
  api.calls.filter((c) => c.method === "GET" && pattern.test(c.path)).length;

// NOTE: a link whose place is gone opens at the top (Codex r12 on #356): what was brought into view, if
// anything, is the panel's own top, never a section or a comment.
const onlyTop = () =>
  scrolled.every((call) =>
    (call.element as Element).matches("[data-task-loaded]"),
  );

const REMOVED = /That comment was removed|O comentário foi removido/;
const NOWHERE = /points to nothing here|não aponta para nada aqui/;

describe("opening a notification from the Inbox (fazer-ai/projects#340)", () => {
  const notification = (path: string) => ({
    id: "70",
    kind: "mention",
    actor: {
      id: "2",
      handle: "lucas",
      name: "Lucas Moreira",
      kind: "HUMAN",
      owner: null,
    },
    entityType: "TASK",
    entityId: "1",
    path,
    task: { id: "1", title: "Pagar o DAS" },
    project: null,
    excerpt: "@gabriel olha",
    dueAt: null,
    review: null,
    readAt: null,
    archivedAt: null,
    createdAt: "2026-09-27T12:00:00.000Z",
  });
  const inboxRoutes = (path: string) => ({
    "GET /api/v1/notifications": () => ({
      data: [notification(path)],
      total: 1,
      unread: 1,
      limit: 50,
      offset: 0,
    }),
    "POST /api/v1/notifications/read": () => ({ updated: 1, unread: 0 }),
  });

  test("a mention in a comment opens the panel over the Inbox, on the comment, tinted and focused", async () => {
    setup("/inbox", {
      comments: [comment("8"), comment("9", "@gabriel olha"), comment("10")],
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 3 }),
      routes: inboxRoutes("/t/1#c-9"),
    });
    fireEvent.click(await screen.findByText(/#1 Pagar o DAS/));
    await revealed(() => commentItem("9"));
    expect(currentLocation?.pathname).toBe("/t/1");
    expect(currentLocation?.hash).toBe("#c-9");
    // NOTE: over the Inbox: the view behind the panel is the one the click came from.
    expect(backgroundLocationOf(currentLocation as Location)?.pathname).toBe(
      "/inbox",
    );
    const item = commentItem("9") as HTMLElement;
    expect(item.getAttribute(DEEP_LINK_ATTR)).toBe("on");
    expect(document.activeElement).toBe(item);
    expect(scrolled).toHaveLength(1);
  });

  test.each([
    ["a mention in the description", "/t/1#descricao", "description"],
    ["a review event", "/t/1#revisao", "review"],
  ] as const)("%s opens on its place", async (_case, path, place) => {
    setup("/inbox", {
      task: makeTask({
        id: "1",
        title: "Pagar o DAS",
        description: "Antes de sexta, @gabriel confere os valores",
        review: {
          id: "50",
          approver: {
            id: "1",
            handle: "gabriel",
            name: "Gabriel",
            kind: "HUMAN",
            ownerId: null,
            avatarUrl: null,
          },
          requestedBy: {
            id: "2",
            handle: "lucas",
            name: "Lucas Moreira",
            kind: "HUMAN",
            ownerId: null,
          },
          requestedAt: new Date(Date.now() - 60_000).toISOString(),
          note: null,
          approverToldToday: false,
          nudgeAvailableAt: null,
        },
      } as Partial<Task>),
      comments: [],
      routes: inboxRoutes(path),
    });
    fireEvent.click(await screen.findByText(/#1 Pagar o DAS/));
    const target = () =>
      place === "review"
        ? document.querySelector("[data-review-section]")
        : document.querySelector('[data-description] [data-mention="gabriel"]');
    await revealed(target);
    expect(target()?.getAttribute(DEEP_LINK_ATTR)).toBe("on");
    expect(document.activeElement).toBe(target());
  });

  test("an assignment opens at the top, scrolling nowhere", async () => {
    const api = setup("/inbox", {
      routes: inboxRoutes("/t/1"),
    });
    fireEvent.click(await screen.findByText(/#1 Pagar o DAS/));
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(currentLocation?.hash).toBe("");
    expect(scrolled).toHaveLength(0);
    expect(reads(api, /\/comments$/)).toBe(1);
  });
});

describe("the panel at an address with a place (fazer-ai/projects#340)", () => {
  // NOTE: 450 comments rendered in happy-dom outgrow the 5 s default on a loaded machine.
  test("a comment beyond the first page is read, page after page, until it is reached", async () => {
    const all = Array.from({ length: 450 }, (_, i) => comment(String(i + 1)));
    const api = setup("/t/1#c-5", {
      task: makeTask({ id: "1", title: "Longa", commentsCount: 450 }),
      comments: all,
    });
    // NOTE: 450 comments rendered take a while in happy-dom.
    // NOTE: a hang ceiling (fazer-ai/projects#496): five pages under a loaded machine passed 10 s,
    // and then 20 s (#669).
    await revealed(() => commentItem("5"), 60_000);
    const offsets = api.calls
      .filter((c) => c.method === "GET" && /\/comments$/.test(c.path))
      .map((c) => c.query.get("offset"));
    // NOTE: the latest page first (250..449), then older ones until comment 5 (offset 4) is held.
    expect(offsets).toEqual(["0", "250", "50", "0"]);
    expect(commentItem("5")?.getAttribute(DEEP_LINK_ATTR)).toBe("on");
  }, 90_000);

  test("a deleted comment opens at the top with a notice, and asks for nothing more", async () => {
    const api = setup("/t/1#c-77", {
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
      comments: [comment("9")],
    });
    expect(await screen.findByText(REMOVED)).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(onlyTop()).toBe(true);
    expect(reads(api, /\/comments$/)).toBe(1);
    expect(reads(api, /\/tasks\/1$/)).toBe(1);
  });

  test("a comment on a task that counts none is gone, said without reading the list", async () => {
    const api = setup("/t/1#c-77", {
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 0 }),
      comments: [],
    });
    expect(await screen.findByText(REMOVED)).toBeInTheDocument();
    expect(reads(api, /\/comments$/)).toBe(0);
  });

  test("a fragment that names nothing opens at the top with a notice", async () => {
    setup("/t/1#qualquer-coisa");
    expect(await screen.findByText(NOWHERE)).toBeInTheDocument();
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    expect(onlyTop()).toBe(true);
  });

  test("the thread as a whole (#comentarios) opens on the Comments tab, with no notice", async () => {
    setup("/t/1#comentarios");
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByText(NOWHERE)).toBeNull();
    expect(scrolled).toHaveLength(0);
  });

  test("a task the reader cannot see opens as not found, with no error and no loop", async () => {
    const api = setup("/t/1#c-9", {
      routes: {
        "GET /api/v1/tasks/:id": () => reply(404, { error: "Task not found" }),
      },
    });
    expect(
      await screen.findByText(/Task not found|Tarefa não encontrada/),
    ).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(reads(api, /\/tasks\/1$/)).toBe(1);
    expect(reads(api, /\/comments$/)).toBe(0);
    expect(scrolled).toHaveLength(0);
  });

  test("the tint lasts about two seconds and then leaves", async () => {
    setup("/t/1#c-9");
    await revealed(() => commentItem("9"));
    expect(commentItem("9")?.getAttribute(DEEP_LINK_ATTR)).toBe("on");
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, DEEP_LINK_HIGHLIGHT_MS - 200),
      );
    });
    expect(commentItem("9")?.getAttribute(DEEP_LINK_ATTR)).toBe("fading");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(commentItem("9")?.hasAttribute(DEEP_LINK_ATTR)).toBe(false);
  });

  test("it scrolls smoothly, and with reduced motion it jumps", async () => {
    setup("/t/1#c-9");
    await revealed(() => commentItem("9"));
    expect(scrolled[0]?.options).toEqual({
      block: "center",
      behavior: "smooth",
    });
    cleanup();
    restore?.();
    scrolled = [];
    reducedMotion = true;
    setup("/t/1#c-9");
    await revealed(() => commentItem("9"));
    expect(scrolled[0]?.options).toEqual({ block: "center", behavior: "auto" });
  });

  test("a live reread after the scroll never scrolls again", async () => {
    let rows = [comment("9")];
    const api = setup("/t/1#c-9", { comments: () => rows });
    await revealed(() => commentItem("9"));
    rows = [comment("9"), comment("10")];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
      );
    });
    await waitFor(() => expect(commentItem("10")).not.toBeNull());
    expect(reads(api, /\/comments$/)).toBeGreaterThan(1);
    expect(scrolled).toHaveLength(1);
  });

  test("with the panel already on the task, a new fragment scrolls to its place", async () => {
    setup("/t/1#c-9", {
      comments: [comment("9"), comment("10")],
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 2 }),
    });
    await revealed(() => commentItem("9"));
    act(() => navigateTo("/t/1#c-10"));
    await revealed(() => commentItem("10"));
    expect(scrolled.map((call) => call.element)).toEqual([
      commentItem("9") as Element,
      commentItem("10") as Element,
    ]);
    expect(document.activeElement).toBe(commentItem("10"));
  });

  // NOTE: Codex r12 on #356. On a panel already scrolled down, a link to a comment that was removed
  // brings the panel's top into view, as the notice says.
  test("a link to a removed comment on an open panel brings its top into view", async () => {
    setup("/t/1", {
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
      comments: [comment("9")],
    });
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    act(() => navigateTo("/t/1#c-77"));
    expect(await screen.findByText(REMOVED)).toBeInTheDocument();
    await waitFor(() => expect(scrolled.length).toBeGreaterThan(0));
    expect(onlyTop()).toBe(true);
  });

  // NOTE: the holdout verifier on #356. "The top" is the panel scroller's 0, as the panel opens
  // without a fragment: its padding left a link to a removed comment 16 px down.
  test("a link to a removed comment puts the panel's scroller at 0, not under its padding", async () => {
    setup("/t/1", {
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
      comments: [comment("9")],
    });
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    const body = document.querySelector("[data-task-loaded]") as HTMLElement;
    const scroller = body.parentElement as HTMLElement;
    Object.defineProperty(scroller, "scrollHeight", { value: 2000 });
    Object.defineProperty(scroller, "clientHeight", { value: 600 });
    scroller.scrollTop = 16;
    act(() => navigateTo("/t/1#c-77"));
    expect(await screen.findByText(REMOVED)).toBeInTheDocument();
    expect(scroller.scrollTop).toBe(0);
  });

  // NOTE: Codex r18 on #356. A comment made after the open thread was read is not in the list on
  // screen: the list is read again once before the comment is called removed, and it is reached.
  test("a link to a comment made after the open thread was read reads the list again and lands on it", async () => {
    let rows = [comment("9")];
    const api = setup("/t/1", {
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
      comments: () => rows,
    });
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    const before = reads(api, /\/comments$/);
    rows = [comment("9"), comment("12")];
    act(() => navigateTo("/t/1#c-12"));
    await revealed(() => commentItem("12"));
    expect(reads(api, /\/comments$/)).toBe(before + 1);
    expect(screen.queryByText(REMOVED)).toBeNull();
  });

  // NOTE: Codex r19 on #356. The reread before calling a comment removed can be taken over by a live
  // reread, and that one can fail: the link is resolved then, so a later read that brings the
  // comment never scrolls the reader there out of the blue.
  test("a reread taken over by a live one that fails resolves the link, and a later read moves nothing", async () => {
    const held = deferred();
    const failing = deferred();
    let call = 0;
    let rows = [comment("9")];
    const page = commentsRoute(() => rows);
    setup("/t/1", {
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
      routes: {
        "GET /api/v1/tasks/:id/comments": async (c) => {
          call++;
          if (call === 2) {
            await held.promise;
            return page(c);
          }
          if (call === 3) {
            await failing.promise;
            return reply(500, { error: "boom" });
          }
          return page(c);
        },
      },
    });
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    act(() => navigateTo("/t/1#c-12"));
    await waitFor(() => expect(call).toBe(2));
    const live = async () =>
      act(async () => {
        window.dispatchEvent(new Event("focus"));
        await new Promise((resolve) =>
          setTimeout(resolve, LIVE_DEBOUNCE_MS + 100),
        );
      });
    await live();
    await waitFor(() => expect(call).toBe(3));
    // NOTE: the taken-over reread settles first, while the live one is still out; then that fails.
    await act(async () => {
      held.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await act(async () => {
      failing.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // NOTE: Codex r3 on #392. The reader is told the comments could not be read.
    expect(
      await screen.findByText(
        /Could not load the comments|Não foi possível carregar os comentários/,
      ),
    ).toBeInTheDocument();
    rows = [comment("9"), comment("12")];
    await live();
    await waitFor(() => expect(commentItem("12")).not.toBeNull());
    expect(scrolled.some((c) => c.element === commentItem("12"))).toBe(false);
    expect(screen.queryByText(REMOVED)).toBeNull();
  });

  // NOTE: Codex r20 on #356. A link whose reread failed, left and come Back to, is a new visit: the
  // list is read again, and the comment, there by then, is reached instead of called removed.
  test("Back to a link whose reread failed reads the list again and lands on the comment", async () => {
    let call = 0;
    let rows = [comment("9")];
    const page = commentsRoute(() => rows);
    setup("/t/1", {
      task: makeTask({ id: "1", title: "Pagar o DAS", commentsCount: 1 }),
      routes: {
        "GET /api/v1/tasks/:id/comments": (c) => {
          call++;
          return call === 2 ? reply(500, { error: "boom" }) : page(c);
        },
      },
    });
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    act(() => pushTo("/t/1#c-12"));
    await waitFor(() => expect(call).toBe(2));
    act(() => pushTo("/t/1"));
    rows = [comment("9"), comment("12")];
    act(() => goBack());
    await revealed(() => commentItem("12"));
    expect(screen.queryByText(REMOVED)).toBeNull();
  });

  // NOTE: Codex r9 on #356. On a cold link the task can arrive before `/me`; the description waits
  // for who the reader is, and lands on their own mention.
  test("a description link that arrives before the reader is known still lands on the reader's mention", async () => {
    initialMe = undefined;
    try {
      setup("/t/1#descricao", {
        task: makeTask({
          id: "1",
          title: "Pagar o DAS",
          description: "Antes de sexta, @gabriel confere os valores",
        }),
        comments: [],
      });
      await waitFor(() =>
        expect(document.querySelector("[data-description]")).not.toBeNull(),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      act(() => setShellMe(ME));
      const mention = () =>
        document.querySelector('[data-description] [data-mention="gabriel"]');
      await revealed(mention);
    } finally {
      initialMe = ME;
    }
  });

  // NOTE: Codex r15 on #356. A `/me` that fails settles the wait: the description is brought into
  // view as a whole, and the link is not left pending until a focus retries the read.
  test("a description link whose reader read fails still lands on the description", async () => {
    initialMe = undefined;
    try {
      setup("/t/1#descricao", {
        task: makeTask({
          id: "1",
          title: "Pagar o DAS",
          description: "Antes de sexta, @gabriel confere os valores",
        }),
        comments: [],
      });
      await waitFor(() =>
        expect(document.querySelector("[data-description]")).not.toBeNull(),
      );
      act(() => setShellMe(undefined, true));
      await revealed(() => document.querySelector("[data-description]"));
    } finally {
      initialMe = ME;
    }
  });

  // NOTE: Codex r2 on #356. A resolution belongs to the entry while the reader stays on it: leaving
  // for an entry with no fragment and coming Back brings the place into view again.
  test("Back to an address after leaving it for one with no fragment brings its place into view again", async () => {
    setup("/t/1#c-9");
    await revealed(() => commentItem("9"));
    act(() => pushTo("/t/1"));
    act(() => goBack());
    await waitFor(() => expect(scrolled).toHaveLength(2));
    expect(scrolled[1]?.element).toBe(commentItem("9") as Element);
  });

  // NOTE: an approved, canceled or stalled request lands on the review block like the other review
  // events (the table in fazer-ai/projects#340, the holdout verifier on #356): on an open task with no
  // request the block is there, holding "Request review", and it is brought into view.
  test("a review address on an open task whose request ended lands on the review block", async () => {
    setup("/t/1#revisao", { comments: [] });
    const block = () => document.querySelector("[data-review-section]");
    await revealed(block);
    expect(block()?.getAttribute(DEEP_LINK_ATTR)).toBe("on");
    expect(
      screen.queryByText(
        /no review request now|não tem pedido de revisão agora/,
      ),
    ).toBeNull();
  });

  // NOTE: the holdout verifier on #356. Approving completes the task and the request goes with it;
  // the closed task keeps who approved it and when, read only, and an approval lands there. A closed
  // task with no approval has no block, and opens at the top with the notice.
  const closed = (lastApproval: Task["lastApproval"]) =>
    makeTask({
      id: "1",
      title: "Pagar o DAS",
      status: {
        id: "3",
        workflowId: "1",
        name: "Feito",
        category: "DONE",
        color: null,
      },
      statusId: "3",
      doneAt: "2026-10-12T15:00:00.000Z",
      isOpen: false,
      lastApproval,
    });

  test("a review address on a task closed by an approval lands on who approved it", async () => {
    setup("/t/1#revisao", {
      comments: [],
      task: closed({
        by: {
          id: "2",
          handle: "lucas",
          name: "Lucas Moreira",
          kind: "HUMAN",
          avatarUrl: null,
          owner: null,
        },
        approvedAt: "2026-10-12T15:00:00.000Z",
      }),
    });
    const block = () => document.querySelector("[data-review-section]");
    await revealed(block);
    expect(block()?.getAttribute(DEEP_LINK_ATTR)).toBe("on");
    expect(block()?.textContent).toMatch(/Approved|Aprovada/);
    expect(block()?.textContent).toContain("Lucas Moreira");
    expect(block()?.querySelector("time")?.getAttribute("dateTime")).toBe(
      "2026-10-12T15:00:00.000Z",
    );
    expect(
      screen.queryByText(
        /no review request now|não tem pedido de revisão agora/,
      ),
    ).toBeNull();
  });

  test("a review address on a closed task with no approval opens at the top with the notice", async () => {
    setup("/t/1#revisao", { comments: [], task: closed(null) });
    await waitFor(() =>
      expect(
        screen.getByText(
          /no review request now|não tem pedido de revisão agora/,
        ),
      ).toBeTruthy(),
    );
    expect(document.querySelector("[data-review-section]")).toBeNull();
  });

  // NOTE: Codex r1 on #356. The address spells the id its own way (`/t/001`), the task answers as
  // "1": it is the same task, and its comment is still brought into view.
  test("an address that spells the task's id with leading zeros still lands on the comment", async () => {
    setup("/t/001#c-9");
    await revealed(() => commentItem("9"));
    expect(commentItem("9")?.getAttribute(DEEP_LINK_ATTR)).toBe("on");
  });

  // NOTE: Codex r1 on #356. An older page still on its way for the address the reader left fails
  // late; its answer belongs to that address, and the one the reader is on is not brought into view
  // a second time.
  // NOTE: a ceiling of its own (fazer-ai/projects#496): past the 5 s default on a loaded machine.
  test("a late answer for an address already left never brings the new place into view again", async () => {
    const gate = deferred();
    const all = Array.from({ length: 210 }, (_, i) => comment(String(i + 1)));
    const offsets: number[] = [];
    const page = commentsRoute(() => all);
    setup("/t/1#c-1", {
      task: makeTask({
        id: "1",
        title: "Longa",
        commentsCount: 210,
        description: "Antes de sexta, @gabriel confere os valores",
      }),
      routes: {
        "GET /api/v1/tasks/:id/comments": async (call) => {
          const offset = Number(call.query.get("offset") ?? 0);
          const older = offsets.some((seen) => seen > offset);
          offsets.push(offset);
          if (older) {
            await gate.promise;
            return reply(500, { error: "boom" });
          }
          return page(call);
        },
      },
    });
    await waitFor(() => expect(commentItem("210")).not.toBeNull());
    await waitFor(() => expect(offsets.length).toBeGreaterThan(2));
    act(() => navigateTo("/t/1#descricao"));
    const mention = () =>
      document.querySelector('[data-description] [data-mention="gabriel"]');
    await revealed(mention);
    await act(async () => {
      gate.resolve();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]?.element === mention()).toBe(true);
  }, 30_000);
});

describe("following a link to another task inside the panel (fazer-ai/projects#391)", () => {
  // NOTE: the holdout verifier on #392. A link in a comment to another task keeps the entry it left:
  // Back returns to the comment, and closing the panel steps back over both to the view.
  // NOTE: a ceiling of its own (fazer-ai/projects#496): past the 5 s default on a loaded machine.
  test("Back returns to the comment the link was in, and closing returns to the view", async () => {
    const tasks: Record<string, Task> = {
      "1": makeTask({ id: "1", title: "Primeira", commentsCount: 0 }),
      "2": makeTask({ id: "2", title: "Segunda", commentsCount: 1 }),
    };
    setup("/inbox", {
      routes: {
        "GET /api/v1/tasks/:id": (call) =>
          tasks[call.path.split("/")[4] as string],
        "GET /api/v1/tasks/:id/comments": (call) =>
          call.path.split("/")[4] === "2"
            ? {
                data: [comment("21", "Veja [a primeira](/t/1)")],
                total: 1,
                limit: 200,
                offset: 0,
              }
            : { data: [], total: 0, limit: 200, offset: 0 },
      },
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/inbox"));
    act(() => openOver("/t/2#c-21"));
    await revealed(() => commentItem("21"));
    const link = within(commentItem("21") as HTMLElement).getByRole("link", {
      name: "a primeira",
    });
    act(() => {
      fireEvent.click(link);
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/1"));
    act(() => goBack());
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/2"));
    expect(currentLocation?.hash).toBe("#c-21");
    await waitFor(() => expect(commentItem("21")).not.toBeNull());
    act(() => {
      fireEvent.click(
        within(commentItem("21") as HTMLElement).getByRole("link", {
          name: "a primeira",
        }),
      );
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/1"));
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Close|Fechar)/ }),
    );
    await waitFor(() => expect(currentLocation?.pathname).toBe("/inbox"));
  }, 30_000);
});

describe("Back to a panel opened with no fragment (fazer-ai/projects#391)", () => {
  // NOTE: Codex r8 on #392. The panel was opened with no fragment; the entry the link leaves names
  // the comment it was in, so Back lands there.
  test("Back after a link in a comment returns to that comment", async () => {
    const tasks: Record<string, Task> = {
      "1": makeTask({ id: "1", title: "Primeira", commentsCount: 0 }),
      "2": makeTask({ id: "2", title: "Segunda", commentsCount: 1 }),
    };
    setup("/inbox", {
      routes: {
        "GET /api/v1/tasks/:id": (call) =>
          tasks[call.path.split("/")[4] as string],
        "GET /api/v1/tasks/:id/comments": (call) =>
          call.path.split("/")[4] === "2"
            ? {
                data: [comment("21", "Veja [a primeira](/t/1)")],
                total: 1,
                limit: 200,
                offset: 0,
              }
            : { data: [], total: 0, limit: 200, offset: 0 },
      },
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/inbox"));
    act(() => openOver("/t/2"));
    fireEvent.click(
      await screen.findByRole("tab", { name: /Comments|Comentários/ }),
    );
    await waitFor(() => expect(commentItem("21")).not.toBeNull());
    act(() => {
      fireEvent.click(
        within(commentItem("21") as HTMLElement).getByRole("link", {
          name: "a primeira",
        }),
      );
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/1"));
    act(() => goBack());
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/2"));
    expect(currentLocation?.hash).toBe("#c-21");
    await revealed(() => commentItem("21"));
  });
});

describe("closing a stack opened fresh in a tab (fazer-ai/projects#391)", () => {
  // NOTE: Codex r14 on #392. A task opened fresh in a tab, a link to another task, then the panel's
  // close: the whole stack is gone, and Back does not reopen the first task.
  test("closing unwinds to the first entry and replaces it, so Back reopens nothing", async () => {
    const tasks: Record<string, Task> = {
      "1": makeTask({ id: "1", title: "Primeira", commentsCount: 0 }),
      "2": makeTask({ id: "2", title: "Segunda", commentsCount: 1 }),
    };
    setup("/t/2#c-21", {
      routes: {
        "GET /api/v1/tasks/:id": (call) =>
          tasks[call.path.split("/")[4] as string],
        "GET /api/v1/tasks/:id/comments": (call) =>
          call.path.split("/")[4] === "2"
            ? {
                data: [comment("21", "Veja [a primeira](/t/1)")],
                total: 1,
                limit: 200,
                offset: 0,
              }
            : { data: [], total: 0, limit: 200, offset: 0 },
      },
    });
    await revealed(() => commentItem("21"));
    act(() => {
      fireEvent.click(
        within(commentItem("21") as HTMLElement).getByRole("link", {
          name: "a primeira",
        }),
      );
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/1"));
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Close|Fechar)/ }),
    );
    await waitFor(() => expect(currentLocation?.pathname).toBe("/"));
    act(() => goBack());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(currentLocation?.pathname).toBe("/");
  });
});

describe("Back to the review a link left (fazer-ai/projects#391)", () => {
  // NOTE: Codex r19 on #392. A task link in the review's note leaves an entry that names the review,
  // so Back lands on it even when the panel was opened with no fragment.
  test("Back after a link in the review's note returns to the review", async () => {
    const tasks: Record<string, Task> = {
      "1": makeTask({ id: "1", title: "Primeira", commentsCount: 0 }),
      "2": makeTask({
        id: "2",
        title: "Segunda",
        review: {
          id: "50",
          approver: {
            id: "3",
            handle: "ana",
            name: "Ana",
            kind: "HUMAN",
            ownerId: null,
            avatarUrl: null,
          },
          requestedBy: {
            id: "2",
            handle: "lucas",
            name: "Lucas Moreira",
            kind: "HUMAN",
            ownerId: null,
          },
          requestedAt: new Date(Date.now() - 60_000).toISOString(),
          note: "Confira [a primeira](/t/1)",
          approverToldToday: false,
          nudgeAvailableAt: null,
        },
      } as Partial<Task>),
    };
    setup("/inbox", {
      comments: [],
      routes: {
        "GET /api/v1/tasks/:id": (call) =>
          tasks[call.path.split("/")[4] as string],
      },
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/inbox"));
    act(() => openOver("/t/2"));
    const section = () =>
      document.querySelector("[data-review-section]") as HTMLElement | null;
    await waitFor(() => expect(section()).not.toBeNull());
    act(() => {
      fireEvent.click(
        within(section() as HTMLElement).getByRole("link", {
          name: "a primeira",
        }),
      );
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/1"));
    act(() => goBack());
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/2"));
    expect(currentLocation?.hash).toBe("#revisao");
  });
});

describe("Back from a task a link opened, with a draft (fazer-ai/projects#391)", () => {
  // NOTE: happy-dom keeps no `history.state`, so the Back guard's sentinel is modeled here, as in
  // `PersonCard.test.tsx`; a popstate is the reader's Back.
  let pressBack: () => Promise<void> = async () => {};
  let restoreHistory: () => void = () => {};
  beforeEach(() => {
    const stack: unknown[] = [{ route: "previous" }, { route: "current" }];
    let index = 1;
    const fake = {
      get length() {
        return stack.length;
      },
      get state() {
        return stack[index];
      },
      pushState(state: unknown) {
        stack.length = index + 1;
        stack.push(state);
        index += 1;
      },
      replaceState(state: unknown) {
        stack[index] = state;
      },
      back() {
        setTimeout(() => {
          if (index > 0) index -= 1;
          window.dispatchEvent(new Event("popstate"));
        }, 0);
      },
    };
    const original = Object.getOwnPropertyDescriptor(window, "history");
    Object.defineProperty(window, "history", {
      value: fake,
      configurable: true,
      writable: true,
    });
    restoreHistory = () => {
      if (original) Object.defineProperty(window, "history", original);
    };
    pressBack = async () => {
      await act(async () => {
        index -= 1;
        window.dispatchEvent(new Event("popstate"));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };
  });
  afterEach(() => restoreHistory());

  const tasks: Record<string, Task> = {
    "1": makeTask({ id: "1", title: "Primeira", commentsCount: 0 }),
    "2": makeTask({ id: "2", title: "Segunda", commentsCount: 1 }),
  };
  const twoTasks = (body: string) => ({
    routes: {
      "GET /api/v1/tasks/:id": (call: FakeCall) =>
        tasks[call.path.split("/")[4] as string],
      "GET /api/v1/tasks/:id/comments": (call: FakeCall) =>
        call.path.split("/")[4] === "2"
          ? { data: [comment("21", body)], total: 1, limit: 200, offset: 0 }
          : { data: [], total: 0, limit: 200, offset: 0 },
    },
  });
  const follow = (name: string) =>
    act(() => {
      fireEvent.click(
        within(commentItem("21") as HTMLElement).getByRole("link", { name }),
      );
    });
  const draftThenDiscard = async () => {
    fireEvent.change(
      await screen.findByRole("textbox", {
        name: /New comment|Novo comentário/,
      }),
      { target: { value: "rascunho" } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await pressBack();
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Discard|Descartar)$/ }),
    );
  };

  // NOTE: Codex r12 on #392. A link to one of the task's own places, with a draft, asks first; the
  // draft Discard drops is gone from the panel that stays on the task.
  test("Discard before a link to the task's own description drops the draft", async () => {
    setup("/inbox", twoTasks("Veja [a descrição](#descricao)"));
    await waitFor(() => expect(currentLocation?.pathname).toBe("/inbox"));
    act(() => openOver("/t/2#c-21"));
    await revealed(() => commentItem("21"));
    fireEvent.change(
      await screen.findByRole("textbox", {
        name: /New comment|Novo comentário/,
      }),
      { target: { value: "rascunho" } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await follow("a descrição");
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Discard|Descartar)$/ }),
    );
    await waitFor(() => expect(currentLocation?.hash).toBe("#descricao"));
    fireEvent.click(
      await screen.findByRole("tab", { name: /Comments|Comentários/ }),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole("textbox", {
            name: /New comment|Novo comentário/,
          }) as HTMLTextAreaElement
        ).value,
      ).toBe(""),
    );
  });

  // NOTE: Codex r17 on #392. A comment save on its way when Discard mounts the body afresh stays
  // first in line: an edit of the same comment after it waits for it.
  test("a comment save on its way keeps its place in line through a Discard", async () => {
    const first = deferred();
    const patches: string[] = [];
    const mine = { ...comment("21", "Meu comentário", "1") };
    const other = comment("22", "Veja [a descrição](#descricao)");
    setup("/inbox", {
      routes: {
        ...twoTasks("unused").routes,
        "GET /api/v1/tasks/:id/comments": (call: FakeCall) =>
          call.path.split("/")[4] === "2"
            ? { data: [mine, other], total: 2, limit: 200, offset: 0 }
            : { data: [], total: 0, limit: 200, offset: 0 },
        "PATCH /api/v1/comments/:id": async (call: FakeCall) => {
          const body = (call.body as { body: string }).body;
          patches.push(`start ${body}`);
          if (body === "primeira") await first.promise;
          patches.push(`end ${body}`);
          return { ...mine, body };
        },
      },
    });
    await waitFor(() => expect(currentLocation?.pathname).toBe("/inbox"));
    act(() => openOver("/t/2#c-21"));
    await revealed(() => commentItem("21"));
    const edit = async (text: string) => {
      const trigger = within(commentItem("21") as HTMLElement).getByRole(
        "button",
        { name: /Comment actions|Ações do comentário/ },
      );
      act(() => {
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
        fireEvent.click(trigger);
      });
      const menu = await screen.findByRole("menu");
      act(() => {
        fireEvent.click(
          within(menu).getByRole("menuitem", {
            name: /Edit comment|Editar comentário/,
          }),
        );
      });
      fireEvent.change(
        await screen.findByRole("textbox", {
          name: /Edit comment|Editar comentário/,
        }),
        { target: { value: text } },
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /^(Save|Salvar)$/ }),
      );
    };
    await edit("primeira");
    await waitFor(() => expect(patches).toEqual(["start primeira"]));
    fireEvent.change(
      await screen.findByRole("textbox", {
        name: /New comment|Novo comentário/,
      }),
      { target: { value: "rascunho" } },
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    act(() => {
      fireEvent.click(
        within(commentItem("22") as HTMLElement).getByRole("link", {
          name: "a descrição",
        }),
      );
    });
    fireEvent.click(
      await screen.findByRole("button", { name: /^(Discard|Descartar)$/ }),
    );
    await waitFor(() => expect(currentLocation?.hash).toBe("#descricao"));
    fireEvent.click(
      await screen.findByRole("tab", { name: /Comments|Comentários/ }),
    );
    await waitFor(() => expect(commentItem("21")).not.toBeNull());
    await edit("segunda");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(patches).toEqual(["start primeira"]);
    await act(async () => first.resolve());
    await waitFor(() =>
      expect(patches).toEqual([
        "start primeira",
        "end primeira",
        "start segunda",
        "end segunda",
      ]),
    );
  });

  // NOTE: Codex r6 on #392. Discard after Back steps one entry back, to the task the link left, as a
  // clean Back does; only the panel's own close steps back to the view.
  test("Discard after Back returns to the task the link left, not to the view", async () => {
    setup("/inbox", twoTasks("Veja [a primeira](/t/1)"));
    await waitFor(() => expect(currentLocation?.pathname).toBe("/inbox"));
    act(() => openOver("/t/2#c-21"));
    await revealed(() => commentItem("21"));
    await follow("a primeira");
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/1"));
    await draftThenDiscard();
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/2"));
  });

  // NOTE: Codex r7 on #392. A task opened fresh in a tab has no view behind it; Back with a draft
  // still steps back to the task the link left.
  test("on a task opened fresh in a tab, Discard after Back returns to the task the link left", async () => {
    setup("/t/2#c-21", twoTasks("Veja [a primeira](/t/1)"));
    await revealed(() => commentItem("21"));
    await follow("a primeira");
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/1"));
    await draftThenDiscard();
    await waitFor(() => expect(currentLocation?.pathname).toBe("/t/2"));
  });

  // NOTE: Codex r7 on #392. A link to another place of the same task, then Back with a draft: the
  // step lands on the same task, and the panel shows it again instead of staying shut.
  test("Back with a draft after a link to the same task's description shows the panel again", async () => {
    setup("/inbox", twoTasks("Veja [a descrição](/t/2#descricao)"));
    await waitFor(() => expect(currentLocation?.pathname).toBe("/inbox"));
    act(() => openOver("/t/2#c-21"));
    await revealed(() => commentItem("21"));
    await follow("a descrição");
    await waitFor(() => expect(currentLocation?.hash).toBe("#descricao"));
    await draftThenDiscard();
    await waitFor(() => expect(currentLocation?.hash).toBe("#c-21"));
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: /Task #2|Tarefa #2/ }),
      ).not.toBeNull(),
    );
    // NOTE: Codex r11 on #392. The draft Discard dropped stays dropped on the task shown again.
    fireEvent.click(
      await screen.findByRole("tab", { name: /Comments|Comentários/ }),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole("textbox", {
            name: /New comment|Novo comentário/,
          }) as HTMLTextAreaElement
        ).value,
      ).toBe(""),
    );
  });
});

describe("moving to another task's comment (fazer-ai/projects#340)", () => {
  // NOTE: the panel keeps showing the task it had until the next one is read; the address is the
  // next task's, and only that task answers it (the old one would say the comment was removed).
  test("the comment of the task being opened is found once that task is read, never in the one still shown", async () => {
    const second = deferred();
    const tasks: Record<string, Task> = {
      "1": makeTask({ id: "1", title: "Primeira", commentsCount: 1 }),
      "2": makeTask({ id: "2", title: "Segunda", commentsCount: 1 }),
    };
    setup("/t/1", {
      routes: {
        "GET /api/v1/tasks/:id": async (call) => {
          const id = call.path.split("/")[4] as string;
          if (id === "2") await second.promise;
          return tasks[id];
        },
        "GET /api/v1/tasks/:id/comments": (call) => {
          const id = call.path.split("/")[4] as string;
          const rows = id === "1" ? [comment("8")] : [comment("9")];
          return { data: rows, total: 1, limit: 200, offset: 0 };
        },
      },
    });
    await waitFor(() => expect(commentItem("8")).not.toBeNull());
    act(() => navigateTo("/t/2#c-9"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(screen.queryByText(REMOVED)).toBeNull();
    await act(async () => second.resolve());
    await revealed(() => commentItem("9"));
    expect(screen.queryByText(REMOVED)).toBeNull();
  });

  // NOTE: Codex r21 on #356. The thread on screen failed to load; the next task's comment link waits
  // for that task's own read instead of resolving on the error left from the one before.
  test("a failed thread on the task shown never resolves the next task's comment link", async () => {
    const later = deferred();
    const tasks: Record<string, Task> = {
      "1": makeTask({ id: "1", title: "Primeira", commentsCount: 1 }),
      "2": makeTask({ id: "2", title: "Segunda", commentsCount: 1 }),
    };
    const api = setup("/t/1", {
      routes: {
        "GET /api/v1/tasks/:id": (call) =>
          tasks[call.path.split("/")[4] as string],
        "GET /api/v1/tasks/:id/comments": async (call) => {
          if (call.path.split("/")[4] === "1")
            return reply(500, { error: "boom" });
          await later.promise;
          return { data: [comment("9")], total: 1, limit: 200, offset: 0 };
        },
      },
    });
    await waitFor(() =>
      expect(document.querySelector('[data-task-loaded="1"]')).not.toBeNull(),
    );
    await waitFor(() => expect(reads(api, /\/tasks\/1\/comments$/)).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    act(() => navigateTo("/t/2#c-9"));
    await waitFor(() => expect(reads(api, /\/tasks\/2\/comments$/)).toBe(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await act(async () => later.resolve());
    await revealed(() => commentItem("9"));
  });
});

// NOTE: a copied comment link pasted into a comment or a description is a link to that place, not a
// relative path kept as written (#328's rule): the fragment rides on an absolute address, and a bare
// `#c-<id>` is a fragment, which that rule leaves alone too.
describe("a comment's address inside markdown (fazer-ai/projects#340)", () => {
  test("a pasted copied link is an in-app link with its fragment, and a bare fragment stays a link", async () => {
    render(
      <MemoryRouter initialEntries={["/t/1"]}>
        <MarkdownView
          markdown={`[ver](${ORIGIN}/t/1#c-9) e [aqui](#c-9) e [doc](docs/a.md)`}
        />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("link", { name: "ver" })).toHaveAttribute(
      "href",
      "/t/1#c-9",
    );
    expect(screen.getByRole("link", { name: "aqui" })).toHaveAttribute(
      "href",
      "#c-9",
    );
    expect(screen.queryByRole("link", { name: "doc" })).toBeNull();
  });
});

describe("a comment's menu and its date (fazer-ai/projects#340)", () => {
  const openMenu = async (id: string) => {
    const item = await waitFor(() => {
      const found = commentItem(id);
      if (!found) throw new Error("not yet");
      return found;
    });
    const trigger = within(item).getByRole("button", {
      name: /Comment actions|Ações do comentário/,
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    return screen.findByRole("menu");
  };
  const itemsOf = (menu: HTMLElement) =>
    within(menu)
      .getAllByRole("menuitem")
      .map((node) => node.textContent);

  test("someone else's comment offers only Copy link, which copies its absolute address", async () => {
    setup("/t/1", { comments: [comment("9", "Do Lucas", "2")] });
    const menu = await openMenu("9");
    expect(itemsOf(menu)).toEqual([
      expect.stringMatching(/Copy link|Copiar link/),
    ]);
    // NOTE: the loose icons of before are gone, for everyone.
    expect(
      screen.queryByRole("button", { name: /^(Edit|Editar) comment/ }),
    ).toBeNull();
    await act(async () => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /Copy link|Copiar link/ }),
      );
    });
    expect(copied).toEqual([`${ORIGIN}/t/1#c-9`]);
    expect(
      await screen.findByText(/Link copied|Link copiado/),
    ).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#535. The menu closes on select, so the toast stays; copied again, it
  // replaces the open one instead of stacking a second.
  test("Copy link from a comment's menu twice shows one toast", async () => {
    setup("/t/1", { comments: [comment("9", "Do Lucas", "2")] });
    for (let i = 0; i < 2; i++) {
      const menu = await openMenu("9");
      await act(async () => {
        fireEvent.click(
          within(menu).getByRole("menuitem", { name: /Copy link|Copiar link/ }),
        );
      });
    }
    expect(copied).toHaveLength(2);
    expect(screen.getAllByText(/Link copied|Link copiado/)).toHaveLength(1);
  });

  test("the author's comment offers Copy link, Edit and Delete, and each does what it says", async () => {
    const api = setup("/t/1", {
      comments: [comment("9", "Meu comentário", "1")],
      routes: {
        "DELETE /api/v1/comments/:id": () => ({ success: true }),
      },
    });
    const menu = await openMenu("9");
    expect(itemsOf(menu)).toEqual([
      expect.stringMatching(/Copy link|Copiar link/),
      expect.stringMatching(/Edit comment|Editar comentário/),
      expect.stringMatching(/Delete comment|Apagar comentário/),
    ]);
    await act(async () => {
      fireEvent.click(
        within(menu).getByRole("menuitem", {
          name: /Edit comment|Editar comentário/,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(
      await screen.findByDisplayValue("Meu comentário"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
    );

    const again = await openMenu("9");
    await act(async () => {
      fireEvent.click(
        within(again).getByRole("menuitem", {
          name: /Delete comment|Apagar comentário/,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const confirm = await screen.findByRole("dialog", {
      name: /Delete this comment|Apagar este comentário/,
    });
    await act(async () => {
      fireEvent.click(
        within(confirm).getByRole("button", { name: /^(Delete|Apagar)$/ }),
      );
    });
    await waitFor(() =>
      expect(
        api.calls.some(
          (c) => c.method === "DELETE" && c.path === "/api/v1/comments/9",
        ),
      ).toBe(true),
    );
  });

  // NOTE: Codex r2 on #356. The date is text: a click on it replaced the entry under an open draft's
  // Back trap. The address is "Copy link" in the menu.
  test("the date is text, not a link", async () => {
    setup("/t/1");
    await waitFor(() => expect(commentItem("9")).not.toBeNull());
    const item = commentItem("9") as HTMLElement;
    expect(item.querySelector("time")).not.toBeNull();
    expect(item.querySelector("time")?.closest("a")).toBeNull();
    expect(item.querySelector('a[href="/t/1#c-9"]')).toBeNull();
  });
});

// NOTE: fazer-ai/projects#463. The panel's header copies the task's own address, absolute; an
// installed app has no address bar to copy it from. The button stays on screen, so it says it
// copied on itself, not in a toast (#535).
describe("copying a task's link from its panel (fazer-ai/projects#463)", () => {
  // NOTE: the toasts are the items of the toasts' list; the button's own live region says the same
  // words and is not one.
  const toastsSaying = (text: RegExp) =>
    screen.queryAllByText(text).filter((node) => node.closest("li"));

  test("Copy link in the panel's header copies the task's absolute address and says so on the button", async () => {
    setup("/t/1");
    const dialog = await screen.findByRole("dialog");
    const button = await within(dialog).findByRole("button", {
      name: /^(Copy link|Copiar link)$/,
    });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(copied).toEqual([`${ORIGIN}/t/1`]);
    expect(button.textContent).toMatch(/^(Copied|Copiado)$/);
    expect(toastsSaying(/Link copied|Link copiado/)).toEqual([]);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(copied).toHaveLength(2);
    expect(toastsSaying(/Link copied|Link copiado/)).toEqual([]);
  });

  test("the button goes back to Copy link after a moment", async () => {
    setup("/t/1");
    const dialog = await screen.findByRole("dialog");
    const button = await within(dialog).findByRole("button", {
      name: /^(Copy link|Copiar link)$/,
    });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(button.textContent).toMatch(/^(Copied|Copiado)$/);
    await waitFor(
      () => expect(button.textContent).toMatch(/^(Copy link|Copiar link)$/),
      { timeout: 3000 },
    );
  });

  test("opened at a comment's address, it still copies the task's, without the fragment", async () => {
    setup("/t/1#c-9");
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        await within(dialog).findByRole("button", {
          name: /^(Copy link|Copiar link)$/,
        }),
      );
    });
    expect(copied).toEqual([`${ORIGIN}/t/1`]);
  });

  test("a clipboard that refuses says the link was not copied", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error("denied");
        },
      },
    });
    setup("/t/1");
    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(
        await within(dialog).findByRole("button", {
          name: /^(Copy link|Copiar link)$/,
        }),
      );
    });
    expect(
      await screen.findByText(
        /Could not copy the link|Não foi possível copiar o link/,
      ),
    ).toBeInTheDocument();
  });

  // NOTE: Codex r1 on #506.
  test("a task written offline has the button disabled until it has the server's id", async () => {
    setup("/t/offline-abc", {
      task: makeTask({ id: "offline-abc", title: "Sem rede" }),
    });
    const dialog = await screen.findByRole("dialog");
    const button = await within(dialog).findByRole("button", {
      name: /^(Copy link|Copiar link)$/,
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(button);
    });
    expect(copied).toEqual([]);
  });
});
