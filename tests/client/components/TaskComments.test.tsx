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
import { MemoryRouter } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi, reply } from "../utils/fakeApi";
import { holdMidday } from "../utils/middayClock";

holdMidday();

await stubModule("react-i18next", reactI18nextMock());

const { TaskComments, ProjectComments, resetConfirmedCommentsForTests } =
  await import("@/client/components/tasks/TaskComments");
const { ToastProvider } = await import("@/client/components/Toast");
const { clearPostedComments } = await import("@/client/lib/postedComments");
const { resetPendingTicksForTests } = await import("@/client/lib/pendingTicks");
const { MeContext } = await import("@/client/contexts/MeContext");
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);

// NOTE: fazer-ai/projects#265: a person changes the comments their own agents wrote, and a comment
// someone else edited says who.

const TZ = "America/Sao_Paulo";
const ME = { id: "1", handle: "gabriel", name: "Gabriel", kind: "HUMAN" };
const MY_AGENT = {
  id: "5",
  handle: "gabriel-claude",
  name: "Claude do Gabriel",
  kind: "AGENT",
};

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  resetConfirmedCommentsForTests?.();
  restore?.();
  restore = null;
  resetPendingTicksForTests();
});

function comment(
  id: string,
  author: { id: string; handle: string; name: string; kind: string },
  ownerId: string | null,
  body: string,
  editedBy: typeof ME | null = null,
) {
  return {
    id,
    entityType: "TASK",
    entityId: "1",
    authorId: author.id,
    author: { ...author, avatarUrl: null, ownerId },
    authorVia: "MCP",
    body,
    mentionUserIds: [],
    mentionedHandles: [],
    reactions: [],
    editedAt: editedBy ? "2026-10-10T15:30:00.000Z" : null,
    editedBy,
    createdAt: "2026-10-10T12:00:00.000Z",
    updatedAt: "2026-10-10T12:00:00.000Z",
  };
}

function show(
  comments: unknown[],
  on: "task" | "project" = "task",
  routes: Parameters<typeof installFakeApi>[0] = {},
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({}),
    "GET /api/v1/people/:handle": () => ({
      ...ME,
      timezone: TZ,
      avatarUrl: null,
      owner: null,
    }),
    "GET /api/v1/tasks/:id/comments": () => ({
      data: comments,
      total: comments.length,
      limit: 200,
      offset: 0,
    }),
    "GET /api/v1/projects/:id/comments": () => ({
      data: comments,
      total: comments.length,
      limit: 200,
      offset: 0,
    }),
    ...routes,
  });
  restore = api.restore;
  render(
    <ToastProvider>
      <TooltipPrimitive.Provider>
        <MeContext.Provider
          value={{
            me: {
              user: { id: ME.id, handle: ME.handle, timezone: TZ },
            } as never,
            timezone: TZ,
            refresh: async () => {},
          }}
        >
          <TasksLiveProvider enabled socket={null}>
            <MemoryRouter>
              {on === "task" ? (
                <TaskComments taskId="1" />
              ) : (
                <ProjectComments projectId="3" />
              )}
            </MemoryRouter>
          </TasksLiveProvider>
        </MeContext.Provider>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  return api;
}

async function itemOf(body: string) {
  const text = await screen.findByText(body);
  const item = text.closest("li");
  if (!item) throw new Error(`no comment holds ${body}`);
  return within(item);
}

// NOTE: Edit and Delete live in the comment's "⋯" menu (fazer-ai/projects#340), next to Copy
// link, which everyone gets.
const actions = async (body: string) => {
  const trigger = (await itemOf(body)).getByRole("button", {
    name: "Comment actions",
  });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
  const menu = await screen.findByRole("menu");
  const names = within(menu)
    .getAllByRole("menuitem")
    .map((node) => node.textContent);
  act(() => {
    fireEvent.keyDown(menu, { key: "Escape" });
  });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return names;
};

describe("TaskComments: who may change a comment, and who edited it", () => {
  test("my own agent's comment offers Edit and Delete, as mine does; another person's agent and another person's own offer only Copy link", async () => {
    show([
      comment("1", ME, null, "meu"),
      comment("2", MY_AGENT, ME.id, "do meu agente"),
      comment(
        "3",
        { id: "6", handle: "bot-da-ana", name: "Bot da Ana", kind: "AGENT" },
        "2",
        "do agente da ana",
      ),
      comment(
        "4",
        { id: "2", handle: "ana", name: "Ana", kind: "HUMAN" },
        null,
        "da ana",
      ),
    ]);
    for (const body of ["meu", "do meu agente"]) {
      expect(await actions(body)).toEqual([
        "Copy link",
        "Edit comment",
        "Delete comment",
      ]);
    }
    for (const body of ["do agente da ana", "da ana"]) {
      expect(await actions(body)).toEqual(["Copy link"]);
    }
  });

  // NOTE: Codex r90 on #438.
  test("a comment of mine still waiting to be sent offers no Edit, Delete, Copy link nor reaction", async () => {
    show([comment("offline-k1", ME, null, "na fila")]);
    // NOTE: nor Copy link: its id is not one the server gives it (Codex r94 on #438), nor a reaction,
    // which would be sent under that id (Codex r102 on #438).
    const item = await itemOf("na fila");
    expect(item.queryByRole("button", { name: "Comment actions" })).toBeNull();
    expect(item.queryByRole("button", { name: /React|Reagir/ })).toBeNull();
  });

  // NOTE: the verifier on #356 saw only Copy link on a project comment of the reader's own; a project's
  // thread offers Edit and Delete on the reader's comments as a task's does.
  test("a project's thread offers Edit and Delete on my own comment and my agent's, only Copy link on another's", async () => {
    show(
      [
        comment("1", ME, null, "meu no projeto"),
        comment("2", MY_AGENT, ME.id, "do meu agente no projeto"),
        comment(
          "4",
          { id: "2", handle: "ana", name: "Ana", kind: "HUMAN" },
          null,
          "da ana no projeto",
        ),
      ],
      "project",
    );
    for (const body of ["meu no projeto", "do meu agente no projeto"]) {
      expect(await actions(body)).toEqual([
        "Copy link",
        "Edit comment",
        "Delete comment",
      ]);
    }
    expect(await actions("da ana no projeto")).toEqual(["Copy link"]);
  });

  test("an edit by someone other than the author names them, and the name opens their card; the author's own edit says only edited", async () => {
    show([
      comment("2", MY_AGENT, ME.id, "revisado por mim", ME),
      comment("1", ME, null, "revisado por ele mesmo", ME),
      comment("3", ME, null, "nunca editado"),
    ]);
    const mark = (await screen.findByText("revisado por mim"))
      .closest("li")
      ?.querySelector("[data-edited]");
    if (!(mark instanceof HTMLElement)) throw new Error("no edited mark");
    expect(mark.textContent).toStartWith("(edited by Gabriel)");
    // NOTE: the editor's name opens their card, as the author's does.
    fireEvent.click(
      within(mark).getByRole("button", { name: "Gabriel: open card" }),
    );
    const card = await screen.findByRole("dialog");
    expect(
      within(card).getByRole("link", { name: "View tasks" }),
    ).toHaveAttribute("href", "/pessoas/gabriel");
    const byAuthor = await itemOf("revisado por ele mesmo");
    expect(byAuthor.getByText("(edited)")).toBeInTheDocument();
    expect(byAuthor.queryByText(/edited by/)).toBeNull();
    const never = await itemOf("nunca editado");
    expect(never.queryByText(/edited/)).toBeNull();
  });
});

// NOTE: #400. A comment posted on a project, its comments closed and opened again before the post
// answered: the thread opened again shows it as soon as the post answers, with its reread still out.
describe("ProjectComments: a comment posted before the thread was opened again", () => {
  test("shows on the thread opened again as soon as the post answers, before the reread", async () => {
    let comments: unknown[] = [];
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/projects/:id/comments": async () => {
        if (held) await released;
        return {
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        };
      },
      "POST /api/v1/projects/:id/comments": async (call) => {
        const made = {
          ...comment("10", ME, null, (call.body as { body: string }).body),
          entityType: "PROJECT",
          entityId: "3",
        };
        await answered;
        comments = [made];
        held = true;
        return made;
      },
    });
    restore = api.restore;
    const tree = (open: boolean) => (
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                {open ? <ProjectComments projectId="3" /> : null}
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    );
    const { rerender } = render(tree(true));
    const composer = await screen.findByRole("textbox", {
      name: /New comment/,
    });
    fireEvent.change(composer, { target: { value: "No projeto" } });
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/ }));
    rerender(tree(false));
    rerender(tree(true));
    await screen.findByText(/No comments yet/);
    await act(async () => answer());
    expect(await screen.findByText("No projeto")).toBeInTheDocument();
    await act(async () => release());
    await waitFor(() =>
      expect(screen.getAllByText("No projeto")).toHaveLength(1),
    );
  });
});

// NOTE: Codex r55 on #438. Offline, the queue answers a project's thread with only what it holds.
describe("ProjectComments: a partial answer from the write queue", () => {
  test("adds to the thread on screen instead of replacing its history", async () => {
    const old = {
      ...comment("1", MY_AGENT, ME.id, "Antigo"),
      entityType: "PROJECT",
      entityId: "3",
    };
    const queued = {
      ...comment("tmp:k1", ME, null, "Na fila"),
      entityType: "PROJECT",
      entityId: "3",
    };
    let partial = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/projects/:id/comments": () =>
        partial
          ? new Response(
              JSON.stringify({
                data: [queued],
                total: 1,
                limit: 200,
                offset: 0,
              }),
              {
                headers: {
                  "content-type": "application/json",
                  "X-Offline-Cached-At": new Date().toISOString(),
                  "X-Offline-Partial": "1",
                },
              },
            )
          : { data: [old], total: 1, limit: 200, offset: 0 },
    });
    restore = api.restore;
    const tree = (
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <ProjectComments projectId="3" />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    );
    render(tree);
    expect(await screen.findByText("Antigo")).toBeInTheDocument();
    partial = true;
    const queue = await import("@/client/lib/offlineQueue");
    await act(async () => {
      queue.tellCommentReplayedForTests({ type: "PROJECT", id: "3" });
    });
    expect(await screen.findByText("Na fila")).toBeInTheDocument();
    expect(screen.getByText("Antigo")).toBeInTheDocument();
    // NOTE: Codex r56 on #438. The person drops it once refused: it leaves the thread loaded.
    const posted = await import("@/client/lib/postedComments");
    act(() => posted.forgetPostedComment(queued.id));
    await waitFor(() =>
      expect(screen.queryByText("Na fila")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Antigo")).toBeInTheDocument();
  });
});

// NOTE: Codex r57 on #438. A comment the queue sent is the server's in a thread that loaded it.
describe("ProjectComments: a queued comment a thread loaded, once sent", () => {
  test("shows once, as the server's", async () => {
    const old = {
      ...comment("1", MY_AGENT, ME.id, "Antigo"),
      entityType: "PROJECT",
      entityId: "3",
    };
    const queued = {
      ...comment("tmp:k1", ME, null, "Na fila"),
      entityType: "PROJECT",
      entityId: "3",
    };
    let partial = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/projects/:id/comments": () =>
        partial
          ? new Response(
              JSON.stringify({
                data: [queued],
                total: 1,
                limit: 200,
                offset: 0,
              }),
              {
                headers: {
                  "content-type": "application/json",
                  "X-Offline-Cached-At": new Date().toISOString(),
                  "X-Offline-Partial": "1",
                },
              },
            )
          : { data: [old], total: 1, limit: 200, offset: 0 },
    });
    restore = api.restore;
    const tree = (
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <ProjectComments projectId="3" />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    );
    render(tree);
    expect(await screen.findByText("Antigo")).toBeInTheDocument();
    partial = true;
    const queue = await import("@/client/lib/offlineQueue");
    await act(async () => {
      queue.tellCommentReplayedForTests({ type: "PROJECT", id: "3" });
    });
    expect(await screen.findByText("Na fila")).toBeInTheDocument();
    expect(screen.getByText("Antigo")).toBeInTheDocument();
    const posted = await import("@/client/lib/postedComments");
    // NOTE: posted here, so the thread also holds it as this tab's own.
    act(() =>
      posted.keepPosted(
        posted.threadKey({ type: "PROJECT", id: "3" }),
        { comment: queued as never, at: 1 },
        posted.postedSession(),
      ),
    );
    act(() =>
      posted.replacePostedComment(queued.id, { ...queued, id: "9" } as never),
    );
    await waitFor(() => expect(screen.getAllByText("Na fila")).toHaveLength(1));
    posted.clearPostedComments();
  });
});

// NOTE: Codex r2 on #403. The thread opened again has not read its list yet when the post answers.
describe("ProjectComments: a comment posted before the thread opened again read its list", () => {
  test("shows as soon as the post answers, with the first read still out", async () => {
    let comments: unknown[] = [];
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/projects/:id/comments": async () => {
        if (held) await released;
        return {
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        };
      },
      "POST /api/v1/projects/:id/comments": async (call) => {
        const made = {
          ...comment("10", ME, null, (call.body as { body: string }).body),
          entityType: "PROJECT",
          entityId: "3",
        };
        await answered;
        comments = [made];
        return made;
      },
    });
    restore = api.restore;
    const tree = (open: boolean) => (
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                {open ? <ProjectComments projectId="3" /> : null}
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    );
    const { rerender } = render(tree(true));
    const composer = await screen.findByRole("textbox", {
      name: /New comment/,
    });
    fireEvent.change(composer, { target: { value: "No projeto" } });
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/ }));
    rerender(tree(false));
    held = true;
    rerender(tree(true));
    await screen.findByText("Loading...");
    await act(async () => answer());
    expect(await screen.findByText("No projeto")).toBeInTheDocument();
    await act(async () => release());
    await waitFor(() =>
      expect(screen.getAllByText("No projeto")).toHaveLength(1),
    );
  });
});

// NOTE: Codex r5 and r6 on #403. A post of a session that ended (signing out, another account) and
// answers after keeps nothing for the next one.
describe("ProjectComments: a comment posted by a session that ended", () => {
  test("is not shown before the next read when its post answers after", async () => {
    let comments: unknown[] = [];
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/projects/:id/comments": async () => {
        if (held) await released;
        return {
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        };
      },
      "POST /api/v1/projects/:id/comments": async (call) => {
        const made = {
          ...comment("10", ME, null, (call.body as { body: string }).body),
          entityType: "PROJECT",
          entityId: "3",
        };
        await answered;
        comments = [made];
        return made;
      },
    });
    restore = api.restore;
    const tree = (open: boolean) => (
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                {open ? <ProjectComments projectId="3" /> : null}
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    );
    const { rerender } = render(tree(true));
    const composer = await screen.findByRole("textbox", {
      name: /New comment/,
    });
    fireEvent.change(composer, { target: { value: "No projeto" } });
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/ }));
    rerender(tree(false));
    act(() => clearPostedComments());
    held = true;
    rerender(tree(true));
    await screen.findByText("Loading...");
    await act(async () => answer());
    expect(screen.queryByText("No projeto")).toBeNull();
    await act(async () => release());
  });
});

// NOTE: Codex r3 on #403. The first read of the thread opened again fails: the comment posted here
// stays, and so does the error.
describe("ProjectComments: a comment posted here and a first read that fails", () => {
  test("shows the comment and says the comments could not be read", async () => {
    let comments: unknown[] = [];
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/projects/:id/comments": async () => {
        if (held) {
          await released;
          return reply(500, { error: "boom" });
        }
        return {
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        };
      },
      "POST /api/v1/projects/:id/comments": async (call) => {
        const made = {
          ...comment("10", ME, null, (call.body as { body: string }).body),
          entityType: "PROJECT",
          entityId: "3",
        };
        await answered;
        comments = [made];
        return made;
      },
    });
    restore = api.restore;
    const tree = (open: boolean) => (
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                {open ? <ProjectComments projectId="3" /> : null}
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    );
    const { rerender } = render(tree(true));
    const composer = await screen.findByRole("textbox", {
      name: /New comment/,
    });
    fireEvent.change(composer, { target: { value: "No projeto" } });
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/ }));
    rerender(tree(false));
    held = true;
    rerender(tree(true));
    await screen.findByText("Loading...");
    await act(async () => answer());
    expect(await screen.findByText("No projeto")).toBeInTheDocument();
    await act(async () => release());
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("alert")
          .some((node) =>
            /went wrong on the server/.test(node.textContent ?? ""),
          ),
      ).toBe(true),
    );
    expect(screen.getByText("No projeto")).toBeInTheDocument();
  });
});

// NOTE: #400. A comment posted here and edited before the list's reread came back shows the edit.
describe("TaskComments: a comment posted here and edited before the reread", () => {
  test("shows the edited text, not the one posted", async () => {
    let comments: unknown[] = [];
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": async () => {
        if (held) await released;
        return {
          data: comments,
          total: comments.length,
          limit: 200,
          offset: 0,
        };
      },
      "POST /api/v1/tasks/:id/comments": (call) => {
        const made = comment(
          "10",
          ME,
          null,
          (call.body as { body: string }).body,
        );
        comments = [made];
        held = true;
        return made;
      },
      "PATCH /api/v1/comments/:id": (call) => {
        const edited = comment(
          "10",
          ME,
          null,
          (call.body as { body: string }).body,
        );
        comments = [edited];
        return edited;
      },
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <TaskComments taskId="1" />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    fireEvent.change(
      await screen.findByRole("textbox", { name: /New comment/ }),
      { target: { value: "Primeira versão" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/ }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: /New comment/ })).toHaveValue(
        "",
      ),
    );
    const trigger = (await itemOf("Primeira versão")).getByRole("button", {
      name: "Comment actions",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Edit comment" }),
      );
    });
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Edit comment" }),
      { target: { value: "Segunda versão" } },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Edit comment" }),
      ).toBeNull(),
    );
    expect(document.querySelector("li")?.textContent).toContain(
      "Segunda versão",
    );
    expect(screen.queryByText("Primeira versão")).toBeNull();
    await act(async () => release());
  });
});

// NOTE: fazer-ai/projects#384. A comment's time reads as a notification's does, relative within a week,
// with the exact time a click (a tap) away; before, it was the absolute short date ("10/out 12:00").
describe("TaskComments: a comment's time reads like a notification's", () => {
  for (const on of ["task", "project"] as const) {
    test(`a ${on} comment of three hours ago says so, and a click shows the exact time`, async () => {
      const recent = {
        ...comment("1", ME, null, `há pouco no ${on}`),
        createdAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
      };
      show([recent], on);
      const item = await itemOf(`há pouco no ${on}`);
      const time = item.getByText("3 hours ago");
      expect(time.tagName).toBe("TIME");
      expect(time.closest("a")).toBeNull();
      await act(async () => {
        fireEvent.click(time.closest("button") as HTMLElement);
      });
      expect(
        await screen.findByRole("dialog", { name: "Exact time" }),
      ).toBeInTheDocument();
    });
  }
});

// NOTE: Codex r13 on #437. An edit saved here, then a reread that found no connection and answered
// with the older copy of the thread: the comment keeps the saved text.
describe("TaskComments: an edit saved before a reread answered by the copy", () => {
  test("keeps the saved text over the copy's", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const { LIVE_DEBOUNCE_MS } = await import(
      "@/client/contexts/TasksLiveContext"
    );
    const before = comment("10", ME, null, "Antes");
    let fromCopy = false;
    let live: unknown = before;
    const page = (data: unknown[]) => ({
      data,
      total: data.length,
      limit: 200,
      offset: 0,
    });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": () =>
        fromCopy
          ? new Response(JSON.stringify(page([before])), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
              },
            })
          : page([live]),
      "PATCH /api/v1/comments/:id": (call) => {
        live = comment(
          "10",
          ME,
          null,
          (call.body as { body: string }).body,
          ME,
        );
        fromCopy = true;
        return live;
      },
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <TaskComments taskId="1" />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const trigger = (await itemOf("Antes")).getByRole("button", {
      name: "Comment actions",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Edit comment" }),
      );
    });
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Edit comment" }),
      { target: { value: "Depois" } },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Edit comment" }),
      ).toBeNull(),
    );
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(
      api.calls.filter((c) => c.method === "GET" && /comments/.test(c.path))
        .length,
    ).toBeGreaterThan(1);
    expect(document.querySelector("li")?.textContent).toContain("Depois");
  });
});

// NOTE: Codex r29 on #437. An edit whose answer lands after the thread was mounted again from the
// copy: the confirmed edit stands over the older comment on screen at the next reread.
describe("TaskComments: an edit confirmed after the thread was mounted again from the copy", () => {
  test("shows the saved text at the next reread", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const { LIVE_DEBOUNCE_MS } = await import(
      "@/client/contexts/TasksLiveContext"
    );
    const before = comment("10", ME, null, "Antes");
    let fromCopy = false;
    let release: (value: unknown) => void = () => {};
    const page = (data: unknown[]) => ({
      data,
      total: data.length,
      limit: 200,
      offset: 0,
    });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": () =>
        fromCopy
          ? new Response(JSON.stringify(page([before])), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
              },
            })
          : page([before]),
      "PATCH /api/v1/comments/:id": (call) => {
        fromCopy = true;
        const saved = comment(
          "10",
          ME,
          null,
          (call.body as { body: string }).body,
          ME,
        );
        return new Promise((resolve) => {
          release = () => resolve(saved);
        });
      },
    });
    restore = api.restore;
    const show = () =>
      render(
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{
                me: {
                  user: { id: ME.id, handle: ME.handle, timezone: TZ },
                } as never,
                timezone: TZ,
                refresh: async () => {},
              }}
            >
              <TasksLiveProvider enabled socket={null}>
                <MemoryRouter>
                  <TaskComments taskId="1" />
                </MemoryRouter>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>,
      );
    show();
    const trigger = (await itemOf("Antes")).getByRole("button", {
      name: "Comment actions",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Edit comment" }),
      );
    });
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Edit comment" }),
      { target: { value: "Depois" } },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.calls.some((c) => c.method === "PATCH")).toBe(true),
    );
    cleanup();
    show();
    expect(await screen.findByText("Antes")).toBeInTheDocument();
    await act(async () => {
      release(undefined);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    await waitFor(() =>
      expect(document.querySelector("li")?.textContent).toContain("Depois"),
    );
  });
});

// NOTE: Codex r59 on #437. A reaction the server confirmed, then a reread answered by the older copy:
// the reaction stays, though it leaves `editedAt` as it was.
describe("TaskComments: a reaction confirmed before a reread answered by the copy", () => {
  test("keeps the reaction", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const { LIVE_DEBOUNCE_MS } = await import(
      "@/client/contexts/TasksLiveContext"
    );
    const ANA = { id: "2", handle: "ana", name: "Ana", kind: "HUMAN" };
    const before = {
      ...comment("10", ANA, null, "Olha"),
      reactions: [{ emoji: "👍", count: 1, users: [ANA] }],
    };
    let fromCopy = false;
    const page = (data: unknown[]) => ({
      data,
      total: data.length,
      limit: 200,
      offset: 0,
    });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": () =>
        fromCopy
          ? new Response(JSON.stringify(page([before])), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
              },
            })
          : page([before]),
      "POST /api/v1/comments/:id/reactions": () => {
        fromCopy = true;
        return {
          ...before,
          reactions: [{ emoji: "👍", count: 2, users: [ANA, ME] }],
        };
      },
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <TaskComments taskId="1" />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const chip = await screen.findByRole("button", { name: /^👍 1/ });
    act(() => {
      fireEvent.click(chip);
    });
    await screen.findByRole("button", { name: /^👍 2/ });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(
      api.calls.filter((c) => c.method === "GET" && /comments/.test(c.path))
        .length,
    ).toBeGreaterThan(1);
    expect(screen.getByRole("button", { name: /^👍 2/ })).toBeInTheDocument();
  });
});

// NOTE: Codex r60 on #437. A reaction confirmed, then a read from the server with a newer list (someone
// else reacted), then a reread from a copy holding that newer list: the newer list stays.
describe("TaskComments: a reaction settled by a read from the server", () => {
  test("does not take back a newer list a later copy holds", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const { LIVE_DEBOUNCE_MS } = await import(
      "@/client/contexts/TasksLiveContext"
    );
    const ANA = { id: "2", handle: "ana", name: "Ana", kind: "HUMAN" };
    const BIA = { id: "3", handle: "bia", name: "Bia", kind: "HUMAN" };
    const base = comment("10", ANA, null, "Olha");
    const one = {
      ...base,
      reactions: [{ emoji: "👍", count: 1, users: [ANA] }],
    };
    const three = {
      ...base,
      reactions: [{ emoji: "👍", count: 3, users: [ANA, ME, BIA] }],
    };
    let mode: "first" | "server" | "copy" = "first";
    const page = (data: unknown[]) => ({
      data,
      total: data.length,
      limit: 200,
      offset: 0,
    });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": () =>
        mode === "copy"
          ? new Response(JSON.stringify(page([three])), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
              },
            })
          : page([mode === "first" ? one : three]),
      "POST /api/v1/comments/:id/reactions": () => {
        mode = "server";
        return {
          ...base,
          reactions: [{ emoji: "👍", count: 2, users: [ANA, ME] }],
        };
      },
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <TaskComments taskId="1" />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    const chip = await screen.findByRole("button", { name: /^👍 1/ });
    act(() => {
      fireEvent.click(chip);
    });
    await screen.findByRole("button", { name: /^👍 3/ });
    mode = "copy";
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(screen.getByRole("button", { name: /^👍 3/ })).toBeInTheDocument();
  });
});

// NOTE: Codex r61 on #437. A reaction confirmed on an older page, then that page loaded again from the
// server with a newer list, then the thread opened from the copy: the newer list stays.
describe("TaskComments: a reaction settled by an older page read from the server", () => {
  test("does not take back the newer list in the copy", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const ANA = { id: "2", handle: "ana", name: "Ana", kind: "HUMAN" };
    const BIA = { id: "3", handle: "bia", name: "Bia", kind: "HUMAN" };
    const olha = comment("10", ANA, null, "Olha");
    const fica = comment("11", ANA, null, "Fica");
    let olhaNow = {
      ...olha,
      reactions: [{ emoji: "👍", count: 1, users: [ANA] }],
    };
    let fromCopy = false;
    const answerWith = (body: unknown) =>
      fromCopy
        ? new Response(JSON.stringify(body), {
            headers: {
              "content-type": "application/json",
              [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
            },
          })
        : body;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        const limit = Number(call.query.get("limit") ?? 200);
        if (offset === 0)
          return answerWith({
            data: [olhaNow],
            total: 201,
            limit: 1,
            offset: 0,
          });
        if (offset === 1 && limit !== 1)
          return answerWith({
            data: [fica],
            total: 201,
            limit: 200,
            offset: 1,
          });
        return answerWith({ data: [], total: 201, limit: 200, offset });
      },
      "POST /api/v1/comments/:id/reactions": () => ({
        ...olha,
        reactions: [{ emoji: "👍", count: 2, users: [ANA, ME] }],
      }),
    });
    restore = api.restore;
    const show = () =>
      render(
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{
                me: {
                  user: { id: ME.id, handle: ME.handle, timezone: TZ },
                } as never,
                timezone: TZ,
                refresh: async () => {},
              }}
            >
              <TasksLiveProvider enabled socket={null}>
                <MemoryRouter>
                  <TaskComments taskId="1" />
                </MemoryRouter>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>,
      );
    const loadOlder = async () => {
      expect(await screen.findByText("Fica")).toBeInTheDocument();
      fireEvent.click(
        await screen.findByRole("button", { name: "Load older comments" }),
      );
      await screen.findByText("Olha");
    };
    show();
    await loadOlder();
    const chip = await screen.findByRole("button", { name: /^👍 1/ });
    act(() => {
      fireEvent.click(chip);
    });
    await screen.findByRole("button", { name: /^👍 2/ });
    olhaNow = {
      ...olha,
      reactions: [{ emoji: "👍", count: 3, users: [ANA, ME, BIA] }],
    };
    cleanup();
    show();
    await loadOlder();
    await screen.findByRole("button", { name: /^👍 3/ });
    cleanup();
    fromCopy = true;
    show();
    await loadOlder();
    expect(
      await screen.findByRole("button", { name: /^👍 3/ }),
    ).toBeInTheDocument();
  });
});

// NOTE: Codex r62 on #437. Offline, the copy holds the thread only as the pages it opened with
// (`limit=200`): Load older reads a whole page and cuts it, so those pages answer it.
describe("TaskComments: Load older offline, from the pages the thread opened with", () => {
  test("shows the older comments", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const older = comment("10", ME, null, "Antigo");
    const newer = comment("11", ME, null, "Recente");
    const copy = (body: unknown) =>
      new Response(JSON.stringify(body), {
        headers: {
          "content-type": "application/json",
          [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
        },
      });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": (call) => {
        if (call.query.get("limit") !== "200")
          throw new TypeError("Failed to fetch");
        const offset = Number(call.query.get("offset") ?? 0);
        if (offset === 0)
          return copy({
            data: [older, newer],
            total: 201,
            limit: 200,
            offset: 0,
          });
        return copy({ data: [newer], total: 201, limit: 200, offset: 1 });
      },
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <TaskComments taskId="1" />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    expect(await screen.findByText("Recente")).toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole("button", { name: "Load older comments" }),
    );
    expect(await screen.findByText("Antigo")).toBeInTheDocument();
    expect(screen.getAllByText("Recente")).toHaveLength(1);
  });
});

// NOTE: Codex r24 on #437. A delete the server confirmed, then a reread answered by the older copy of
// the thread: the deleted comment does not come back.
describe("TaskComments: a delete confirmed before a reread answered by the copy", () => {
  test("keeps the deleted comment out", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const gone = comment("10", ME, null, "Apagado");
    const stays = comment("11", ME, null, "Fica");
    let fromCopy = false;
    const page = (data: unknown[]) => ({
      data,
      total: data.length,
      limit: 200,
      offset: 0,
    });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": () =>
        fromCopy
          ? new Response(JSON.stringify(page([gone, stays])), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
              },
            })
          : page([gone, stays]),
      "DELETE /api/v1/comments/:id": () => {
        fromCopy = true;
        return { ok: true };
      },
    });
    restore = api.restore;
    const show = () =>
      render(
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{
                me: {
                  user: { id: ME.id, handle: ME.handle, timezone: TZ },
                } as never,
                timezone: TZ,
                refresh: async () => {},
              }}
            >
              <TasksLiveProvider enabled socket={null}>
                <MemoryRouter>
                  <TaskComments taskId="1" />
                </MemoryRouter>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>,
      );
    show();
    const trigger = (await itemOf("Apagado")).getByRole("button", {
      name: "Comment actions",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Delete comment" }),
      );
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        api.calls.filter((c) => c.method === "GET" && /comments/.test(c.path))
          .length,
      ).toBeGreaterThan(1),
    );
    await waitFor(() => expect(screen.queryByText("Apagado")).toBeNull());
    expect(screen.getByText("Fica")).toBeInTheDocument();
    // NOTE: Codex r25 on #437. The panel switching tabs mounts the thread again, which reads the
    // copy: the deleted comment still stays out.
    cleanup();
    show();
    expect(await screen.findByText("Fica")).toBeInTheDocument();
    expect(screen.queryByText("Apagado")).toBeNull();
  });
});

// NOTE: Codex r56 on #437.
describe("TaskComments: a delete confirmed, then the person changes", () => {
  test("the next person's thread is not filtered by it", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const gone = comment("10", ME, null, "Apagado");
    const stays = comment("11", ME, null, "Fica");
    let fromCopy = false;
    const page = (data: unknown[]) => ({
      data,
      total: data.length,
      limit: 200,
      offset: 0,
    });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": () =>
        fromCopy
          ? new Response(JSON.stringify(page([gone, stays])), {
              headers: {
                "content-type": "application/json",
                [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
              },
            })
          : page([gone, stays]),
      "DELETE /api/v1/comments/:id": () => {
        fromCopy = true;
        return { ok: true };
      },
    });
    restore = api.restore;
    const show = () =>
      render(
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{
                me: {
                  user: { id: ME.id, handle: ME.handle, timezone: TZ },
                } as never,
                timezone: TZ,
                refresh: async () => {},
              }}
            >
              <TasksLiveProvider enabled socket={null}>
                <MemoryRouter>
                  <TaskComments taskId="1" />
                </MemoryRouter>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>,
      );
    show();
    const trigger = (await itemOf("Apagado")).getByRole("button", {
      name: "Comment actions",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Delete comment" }),
      );
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(
        api.calls.filter((c) => c.method === "GET" && /comments/.test(c.path))
          .length,
      ).toBeGreaterThan(1),
    );
    await waitFor(() => expect(screen.queryByText("Apagado")).toBeNull());
    expect(screen.getByText("Fica")).toBeInTheDocument();
    // NOTE: the person changes; what this person confirmed goes with them (Codex r56 on #437).
    cleanup();
    const { clearPostedComments } = await import("@/client/lib/postedComments");
    clearPostedComments();
    show();
    expect(await screen.findByText("Apagado")).toBeInTheDocument();
  });
});

// NOTE: Codex r27 on #437. A delete the server confirmed, then the thread mounted again from the copy
// with the deleted comment on an older page: `Load older` does not bring it back.
describe("TaskComments: an older page from the copy after a confirmed delete", () => {
  test("keeps the deleted comment out", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const gone = comment("10", ME, null, "Apagado");
    const stays = comment("11", ME, null, "Fica");
    let fromCopy = false;
    const copy = (body: unknown) =>
      new Response(JSON.stringify(body), {
        headers: {
          "content-type": "application/json",
          [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
        },
      });
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": (call) => {
        if (!fromCopy)
          return { data: [gone, stays], total: 2, limit: 200, offset: 0 };
        const offset = Number(call.query.get("offset") ?? 0);
        if (offset === 0)
          return copy({ data: [gone], total: 201, limit: 1, offset: 0 });
        if (offset === 1)
          return copy({ data: [stays], total: 201, limit: 200, offset: 1 });
        return copy({ data: [], total: 201, limit: 200, offset });
      },
      "DELETE /api/v1/comments/:id": () => {
        fromCopy = true;
        return { ok: true };
      },
    });
    restore = api.restore;
    const show = () =>
      render(
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{
                me: {
                  user: { id: ME.id, handle: ME.handle, timezone: TZ },
                } as never,
                timezone: TZ,
                refresh: async () => {},
              }}
            >
              <TasksLiveProvider enabled socket={null}>
                <MemoryRouter>
                  <TaskComments taskId="1" />
                </MemoryRouter>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>,
      );
    show();
    const trigger = (await itemOf("Apagado")).getByRole("button", {
      name: "Comment actions",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Delete comment" }),
      );
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("Apagado")).toBeNull());
    cleanup();
    show();
    expect(await screen.findByText("Fica")).toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole("button", { name: "Load older comments" }),
    );
    await waitFor(() =>
      expect(
        api.calls.some(
          (c) =>
            c.method === "GET" &&
            /comments/.test(c.path) &&
            c.query.get("offset") === "0" &&
            c.query.get("limit") === "200",
        ),
      ).toBe(true),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByText("Apagado")).toBeNull();
    expect(screen.getByText("Fica")).toBeInTheDocument();
  });
});

// NOTE: Codex r26 on #437. A comment posted here, never in a read since (every reread came from the
// copy), then deleted: it does not stay on screen from the comments posted here.
describe("TaskComments: a comment posted here and deleted while the reads come from the copy", () => {
  test("goes away", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const copy = () =>
      new Response(
        JSON.stringify({ data: [], total: 0, limit: 200, offset: 0 }),
        {
          headers: {
            "content-type": "application/json",
            [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
          },
        },
      );
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": () => copy(),
      "POST /api/v1/tasks/:id/comments": (call) =>
        comment("10", ME, null, (call.body as { body: string }).body),
      "DELETE /api/v1/comments/:id": () => ({ ok: true }),
    });
    restore = api.restore;
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <TaskComments taskId="5" />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    fireEvent.change(
      await screen.findByRole("textbox", { name: /New comment/ }),
      { target: { value: "Postado aqui" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /^Comment$/ }));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: /New comment/ })).toHaveValue(
        "",
      ),
    );
    const trigger = (await itemOf("Postado aqui")).getByRole("button", {
      name: "Comment actions",
    });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    act(() => {
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: "Delete comment" }),
      );
    });
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("Postado aqui")).toBeNull());
  });
});

// NOTE: Codex r15 on #437. A link to a comment the offline copy of the thread does not hold is not
// a comment removed: the server was not asked.
describe("TaskComments: a comment link resolved against the offline copy", () => {
  test("a comment the copy does not hold is unknown, not removed", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({}),
      "GET /api/v1/tasks/:id/comments": () =>
        new Response(
          JSON.stringify({
            data: [comment("10", ME, null, "Antigo")],
            total: 1,
            limit: 200,
            offset: 0,
          }),
          {
            headers: {
              "content-type": "application/json",
              [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
            },
          },
        ),
    });
    restore = api.restore;
    const answers: (boolean | null)[] = [];
    render(
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{
              me: {
                user: { id: ME.id, handle: ME.handle, timezone: TZ },
              } as never,
              timezone: TZ,
              refresh: async () => {},
            }}
          >
            <TasksLiveProvider enabled socket={null}>
              <MemoryRouter>
                <TaskComments
                  taskId="1"
                  reveal={{ key: "r1", commentId: "99" } as never}
                  onRevealed={(_, found) => answers.push(found)}
                />
              </MemoryRouter>
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>,
    );
    await waitFor(() => expect(answers.length).toBeGreaterThan(0));
    expect(answers).not.toContain(false);
  });
});

// NOTE: fazer-ai/projects#454. Ticking a box rewrites the comment, so only who may edit it ticks;
// everyone else sees the boxes read-only.
describe("TaskComments: task list boxes", () => {
  test("the boxes of my own and my agent's comments tick; another person's are disabled", async () => {
    const mine = comment("1", ME, null, "- [ ] ligar");
    const api = show(
      [
        mine,
        comment("2", MY_AGENT, ME.id, "- [ ] rodar"),
        comment(
          "3",
          { id: "2", handle: "ana", name: "Ana", kind: "HUMAN" },
          null,
          "- [ ] da ana",
        ),
      ],
      "task",
      {
        "POST /api/v1/comments/:id/checkbox": () => ({
          ...mine,
          body: "- [x] ligar",
          editedAt: "2026-10-16T12:00:00.000Z",
        }),
      },
    );
    const others = await screen.findByRole("checkbox", { name: "da ana" });
    expect(others).toBeDisabled();
    fireEvent.click(others);
    expect(screen.getByRole("checkbox", { name: "rodar" })).toBeEnabled();
    const box = screen.getByRole("checkbox", { name: "ligar" });
    expect(box).toBeEnabled();
    fireEvent.click(box);
    expect(screen.getByRole("checkbox", { name: "ligar" })).toBeChecked();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.path).toBe("/api/v1/comments/1/checkbox");
    expect(api.writes()[0]?.body).toEqual({
      index: 0,
      checked: false,
      text: "ligar",
    });
  });

  // NOTE: fazer-ai/projects#528. The edit's own Cancel asks like every other exit.
  test("Cancel on a changed comment edit asks first, and Discard keeps the comment as it was", async () => {
    const api = show([comment("1", ME, null, "nota")]);
    const startEdit = async () => {
      const trigger = await screen.findByRole("button", {
        name: "Comment actions",
      });
      act(() => {
        fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
        fireEvent.click(trigger);
      });
      fireEvent.click(
        within(await screen.findByRole("menu")).getByRole("menuitem", {
          name: "Edit comment",
        }),
      );
      return screen.findByRole("textbox", { name: "Edit comment" });
    };
    fireEvent.change(await startEdit(), { target: { value: "nota nova" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard changes?")).toBeNull(),
    );
    expect(screen.getByRole("textbox", { name: "Edit comment" })).toHaveValue(
      "nota nova",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Edit comment" }),
      ).toBeNull(),
    );
    expect(screen.getByText("nota")).toBeInTheDocument();
    await startEdit();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Edit comment" })).toBeNull();
    expect(api.writes()).toHaveLength(0);
  });

  const mine = comment("1", ME, null, "- [ ] ligar\n\nnota");
  for (const [how, tick] of [
    [
      "lands",
      () => ({
        ...mine,
        updatedAt: "2026-10-16T12:00:00.000Z",
        body: "- [x] ligar\n\nnota",
      }),
    ],
    ["loses its answer", () => reply(500, { error: "sem resposta" })],
  ] as const) {
    test(`after a tick ${how}, an edit retried with the body of a failed one gets a fresh key`, async () => {
      let patches = 0;
      const api = show([mine], "task", {
        "PATCH /api/v1/comments/:id": (call) => {
          patches += 1;
          return patches === 1
            ? reply(500, { error: "falhou" })
            : {
                ...mine,
                updatedAt: "2026-10-16T12:00:00.000Z",
                body: (call.body as { body: string }).body,
              };
        },
        "POST /api/v1/comments/:id/checkbox": tick,
      });
      const edit = async () => {
        const trigger = screen.getByRole("button", { name: "Comment actions" });
        act(() => {
          fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
          fireEvent.click(trigger);
        });
        fireEvent.click(
          within(await screen.findByRole("menu")).getByRole("menuitem", {
            name: "Edit comment",
          }),
        );
        const box = await screen.findByRole("textbox", {
          name: "Edit comment",
        });
        fireEvent.change(box, { target: { value: "outra nota" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      };
      await screen.findByRole("checkbox", { name: "ligar" });
      await edit();
      await waitFor(() => expect(patches).toBe(1));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "ligar" }));
      await waitFor(() =>
        expect(
          api.writes().filter((call) => call.path.endsWith("/checkbox")),
        ).toHaveLength(1),
      );
      await act(async () => {});
      await edit();
      await waitFor(() => expect(patches).toBe(2));
      const keys = api
        .writes()
        .filter((call) => call.method === "PATCH")
        .map((call) => call.headers["idempotency-key"]);
      expect(keys[1]).toBeTruthy();
      expect(keys[1]).not.toBe(keys[0]);
    });
  }

  const menuItems = async () => {
    const trigger = screen.getByRole("button", { name: "Comment actions" });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    const menu = await screen.findByRole("menu");
    return within(menu)
      .getAllByRole("menuitem")
      .map((node) => node.textContent);
  };
  const openEdit = async () => {
    const trigger = screen.getByRole("button", { name: "Comment actions" });
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    fireEvent.click(
      within(await screen.findByRole("menu")).getByRole("menuitem", {
        name: "Edit comment",
      }),
    );
    return screen.findByRole("textbox", { name: "Edit comment" });
  };

  // NOTE: Codex r1, r5 and r6 on #459. The comments tab unmounts on a switch to Links or Activity
  // while a tick is still queued; back on it, the comment still shows the tick, Edit is not offered
  // until it lands, and then starts from the body the answer carried, even before the reread.
  test("a tick on the wire survives the comments remounting; Edit waits for it and starts from its answer", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mine = comment("1", ME, null, "- [ ] ligar");
    const routes = {
      "POST /api/v1/comments/:id/checkbox": async () => {
        await held;
        return {
          ...mine,
          updatedAt: "2026-10-16T12:00:00.000Z",
          body: "- [x] ligar",
        };
      },
    };
    show([mine], "task", routes);
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    cleanup();
    show([mine], "task", routes);
    expect(
      await screen.findByRole("checkbox", { name: "ligar" }),
    ).toBeChecked();
    expect(await menuItems()).not.toContain("Edit comment");
    act(() => {
      fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await act(async () => release());
    expect(await openEdit()).toHaveValue("- [x] ligar");
  });

  // NOTE: Codex r10 on #459. The order of a comment's ticks outlives the thread remounting: a tick
  // clicked after the remount waits for the one still on the wire.
  test("a tick clicked after the thread remounts waits for the one still on the wire", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent: unknown[] = [];
    const mine = comment("1", ME, null, "- [ ] ligar");
    const routes = {
      "POST /api/v1/comments/:id/checkbox": async (call: { body: unknown }) => {
        sent.push(call.body);
        if (sent.length === 1) {
          await held;
          return {
            ...mine,
            updatedAt: "2026-10-16T12:00:00.000Z",
            body: "- [x] ligar",
          };
        }
        return mine;
      },
    };
    show([mine], "task", routes);
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    cleanup();
    show([mine], "task", routes);
    const box = await screen.findByRole("checkbox", { name: "ligar" });
    expect(box).toBeChecked();
    fireEvent.click(box);
    await act(async () => {});
    expect(sent).toHaveLength(1);
    await act(async () => release());
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ index: 0, checked: true, text: "ligar" });
  });

  // NOTE: Codex r13 on #459. A tick's answer that arrives after a reread brought someone else's newer
  // edit of the comment does not take its place.
  test("a tick's late answer does not replace a newer read of the comment", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const a = comment("1", ME, null, "- [ ] ligar");
    const b = comment("2", ME, null, "- [ ] outro");
    const list = [a, b];
    let reads = 0;
    let remoteRead = false;
    show(list, "task", {
      // NOTE: the first read is the thread, the one after B's tick brings A's remote edit, and every
      // read after hangs: only the guard can keep the remote edit on screen.
      "GET /api/v1/tasks/:id/comments": () => {
        reads += 1;
        if (reads > 1 && remoteRead) return new Promise(() => {});
        if (reads > 1) remoteRead = true;
        return { data: list, total: list.length, limit: 200, offset: 0 };
      },
      "POST /api/v1/comments/:id/checkbox": async (call: { path: string }) => {
        if (call.path.includes("/comments/1/")) {
          await held;
          return {
            ...a,
            body: "- [x] ligar",
            updatedAt: "2026-10-16T12:01:00.000Z",
          };
        }
        return {
          ...b,
          body: "- [x] outro",
          updatedAt: "2026-10-16T12:01:00.000Z",
        };
      },
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    list[0] = {
      ...a,
      body: "- [x] ligar\n\nnota remota",
      updatedAt: "2026-10-16T12:05:00.000Z",
    };
    fireEvent.click(screen.getByRole("checkbox", { name: "outro" }));
    await waitFor(() => expect(remoteRead).toBe(true));
    await act(async () => release());
    await act(async () => {});
    expect(screen.getByText("nota remota")).toBeInTheDocument();
  });

  // NOTE: Codex r6 on #459. One tick refused while a later one lands: what shows, and what Edit
  // starts from, is the later answer, not a body with both put back.
  test("a refused tick with a later one landing shows the later answer", async () => {
    let calls = 0;
    const mine = comment("1", ME, null, "- [ ] um\n- [ ] dois");
    show([mine], "task", {
      "POST /api/v1/comments/:id/checkbox": () => {
        calls += 1;
        return calls === 1
          ? reply(409, { error: "That checklist item changed" })
          : {
              ...mine,
              updatedAt: "2026-10-16T12:00:00.000Z",
              body: "- [ ] um\n- [x] dois",
            };
      },
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "um" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "dois" }));
    await waitFor(() => expect(calls).toBe(2));
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "dois" })).toBeChecked(),
    );
    expect(screen.getByRole("checkbox", { name: "um" })).not.toBeChecked();
    expect(await openEdit()).toHaveValue("- [ ] um\n- [x] dois");
  });

  // NOTE: Codex r8 on #459. A box refused because someone else already ticked it shows what the
  // refusal carried at once, and Edit starts from it, before any reread.
  test("a refusal that carries the comment as it is now shows it at once, and Edit starts from it", async () => {
    const mine = comment("1", ME, null, "- [ ] ligar");
    show([mine], "task", {
      "POST /api/v1/comments/:id/checkbox": () =>
        reply(409, {
          error: "That checklist item changed",
          current: {
            ...mine,
            updatedAt: "2026-10-16T12:00:00.000Z",
            body: "- [x] ligar\n\nfeito por outro",
          },
        }),
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    expect(
      await screen.findByText("That checklist item changed"),
    ).toBeInTheDocument();
    expect(screen.getByText("feito por outro")).toBeInTheDocument();
    expect(await openEdit()).toHaveValue("- [x] ligar\n\nfeito por outro");
  });

  test("a refused tick on a comment goes back and says so", async () => {
    show([comment("1", ME, null, "- [ ] ligar")], "task", {
      "POST /api/v1/comments/:id/checkbox": () =>
        reply(409, { error: "That checklist item changed" }),
    });
    fireEvent.click(await screen.findByRole("checkbox", { name: "ligar" }));
    expect(
      await screen.findByText("That checklist item changed"),
    ).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "ligar" })).not.toBeChecked();
  });
});

// NOTE: fazer-ai/projects#1337. An empty thread is a section with a title and a line of help, not a
// loose line between the tabs and the editor.
describe("TaskComments: a thread with no comment", () => {
  test("shows a compact empty state with its title and the line that points to the editor", async () => {
    show([]);
    const title = await screen.findByText("No comments yet");
    const state = title.closest("div")?.parentElement;
    if (!state) throw new Error("the empty state has no block");
    expect(
      within(state).getByText("Write the first one in the field below."),
    ).toBeInTheDocument();
    expect(state.querySelector("svg")).not.toBeNull();
    // NOTE: the compact one: the page-level padding is too tall between the tabs and the editor.
    expect(state.className.split(" ")).toContain("py-8");
  });
});
