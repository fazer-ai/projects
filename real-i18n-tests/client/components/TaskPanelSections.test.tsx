/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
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
import { type ReactNode, useRef, useState } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { Modal, type ModalController } from "@/client/components/Modal";
import { ToastProvider } from "@/client/components/Toast";
import { TaskActivityFeed } from "@/client/components/tasks/TaskActivityFeed";
import { TaskComments } from "@/client/components/tasks/TaskComments";
import { TaskLinks } from "@/client/components/tasks/TaskLinks";
import { TaskRecurrence } from "@/client/components/tasks/TaskRecurrence";
import { TaskSearchBox } from "@/client/components/tasks/TaskSearchBox";
import { MeContext } from "@/client/contexts/MeContext";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
} from "@/client/contexts/TasksLiveContext";
import {
  patchFields,
  resetTaskMutationsForTests,
} from "@/client/lib/taskMutations";
import { taskReadSettled, taskReadStarted } from "@/client/lib/taskParts";
import type { Me, Task } from "@/client/lib/tasks";
import { deferred, installFakeApi } from "@/tests/client/utils/fakeApi";
import { holdMidday } from "@/tests/client/utils/middayClock";
import { makeTask } from "@/tests/client/utils/taskFixture";

holdMidday();

const TZ = "America/Sao_Paulo";
const ME = {
  user: {
    id: "1",
    handle: "gabriel",
    name: "Gabriel",
    email: "g@f.example",
    kind: "HUMAN",
    role: "ADMIN",
    timezone: TZ,
  },
  via: "WEB",
  scopes: ["read", "write"],
  today: "2026-09-23",
} as unknown as Me;

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
});

let location = "";
function Where() {
  const l = useLocation();
  location = l.pathname;
  return null;
}

const OPEN: ModalController<void> = {
  isOpen: true,
  payload: undefined,
  open: () => {},
  close: () => {},
};

async function show(
  ui: ReactNode,
  routes: Parameters<typeof installFakeApi>[0],
  inModal = true,
) {
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => ({
      overdue: 0,
      today: 0,
      inProgress: 0,
      upcoming: 0,
    }),
    ...routes,
  });
  restore = api.restore;
  render(
    <MemoryRouter initialEntries={["/"]}>
      <ToastProvider>
        <TooltipPrimitive.Provider>
          <MeContext.Provider
            value={{ me: ME, timezone: TZ, refresh: async () => {} }}
          >
            <TasksLiveProvider enabled socket={null}>
              {inModal ? (
                <Modal modal={OPEN} title="Task">
                  {ui}
                </Modal>
              ) : (
                ui
              )}
              <Where />
            </TasksLiveProvider>
          </MeContext.Provider>
        </TooltipPrimitive.Provider>
      </ToastProvider>
    </MemoryRouter>,
  );
  await act(async () => {});
  return api;
}

const comment = (
  id: string,
  authorId: string,
  handle: string,
  body: string,
  mentioned: string[] = [],
) => ({
  id,
  entityType: "TASK",
  entityId: "3",
  authorId,
  author: { id: authorId, handle, name: handle, kind: "HUMAN" },
  authorVia: "WEB",
  body,
  mentionUserIds: [],
  mentionedHandles: mentioned,
  reactions: [],
  editedAt: null,
  createdAt: "2026-09-23T20:00:00.000Z",
  updatedAt: "2026-09-23T20:00:00.000Z",
});

// NOTE: #669. A thread longer than a page, with only the comments in `whole` drawn whole. The others
// are roots deleted with a reply left, which the thread lists, counts and pages the same: hundreds of
// whole comments, drawn again on every read, took a test past its 5 s.
function longThread(total: number, whole: number[]) {
  return Array.from({ length: total }, (_, i) => {
    const root = {
      ...comment(String(i + 1), "2", "lucas", `comentário ${i + 1}`),
      replies: [],
      repliesCount: 0,
      deleted: false,
    };
    return whole.includes(i + 1)
      ? root
      : { ...root, body: "", repliesCount: 1, deleted: true };
  });
}
const rowsBeside = (body: string) =>
  screen.getByText(body).closest("ul")?.children ?? [];
// NOTE: found by its text: a query by role reads the role and the name of everything in the thread.
function clickLoadOlder() {
  const button = screen
    .getByText(/^(Load older comments|Carregar comentários anteriores)$/)
    .closest("button");
  if (!button) throw new Error("Load older comments is not a button");
  expect(button).toBeEnabled();
  fireEvent.click(button);
}

// NOTE: fazer-ai/projects#340. A comment's actions are in its "⋯" menu; an item that opens
// something (the editor) runs once the menu has given the focus back, a tick after the press.
async function openCommentMenu(item: HTMLElement): Promise<HTMLElement> {
  const trigger = within(item).getByRole("button", {
    name: /Comment actions|Ações do comentário/,
  });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
  return screen.findByRole("menu");
}

async function commentActions(item: HTMLElement): Promise<string[]> {
  const menu = await openCommentMenu(item);
  const names = within(menu)
    .getAllByRole("menuitem")
    .map((node) => node.textContent ?? "");
  act(() => {
    fireEvent.keyDown(menu, { key: "Escape" });
  });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  return names;
}

async function pickCommentAction(
  item: HTMLElement,
  name: RegExp,
): Promise<void> {
  const menu = await openCommentMenu(item);
  await act(async () => {
    fireEvent.click(within(menu).getByRole("menuitem", { name }));
  });
  // NOTE: fazer-ai/projects#410. The editor is what Edit opens, so it is what is waited for, under a
  // hang ceiling (#390): a fixed 20 ms was a budget, and on a loaded machine the next line found no
  // textbox in the comment, in one test or another on most runs.
  if (name.test("Edit comment")) {
    await waitFor(() => within(item).getByRole("textbox"), { timeout: 4500 });
  }
}

describe("TaskComments", () => {
  test("edit and delete exist on my comments only, and a mention is highlighted", async () => {
    await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [
          comment("1", "1", "gabriel", "Pago? @lucas confere", ["lucas"]),
          comment("2", "2", "lucas", "Sim, @gabriel"),
        ],
        total: 2,
        limit: 200,
        offset: 0,
      }),
    });
    const mine = document.querySelector('[data-comment-id="1"]') as HTMLElement;
    const theirs = document.querySelector(
      '[data-comment-id="2"]',
    ) as HTMLElement;
    // NOTE: fazer-ai/projects#340: Edit and Delete live in the comment's "⋯" menu, beside "Copy
    // link", and only on my own comments; the loose icons are gone for everyone.
    expect(await commentActions(mine)).toEqual([
      expect.stringMatching(/Copy link|Copiar link/),
      expect.stringMatching(/Edit comment|Editar comentário/),
      expect.stringMatching(/Delete comment|Apagar comentário/),
    ]);
    expect(await commentActions(theirs)).toEqual([
      expect.stringMatching(/Copy link|Copiar link/),
    ]);
    expect(
      screen.queryByRole("button", {
        name: /Edit comment|Editar comentário|Delete comment|Apagar comentário/,
      }),
    ).toBeNull();
    expect(mine.querySelector('[data-mention="lucas"]')).not.toBeNull();
  });

  test("posting sends the body and rereads; editing sends the new body", async () => {
    let list = [comment("1", "1", "gabriel", "primeiro")];
    const api = await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: list,
        total: list.length,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": (call) => {
        const created = comment(
          "2",
          "1",
          "gabriel",
          (call.body as { body: string }).body,
        );
        list = [...list, created];
        return created;
      },
      "PATCH /api/v1/comments/:id": (call) => ({
        ...list[0],
        body: (call.body as { body: string }).body,
        editedAt: "2026-09-23T21:00:00.000Z",
      }),
    });
    fireEvent.change(
      screen.getByRole("textbox", { name: /New comment|Novo comentário/ }),
      {
        target: { value: "**feito**" },
      },
    );
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    await waitFor(() =>
      expect(
        document.querySelector('[data-comment-id="2"] strong')?.textContent,
      ).toBe("feito"),
    );

    const first = document.querySelector(
      '[data-comment-id="1"]',
    ) as HTMLElement;
    await pickCommentAction(first, /Edit comment|Editar comentário/);
    fireEvent.change(within(first).getByRole("textbox"), {
      target: { value: "corrigido" },
    });
    fireEvent.click(
      within(first).getByRole("button", { name: /^(Save|Salvar)$/ }),
    );
    await waitFor(() =>
      expect(within(first).getByText("corrigido")).toBeInTheDocument(),
    );
    expect(api.writes().map((c) => [c.method, c.path, c.body])).toEqual([
      ["POST", "/api/v1/tasks/3/comments", { body: "**feito**" }],
      ["PATCH", "/api/v1/comments/1", { body: "corrigido", taskId: "3" }],
    ]);
  });

  test("saving an edited comment invalidates every live reader, not just this instance's own state", async () => {
    // NOTE: comments emit no WebSocket event of their own (docs/realtime.md). Posting and deleting
    // already call `invalidate()` after a successful write; editing didn't, so a save whose PATCH
    // resolved after the user switched tabs and back (unmounting this component, then mounting a
    // fresh one that already read the OLD body before the PATCH landed) never reached that new
    // instance, which had no reason of its own to reread (a review finding on this round's PR).
    // `comments.reload()` (registered via `useTasksLive`) firing an EXTRA GET is the directly
    // observable effect of `invalidate()` actually running.
    let fetchCount = 0;
    await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": () => {
        fetchCount += 1;
        return {
          data: [comment("1", "1", "gabriel", "original")],
          total: 1,
          limit: 200,
          offset: 0,
        };
      },
      "PATCH /api/v1/comments/:id": (call) => ({
        id: "1",
        entityType: "TASK",
        entityId: "3",
        authorId: "1",
        author: { id: "1", handle: "gabriel", name: "gabriel", kind: "HUMAN" },
        authorVia: "WEB",
        body: (call.body as { body: string }).body,
        mentionUserIds: [],
        mentionedHandles: [],
        reactions: [],
        editedAt: "2026-09-23T21:00:00.000Z",
        createdAt: "2026-09-23T20:00:00.000Z",
        updatedAt: "2026-09-23T21:00:00.000Z",
      }),
    });
    const before = fetchCount;

    const item = document.querySelector('[data-comment-id="1"]') as HTMLElement;
    await pickCommentAction(item, /Edit comment|Editar comentário/);
    fireEvent.change(within(item).getByRole("textbox"), {
      target: { value: "corrigido" },
    });
    fireEvent.click(
      within(item).getByRole("button", { name: /^(Save|Salvar)$/ }),
    );
    await waitFor(() =>
      expect(within(item).getByText("corrigido")).toBeInTheDocument(),
    );
    await waitFor(() => expect(fetchCount).toBeGreaterThan(before));
  });

  test("more than a page of comments shows the latest, and Load older reaches the rest", async () => {
    const TOTAL = 250;
    const all = longThread(TOTAL, [1, 50, 51, TOTAL]);
    const rows = () => rowsBeside(`comentário ${TOTAL}`);
    await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        const limit = Number(call.query.get("limit") ?? 200);
        return {
          data: all.slice(offset, offset + limit),
          total: TOTAL,
          limit,
          offset,
        };
      },
    });
    // NOTE: the fixed first page (oldest 200) would stop at #200: the newest comment, #250, must be
    // reachable without any action, since a page ending at the tail is what "oldest first" needs.
    expect(await screen.findByText("comentário 250")).toBeInTheDocument();
    expect(screen.queryByText("comentário 1")).toBeNull();
    expect(screen.queryByText("comentário 50")).toBeNull();
    expect(rows()).toHaveLength(200);
    expect(rows()[0]).toHaveTextContent("comentário 51");

    clickLoadOlder();
    expect(await screen.findByText("comentário 1")).toBeInTheDocument();
    expect(rows()).toHaveLength(TOTAL);
    expect(rows()[0]).toHaveTextContent("comentário 1");
    expect(rows()[49]).toHaveTextContent("comentário 50");
    expect(rows()[50]).toHaveTextContent("comentário 51");
  });

  test("a live refresh keeps every comment Load older has reached, not just the latest page", async () => {
    // NOTE: `useTasksLive(comments.reload)` reruns the SAME loader a live event, focus or a write
    // elsewhere triggers, not just the initial fetch; if that loader always asked for the latest
    // page alone, every one of those refreshes replaced the whole resource with the newest 200 and
    // silently dropped every older comment `Load older` had reached, while it was being read or
    // edited (round 4 review).
    let total = 250;
    await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        const limit = Number(call.query.get("limit") ?? 200);
        const all = longThread(total, [1, 50, 51, 200, 201, 250, 251]);
        return {
          data: all.slice(offset, offset + limit),
          total,
          limit,
          offset,
        };
      },
    });
    expect(await screen.findByText("comentário 250")).toBeInTheDocument();
    clickLoadOlder();
    expect(await screen.findByText("comentário 1")).toBeInTheDocument();

    total = 251;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });

    expect(screen.getByText("comentário 1")).toBeInTheDocument();
    expect(screen.getByText("comentário 251")).toBeInTheDocument();
    const rows = rowsBeside("comentário 251");
    expect(rows).toHaveLength(251);
    for (const n of [1, 50, 51, 200, 201, 250, 251]) {
      expect(rows[n - 1]).toHaveTextContent(`comentário ${n}`);
    }
  });

  // NOTE: a ceiling of its own (fazer-ai/projects#496): past the 5 s default on a loaded machine.
  test("a live refresh landing while Load older is in flight does not drop or duplicate a comment", async () => {
    // NOTE: `loadOlder` reads its offset off `comments.data` from the render it started in; a live
    // refresh (a focus event here, or the WS reconnecting) can replace `comments.data` with a fresh
    // snapshot while that older-page fetch is still in flight. The old code merged the stale page
    // straight onto the refreshed list regardless: a comment deleted elsewhere during pagination
    // shifts every earlier comment's own offset by one, so the stale page (fetched at the OLD
    // offset, against the OLD total) either skips or duplicates whatever the shift moved across
    // the page boundary (round 13 review, same fix as Inbox's own `loadMore`).
    let backing = Array.from({ length: 401 }, (_, i) =>
      comment(String(i + 1), "2", "lucas", `comentário ${i + 1}`),
    );
    const gate = deferred<void>();
    let offset1Calls = 0;
    await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": async (call) => {
        const offset = Number(call.query.get("offset") ?? 0);
        const limit = Number(call.query.get("limit") ?? 200);
        if (offset === 1) {
          offset1Calls += 1;
          if (offset1Calls === 1) {
            // Captured now, at the OLD (pre-deletion) offset and total, but not returned until the
            // gate opens: this is the response a request in flight when a comment was deleted
            // elsewhere would actually get.
            const stale = backing.slice(offset, offset + limit);
            const staleTotal = backing.length;
            await gate.promise;
            return { data: stale, total: staleTotal, limit, offset };
          }
        }
        return {
          data: backing.slice(offset, offset + limit),
          total: backing.length,
          limit,
          offset,
        };
      },
    });
    expect(await screen.findByText("comentário 401")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: /Load older comments|Carregar comentários anteriores/,
      }),
    );
    await waitFor(() => expect(offset1Calls).toBe(1));

    // Comment "1" is deleted elsewhere, shifting every later comment's own offset down by one.
    backing = backing.slice(1);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });

    // The stale page (fetched before the deletion) resolves only now.
    await act(async () => gate.resolve());
    await waitFor(() => expect(offset1Calls).toBe(2));
    await act(async () => {});

    // Every comment on screen is there exactly once: none dropped or duplicated across the
    // boundary the deletion moved.
    const ids = [...document.querySelectorAll("[data-comment-id]")].map((el) =>
      el.getAttribute("data-comment-id"),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(screen.getByText("comentário 401")).toBeInTheDocument();
  }, 30_000);

  test("a slower save on one comment does not clobber a newer draft still being typed on another", async () => {
    // NOTE: `stopEdit` must resolve against the CURRENT editing-drafts map, not the one its own
    // render closed over: while comment 1's save is in flight, comment 2's draft keeps changing
    // underneath it, and comment 1's `onSaved` finally landing must only remove ITS OWN entry, not
    // splice in a stale snapshot of the whole map that predates comment 2's later keystrokes
    // (round 5 review).
    const patch = deferred<{ body: string; editedAt: string }>();
    const api = await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [
          comment("1", "1", "gabriel", "um"),
          comment("2", "1", "gabriel", "dois"),
        ],
        total: 2,
        limit: 200,
        offset: 0,
      }),
      "PATCH /api/v1/comments/:id": async (call) => {
        if (!call.path.endsWith("/1")) {
          return comment(
            "2",
            "1",
            "gabriel",
            (call.body as { body: string }).body,
          );
        }
        const { body, editedAt } = await patch.promise;
        return { ...comment("1", "1", "gabriel", body), editedAt };
      },
    });

    const first = document.querySelector(
      '[data-comment-id="1"]',
    ) as HTMLElement;
    const second = document.querySelector(
      '[data-comment-id="2"]',
    ) as HTMLElement;

    await pickCommentAction(first, /Edit comment|Editar comentário/);
    await pickCommentAction(second, /Edit comment|Editar comentário/);

    // Comment 1's save starts and stays pending.
    fireEvent.click(
      within(first).getByRole("button", { name: /^(Save|Salvar)$/ }),
    );
    // NOTE: the click starts an async `save()` whose PATCH is registered on the fake fetch a
    // microtask later; flushing here guarantees comment 1's request is actually in flight (and
    // therefore its `onSaved` genuinely still pending) before comment 2 gets its newer draft below.
    await act(async () => {});

    // Only AFTER comment 1's save is already in flight does comment 2 receive a newer draft, so the
    // map comment 1's `save()` closed over is now stale by the time its response arrives.
    fireEvent.change(within(second).getByRole("textbox"), {
      target: { value: "dois revisado" },
    });

    patch.resolve({ body: "um", editedAt: "2026-09-23T21:00:00.000Z" });
    // NOTE: a plain `waitFor` polls on an interval but never reliably observes a state update that
    // only resolves after a promise resolved outside any `act()`; flushing one real tick first is
    // what lets React apply it before the assertion below runs.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await waitFor(() =>
      expect(within(first).queryByRole("textbox")).toBeNull(),
    );

    expect(within(second).getByRole("textbox")).toHaveValue("dois revisado");
    expect(api.writes().map((c) => [c.method, c.path])).toEqual([
      ["PATCH", "/api/v1/comments/1"],
    ]);
  });

  test("a caller that lifts the draft but not `posting` still keeps a newer draft after a stale post resolves", async () => {
    // NOTE: `posting` is an independent, OPTIONAL prop (unlike `draft`, every existing call site
    // controls it too, but nothing in the type enforces that pairing): a caller who only lifts
    // `draft` still has a purely local `posting`, which resets to `false` on any remount of its
    // own even while the lifted `draft` survives. `post()`'s functional `setDraft` update is what
    // keeps THIS exact scenario safe, and it is still live through this API today (round 5 review:
    // TaskPanelBody now lifts both together, but `<TaskComments>` itself does not require it).
    const post = deferred<{
      id: string;
      entityType: string;
      entityId: string;
      authorId: string;
      author: null;
      authorVia: string;
      body: string;
      mentionUserIds: string[];
      mentionedHandles: string[];
      reactions: never[];
      editedAt: null;
      createdAt: string;
      updatedAt: string;
    }>();
    function Harness() {
      const [draftState, setDraftState] = useState("");
      const [mounted, setMounted] = useState(true);
      return (
        <div>
          <button type="button" onClick={() => setMounted((m) => !m)}>
            toggle mount
          </button>
          {mounted && (
            <TaskComments
              taskId="3"
              draft={draftState}
              onDraftChange={setDraftState}
            />
          )}
        </div>
      );
    }
    const api = await show(<Harness />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": () => post.promise,
    });

    fireEvent.change(
      screen.getByRole("textbox", { name: /New comment|Novo comentário/ }),
      { target: { value: "primeiro" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    ); // sends the POST, held open by `post`
    expect(
      screen.getByRole("textbox", { name: /New comment|Novo comentário/ }),
    ).toBeDisabled();

    // Unmount and remount `<TaskComments>` on its own (the caller's own reason, e.g. a tab switch
    // this caller did not lift `posting` across): the lifted `draft` survives with "primeiro"
    // still in it, but the freshly-mounted instance's LOCAL `posting` starts at `false` again, so
    // the composer looks enabled.
    fireEvent.click(screen.getByRole("button", { name: "toggle mount" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle mount" }));
    const composer = screen.getByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    expect(composer).not.toBeDisabled();
    expect(composer).toHaveValue("primeiro");
    fireEvent.change(composer, { target: { value: "segundo" } });

    // The stale POST for "primeiro" resolves only now.
    await act(async () => {
      post.resolve({
        id: "9",
        entityType: "TASK",
        entityId: "3",
        authorId: "1",
        author: null,
        authorVia: "WEB",
        body: "primeiro",
        mentionUserIds: [],
        mentionedHandles: [],
        reactions: [],
        editedAt: null,
        createdAt: "2026-09-23T20:00:00.000Z",
        updatedAt: "2026-09-23T20:00:00.000Z",
      });
    });
    expect(
      await screen.findByRole("textbox", {
        name: /New comment|Novo comentário/,
      }),
    ).toHaveValue("segundo");
    expect(api.writes().map((c) => [c.method, c.path])).toEqual([
      ["POST", "/api/v1/tasks/3/comments"],
    ]);
  });

  test("switching tabs during a comment edit's save does not discard a newer draft typed after remount", async () => {
    // NOTE: `saving` is local state on `CommentItem`, so switching to the Links or Activity tab and
    // back (which unmounts and remounts the whole `<TaskComments>`) resets it to `false` while the
    // lifted `editingDrafts` survives with the SUBMITTED text still showing as the draft. The user
    // can then type something newer before the stale PATCH resolves; `onSaved` landing afterward
    // must not discard it or silently exit edit mode out from under it (round 6 review).
    const patch = deferred<{ body: string; editedAt: string }>();
    function Harness() {
      const [editingDrafts, setEditingDrafts] = useState<
        Record<string, string>
      >({});
      const [mounted, setMounted] = useState(true);
      return (
        <div>
          <button type="button" onClick={() => setMounted((m) => !m)}>
            toggle mount
          </button>
          {mounted && (
            <TaskComments
              taskId="3"
              editingDrafts={editingDrafts}
              onEditingDraftsChange={setEditingDrafts}
            />
          )}
        </div>
      );
    }
    await show(<Harness />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [comment("1", "1", "gabriel", "original")],
        total: 1,
        limit: 200,
        offset: 0,
      }),
      "PATCH /api/v1/comments/:id": () => patch.promise,
    });

    const first = document.querySelector(
      '[data-comment-id="1"]',
    ) as HTMLElement;
    await pickCommentAction(first, /Edit comment|Editar comentário/);
    fireEvent.change(within(first).getByRole("textbox"), {
      target: { value: "corrigido" },
    });
    fireEvent.click(
      within(first).getByRole("button", { name: /^(Save|Salvar)$/ }),
    );
    // NOTE: flush so the PATCH request is genuinely in flight (and its `onSaved` genuinely
    // still pending) before the tab switch below.
    await act(async () => {});

    // Switch to another tab and back: the whole `<TaskComments>` unmounts and remounts, which
    // refetches the comments (`useResource`), so the row only reappears once that resolves.
    fireEvent.click(screen.getByRole("button", { name: "toggle mount" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle mount" }));
    await screen.findByRole("button", { name: /^(Save|Salvar)$/ });

    const remounted = document.querySelector(
      '[data-comment-id="1"]',
    ) as HTMLElement;
    const textbox = within(remounted).getByRole("textbox");
    expect(textbox).not.toBeDisabled();
    expect(textbox).toHaveValue("corrigido");
    fireEvent.change(textbox, {
      target: { value: "editado depois do remount" },
    });

    // The stale PATCH for "corrigido" resolves only now.
    await act(async () => {
      patch.resolve({
        body: "corrigido",
        editedAt: "2026-09-23T21:00:00.000Z",
      });
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(within(remounted).getByRole("textbox")).toHaveValue(
      "editado depois do remount",
    );
  });

  test("a comment edit's SECOND save, issued after a tab-switch remount, is not sent until the first one settles", async () => {
    // NOTE: the round 21 finding: `saving` (local state on `CommentItem`) resets to `false` on the
    // same tab-switch remount that survives the lifted `editingDrafts`, so a second edit typed
    // after that remount could reach the server WHILE the first (orphaned) one was still in
    // flight, in either order. `dispatchEdit`'s queue (lifted `editQueueRef`, same shape as
    // `TaskPanelBody.save()`'s `fieldQueueRef`) is what serializes the two PATCH requests
    // themselves, not just the client's own re-entry.
    const first = deferred<ReturnType<typeof comment>>();
    const second = deferred<ReturnType<typeof comment>>();
    const calls: string[] = [];
    function Harness() {
      const [editingDrafts, setEditingDrafts] = useState<
        Record<string, string>
      >({});
      const editQueueRef = useRef(new Map<string, Promise<unknown>>());
      const [mounted, setMounted] = useState(true);
      return (
        <div>
          <button type="button" onClick={() => setMounted((m) => !m)}>
            toggle mount
          </button>
          {mounted && (
            <TaskComments
              taskId="3"
              editingDrafts={editingDrafts}
              onEditingDraftsChange={setEditingDrafts}
              editQueueRef={editQueueRef}
            />
          )}
        </div>
      );
    }
    // NOTE: `onSaved` also fires `invalidate()`, whose reread this file's own `show()` wires to
    // this same GET; the fake server has to answer that reread with the body each write already
    // confirmed, or the reread itself (not the queue this test targets) would be what regresses it.
    let serverBody = "original";
    await show(<Harness />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [comment("1", "1", "gabriel", serverBody)],
        total: 1,
        limit: 200,
        offset: 0,
      }),
      "PATCH /api/v1/comments/:id": (call) => {
        const body = (call.body as { body: string }).body;
        calls.push(body);
        return body === "corrigido" ? first.promise : second.promise;
      },
    });

    const row = document.querySelector('[data-comment-id="1"]') as HTMLElement;
    await pickCommentAction(row, /Edit comment|Editar comentário/);
    fireEvent.change(within(row).getByRole("textbox"), {
      target: { value: "corrigido" },
    });
    fireEvent.click(
      within(row).getByRole("button", { name: /^(Save|Salvar)$/ }),
    );
    await act(async () => {}); // the first PATCH is genuinely in flight, held open by `first`

    fireEvent.click(screen.getByRole("button", { name: "toggle mount" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle mount" }));
    await screen.findByRole("button", { name: /^(Save|Salvar)$/ });
    const remounted = document.querySelector(
      '[data-comment-id="1"]',
    ) as HTMLElement;
    fireEvent.change(within(remounted).getByRole("textbox"), {
      target: { value: "editado depois do remount" },
    });
    fireEvent.click(
      within(remounted).getByRole("button", { name: /^(Save|Salvar)$/ }),
    );

    // The second PATCH must not reach the server while the first is still in flight.
    await act(async () => {});
    expect(calls).toEqual(["corrigido"]);

    await act(async () => {
      serverBody = "corrigido";
      first.resolve(comment("1", "1", "gabriel", "corrigido"));
    });
    // Only once the first settles does the second's own PATCH actually go out.
    await waitFor(() =>
      expect(calls).toEqual(["corrigido", "editado depois do remount"]),
    );

    await act(async () => {
      serverBody = "editado depois do remount";
      second.resolve(comment("1", "1", "gabriel", "editado depois do remount"));
    });
    await waitFor(() =>
      expect(
        (document.querySelector('[data-comment-id="1"]') as HTMLElement)
          .textContent,
      ).toContain("editado depois do remount"),
    );
  });
});

describe("TaskRecurrence", () => {
  test("the preview of the next dates shows before saving, from the task's own due date in its zone", async () => {
    // NOTE: 22:00 in São Paulo is already the 24th in UTC; the rule starts on the task's own day.
    const task = makeTask({
      id: "3",
      allDay: false,
      dueAt: "2026-09-23T22:00:00-03:00",
    });
    const onChanged = mock(async () => {});
    const api = await show(
      <TaskRecurrence task={task} onChanged={onChanged} />,
      {
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [],
          total: 0,
          limit: 20,
          offset: 0,
        }),
        "POST /api/v1/recurrence/preview": () => ({
          rrule: "FREQ=MONTHLY;BYMONTHDAY=-1",
          shorthand: "monthly-last",
          dtstart: "2026-09-23",
          timezone: TZ,
          offsetDays: 0,
          mode: "CALENDAR",
          next: [
            "2026-09-30",
            "2026-10-31",
            "2026-11-30",
            "2026-12-31",
            "2027-01-31",
          ].map((d) => `${d}T12:00:00-03:00`),
        }),
        "PUT /api/v1/tasks/:id/recurrence": () => ({
          rrule: "FREQ=MONTHLY;BYMONTHDAY=-1",
          next: [],
        }),
      },
    );
    fireEvent.click(screen.getByRole("button", { name: /^(Repeat|Repetir)$/ }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "monthly-last" },
    });
    await waitFor(
      () => expect(document.querySelectorAll("li[data-date]")).toHaveLength(5),
      { timeout: 2000 },
    );
    expect(
      [...document.querySelectorAll("li[data-date]")].map((li) =>
        li.getAttribute("data-date"),
      ),
    ).toEqual([
      "2026-09-30",
      "2026-10-31",
      "2026-11-30",
      "2026-12-31",
      "2027-01-31",
    ]);
    const preview = api.calls.find(
      (c) => c.path === "/api/v1/recurrence/preview",
    );
    expect(preview?.body).toEqual({
      spec: "monthly-last",
      dtstart: "2026-09-23",
      tz: TZ,
      count: 5,
    });
    expect(api.writes().filter((c) => c.method === "PUT")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: /^(Save|Salvar)$/ }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const put = api.writes().find((c) => c.method === "PUT");
    expect(put?.body).toEqual({ spec: "monthly-last" });
    expect(put?.headers["idempotency-key"]).toBeTruthy();
  });

  test("a rule the API refuses shows its reason and cannot be saved", async () => {
    await show(
      <TaskRecurrence
        task={makeTask({ id: "3" })}
        onChanged={async () => {}}
      />,
      {
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [],
          total: 0,
          limit: 20,
          offset: 0,
        }),
        "POST /api/v1/recurrence/preview": () => ({
          status: 422,
          body: { error: "Unknown rule: monthy" },
        }),
      },
    );
    fireEvent.click(screen.getByRole("button", { name: /^(Repeat|Repetir)$/ }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "monthy" },
    });
    expect(
      await screen.findByText("Unknown rule: monthy", {}, { timeout: 2000 }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^(Save|Salvar)$/ }),
    ).toBeDisabled();
  });

  test("saving the rule unchanged closes the editor without a PUT", async () => {
    // NOTE: the API defaults an omitted `dtstart` to the task's CURRENT due date, so replacing an
    // unchanged rule silently reanchors the series to wherever the task happens to be right now
    // (a review finding on this round's PR): submitting with nothing to save must not write at
    // all.
    const task = makeTask({
      id: "3",
      recurrence: {
        rrule: "FREQ=WEEKLY;BYDAY=MO",
        shorthand: "weekly",
      } as Task["recurrence"],
    });
    const onChanged = mock(async () => {});
    const api = await show(
      <TaskRecurrence task={task} onChanged={onChanged} />,
      {
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [],
          total: 0,
          limit: 20,
          offset: 0,
        }),
        "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      },
    );
    fireEvent.click(screen.getByRole("button", { name: /^(Change|Alterar)$/ }));
    fireEvent.click(screen.getByRole("button", { name: /^(Save|Salvar)$/ }));
    expect(api.writes().filter((c) => c.method === "PUT")).toHaveLength(0);
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  test("a live event rereads the completion history, not only a change to the task's own dates", async () => {
    // NOTE: completing the LAST occurrence of a finite recurrence adds a completion without moving
    // `dueAt` (there is no next one), which is exactly the case the resource's own deps (`task.id`,
    // `task.dueAt`) miss: it must also follow `useTasksLive` like every other read of task data.
    // Since fazer-ai/projects#297 the history is read only while the task counts a completion, so
    // the first one reaches it through the task's reread (its `completionsCount`), and every later
    // one through the live event itself.
    let total = 0;
    const completion = (id: string) => ({
      id,
      occurrenceDueAt: "2026-09-23T12:00:00-03:00",
      completedAt: "2026-09-23T20:00:00.000Z",
      completedBy: { handle: "gabriel" },
    });
    const task = (completionsCount: number) =>
      makeTask({
        id: "3",
        recurrence: {
          rrule: "FREQ=DAILY;COUNT=3",
          shorthand: null,
        } as Task["recurrence"],
        completionsCount,
      });
    let setTask: (next: Task) => void = () => {};
    function Host() {
      const [current, set] = useState(task(0));
      setTask = set;
      // NOTE: the count is as new as a read of the task made now, and that read succeeded.
      const [asOf] = useState(() => {
        const at = taskReadStarted("3");
        taskReadSettled("3", at, true);
        return at;
      });
      return (
        <TaskRecurrence
          task={current}
          onChanged={async () => {}}
          countAsOf={asOf}
        />
      );
    }
    const api = await show(<Host />, {
      "GET /api/v1/tasks/:id/completions": () => ({
        data: Array.from({ length: total }, (_, i) => completion(String(i))),
        total,
        limit: 20,
        offset: 0,
      }),
      "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
    });
    expect(screen.queryByText(/History|Histórico/)).toBeNull();
    expect(
      api.calls.filter((c) => c.path.endsWith("/completions")),
    ).toHaveLength(0);

    total = 1;
    act(() => setTask(task(1)));
    expect(
      await screen.findByText(/History \(1\)|Histórico \(1\)/),
    ).toBeInTheDocument();

    total = 2;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(
      await screen.findByText(/History \(2\)|Histórico \(2\)/),
    ).toBeInTheDocument();
  });

  test("the rule input and quick-spec buttons are locked while a save is pending", async () => {
    // NOTE: submitting "daily" and then typing "weekly" before the response arrives used to save
    // only "daily" and unconditionally close the editor on success, silently discarding "weekly".
    // Locking every rule-editing control while `busy` is what keeps that impossible, rather than
    // trying to reconcile a change made after the request was already sent (round 5 review).
    const put = deferred<{ rrule: string; next: string[] }>();
    const onChanged = mock(async () => {});
    await show(
      <TaskRecurrence task={makeTask({ id: "3" })} onChanged={onChanged} />,
      {
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [],
          total: 0,
          limit: 20,
          offset: 0,
        }),
        "POST /api/v1/recurrence/preview": () => ({
          rrule: "FREQ=DAILY",
          shorthand: "daily",
          dtstart: "2026-09-23",
          timezone: TZ,
          offsetDays: 0,
          mode: "CALENDAR",
          next: [],
        }),
        "PUT /api/v1/tasks/:id/recurrence": () => put.promise,
      },
    );
    fireEvent.click(screen.getByRole("button", { name: /^(Repeat|Repetir)$/ }));
    fireEvent.click(screen.getByRole("button", { name: "daily" }));
    fireEvent.click(screen.getByRole("button", { name: /^(Save|Salvar)$/ }));

    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: "daily" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "weekly" })).toBeDisabled();

    put.resolve({ rrule: "FREQ=DAILY", next: [] });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
  });

  test("remove serializes behind a pending write to the SAME task instead of racing it", async () => {
    // NOTE: round 26 review finding: recurrence PUT/DELETE used to reach the server directly, on
    // this component's own local `busy`, never chaining onto the task's single shared write queue
    // the way status/dates/completion already do. Clicking Stop repeating while a status change is
    // still pending could send both requests concurrently: if the status change rolled the task
    // first (entering DONE), the delayed DELETE would then remove recurrence from the wrong,
    // already-rolled occurrence. `removeTaskRecurrence` (`taskMutations.ts`, round 31: the single
    // write module every caller reduces to) queues on the SAME per-task chain `patchFields` does,
    // with no `enqueue` prop threaded in from the caller anymore.
    const task = makeTask({
      id: "3",
      recurrence: {
        rrule: "FREQ=WEEKLY;BYDAY=MO",
        shorthand: "weekly",
      } as Task["recurrence"],
    });
    const onChanged = mock(async () => {});
    const patch = deferred<Task>();
    const calls: string[] = [];
    const api = await show(
      <TaskRecurrence task={task} onChanged={onChanged} />,
      {
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [],
          total: 0,
          limit: 20,
          offset: 0,
        }),
        "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
        "PATCH /api/v1/tasks/:id": () => {
          calls.push("patch");
          return patch.promise;
        },
        "DELETE /api/v1/tasks/:id/recurrence": () => {
          calls.push("delete");
          return {};
        },
      },
    );
    // A different caller's write to the SAME task, held open.
    void patchFields(task.id, { priority: 3 });
    await act(async () => {});
    expect(calls).toEqual(["patch"]);

    fireEvent.click(screen.getByRole("button", { name: /^(Change|Alterar)$/ }));
    fireEvent.click(
      screen.getByRole("button", {
        name: /^(Stop repeating|Parar de repetir)$/,
      }),
    );
    await act(async () => {});
    // The DELETE has not reached the server yet: it is queued behind the still-pending PATCH.
    expect(calls).toEqual(["patch"]);

    await act(async () => {
      patch.resolve({ ...task, priority: 3 });
    });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls).toEqual(["patch", "delete"]);
    expect(api.writes().filter((c) => c.method === "DELETE")).toHaveLength(1);
  });
});

describe("TaskComments retry", () => {
  test("retrying the same draft after a lost response reuses the idempotency key; a different draft mints a new one", async () => {
    // NOTE: `postComment` mints a fresh key by default; a retry of the SAME text after a response
    // that never arrived (the write actually landed) would otherwise post a second, duplicate
    // comment, since the server only dedupes a repeat of the SAME key (round 18 review).
    let calls = 0;
    const api = await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": () => {
        calls += 1;
        if (calls === 1) return { status: 500, body: { error: "boom" } };
        return comment("1", "1", "gabriel", "feito");
      },
    });
    const textbox = screen.getByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    const post = () =>
      fireEvent.click(
        screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
      );
    fireEvent.change(textbox, { target: { value: "feito" } });
    post();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    post();
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBe(
      second?.headers["idempotency-key"],
    );

    fireEvent.change(textbox, { target: { value: "outro" } });
    post();
    await waitFor(() => expect(api.writes()).toHaveLength(3));
    expect(api.writes()[2]?.headers["idempotency-key"]).not.toBe(
      second?.headers["idempotency-key"],
    );
  });

  // Family 3 of the round 19/20 sweep: `pendingKey` is lifted to the CALLER (TaskPanelBody lifts it
  // to `TaskDetail`, which does not unmount on a tab switch), exactly like `draft` and `posting`
  // already are, and not left in a `useRef` local to `TaskComments` itself, which dies on the same
  // Links/Activity remount the lifted state survives (round 19 review, a gap in round 18's fix).
  test("retrying after a lost response reuses the same key even across a tab-switch remount", async () => {
    function Harness() {
      const [draft, setDraft] = useState("");
      const [posting, setPosting] = useState(false);
      const [pendingKey, setPendingKey] = useState<
        { key: string; body: string } | undefined
      >(undefined);
      const [mounted, setMounted] = useState(true);
      return (
        <div>
          <button type="button" onClick={() => setMounted((m) => !m)}>
            toggle mount
          </button>
          {mounted && (
            <TaskComments
              taskId="3"
              draft={draft}
              onDraftChange={setDraft}
              posting={posting}
              onPostingChange={setPosting}
              pendingKey={pendingKey}
              onPendingKeyChange={setPendingKey}
            />
          )}
        </div>
      );
    }

    let calls = 0;
    const api = await show(<Harness />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": () => {
        calls += 1;
        if (calls === 1) return { status: 500, body: { error: "boom" } };
        return comment("1", "1", "gabriel", "feito");
      },
    });

    const textbox = screen.getByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    const post = () =>
      fireEvent.click(
        screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
      );
    fireEvent.change(textbox, { target: { value: "feito" } });
    post();
    await waitFor(() => expect(api.writes()).toHaveLength(1)); // rejects, but `pendingKey` stays set

    // Switch to another tab and back: `<TaskComments>` unmounts and remounts, refetching the
    // (still empty) comment list, while the lifted `draft`/`posting`/`pendingKey` above it survive.
    fireEvent.click(screen.getByRole("button", { name: "toggle mount" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle mount" }));
    await screen.findByRole("textbox", { name: /New comment|Novo comentário/ });
    expect(
      screen.getByRole("textbox", { name: /New comment|Novo comentário/ }),
    ).toHaveValue("feito");

    fireEvent.click(
      screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(second?.headers["idempotency-key"]).toBe(
      first?.headers["idempotency-key"],
    );
  });

  // NOTE: round 38 review, team decision item 3: the key lives with the draft's own text, not with
  // HTTP status (round 36 tied retention to `isRetryableIdempotentWriteStatus`, which minted a
  // fresh key here even though this is the caller retrying the EXACT SAME draft after a 422 -- the
  // ledger's own same-key-same-body dedupe made that harmless, not correct). Retrying the SAME text
  // after ANY failure, content-determined or not, reuses the key; only a changed draft (asserted in
  // the sibling test above) mints a fresh one.
  test("posting: a content-determined failure (422) also reuses the key on retry, same as a 5xx", async () => {
    let calls = 0;
    const api = await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: [],
        total: 0,
        limit: 200,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/comments": () => {
        calls += 1;
        if (calls === 1) return { status: 422, body: { error: "nope" } };
        return comment("1", "1", "gabriel", "feito");
      },
    });
    const textbox = screen.getByRole("textbox", {
      name: /New comment|Novo comentário/,
    });
    const post = () =>
      fireEvent.click(
        screen.getByRole("button", { name: /^(Comment|Comentar)$/ }),
      );
    fireEvent.change(textbox, { target: { value: "feito" } });
    post();
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    post();
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).toBe(
      first?.headers["idempotency-key"],
    );
  });

  test("editing: retrying the SAME edit after a lost response reuses the key; a different body, or a different comment, mints its own", async () => {
    // NOTE: before round 36, `editComment` minted a fresh key on EVERY save -- unlike `postComment`,
    // it never took an idempotency key at all -- so a retry of the same edit after a response that
    // never arrived risked applying the edit twice under two different keys (harmless here, since
    // the second write is idempotent on its own content, but a genuine gap in the shared policy).
    let calls = 0;
    const list: Array<
      Omit<ReturnType<typeof comment>, "editedAt"> & {
        editedAt: string | null;
      }
    > = [
      comment("1", "1", "gabriel", "primeiro"),
      comment("2", "1", "gabriel", "segundo"),
    ];
    const api = await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: list,
        total: list.length,
        limit: 200,
        offset: 0,
      }),
      "PATCH /api/v1/comments/:id": (call) => {
        calls += 1;
        if (calls === 1) return { status: 500, body: { error: "boom" } };
        const id = call.path.split("/").pop();
        const index = list.findIndex((c) => c.id === id);
        const updated = {
          ...(list[index] as (typeof list)[0]),
          body: (call.body as { body: string }).body,
          editedAt: "2026-09-23T21:00:00.000Z",
        };
        // NOTE: mutated in place, not just returned: `onSaved` invalidates every live comments
        // reader (round-21-era note in TaskComments.tsx), and this fake GET route always answers
        // the CURRENT `list`, so a stale, unmutated snapshot would let that reload's response
        // silently overwrite the just-applied edit with the pre-edit body.
        list[index] = updated;
        return updated;
      },
    });
    const editOn = async (id: string) => {
      const li = document.querySelector(
        `[data-comment-id="${id}"]`,
      ) as HTMLElement;
      await pickCommentAction(li, /Edit comment|Editar comentário/);
      return li;
    };
    const save = (li: HTMLElement, body: string) => {
      fireEvent.change(within(li).getByRole("textbox"), {
        target: { value: body },
      });
      fireEvent.click(
        within(li).getByRole("button", { name: /^(Save|Salvar)$/ }),
      );
    };

    let li = await editOn("1");
    save(li, "corrigido");
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    // The failed save leaves the comment in edit mode with the same draft, so retrying re-clicks
    // Save on the SAME body.
    fireEvent.click(
      within(li).getByRole("button", { name: /^(Save|Salvar)$/ }),
    );
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).toBe(
      first?.headers["idempotency-key"],
    );
    await waitFor(() =>
      expect(
        document.querySelector('[data-comment-id="1"]')?.textContent,
      ).toContain("corrigido"),
    );

    // A DIFFERENT comment's edit never reuses comment 1's key.
    li = await editOn("2");
    save(li, "outro corpo");
    await waitFor(() => expect(api.writes()).toHaveLength(3));
    expect(api.writes()[2]?.headers["idempotency-key"]).not.toBe(
      second?.headers["idempotency-key"],
    );
  });

  // NOTE: round 39 review, team decision (see decisions[]). The entry `dispatchEdit` keeps used to
  // survive a SUCCESSFUL save forever: edit to "A" (succeeds, key K1 recorded), edit to "B"
  // elsewhere, edit back to "A" -- the stale entry still says "A" -> K1, so this genuinely NEW save
  // replayed K1's OLD recorded response from the ledger instead of applying the new write, silently
  // discarding it. Retired on success now, so a later edit back to the same body always mints its
  // own fresh key.
  test("editing: a successful save retires its key, so a LATER edit back to the same body mints a fresh one", async () => {
    let calls = 0;
    const list: Array<
      Omit<ReturnType<typeof comment>, "editedAt"> & {
        editedAt: string | null;
      }
    > = [comment("1", "1", "gabriel", "original")];
    const api = await show(<TaskComments taskId="3" />, {
      "GET /api/v1/tasks/:id/comments": () => ({
        data: list,
        total: list.length,
        limit: 200,
        offset: 0,
      }),
      "PATCH /api/v1/comments/:id": (call) => {
        calls += 1;
        const id = call.path.split("/").pop();
        const index = list.findIndex((c) => c.id === id);
        const updated = {
          ...(list[index] as (typeof list)[0]),
          body: (call.body as { body: string }).body,
          editedAt: "2026-09-23T21:00:00.000Z",
        };
        list[index] = updated;
        return updated;
      },
    });
    const li = document.querySelector('[data-comment-id="1"]') as HTMLElement;
    const editOn = () =>
      pickCommentAction(li, /Edit comment|Editar comentário/);
    const save = (body: string) => {
      fireEvent.change(within(li).getByRole("textbox"), {
        target: { value: body },
      });
      fireEvent.click(
        within(li).getByRole("button", { name: /^(Save|Salvar)$/ }),
      );
    };

    // NOTE: the SAME body both times, deliberately, with nothing else in between: comparing only
    // "does this body match the last thing I tried" cannot by itself tell a retry of a FAILED
    // attempt (reuse the key) from a genuinely NEW save that just happens to land on the same text
    // as an earlier SUCCESSFUL one (mint a fresh key) -- retiring the entry on success is what makes
    // that distinction, since the second "A" then finds no entry to match against at all.
    await editOn();
    save("A");
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    await waitFor(() => expect(li.textContent).toContain("A"));

    await editOn();
    save("A");
    await waitFor(() => expect(api.writes()).toHaveLength(2));
    await waitFor(() => expect(li.textContent).toContain("A"));
    expect(calls).toBe(2);

    const [first, second] = api.writes();
    expect(first?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).toBeTruthy();
    expect(second?.headers["idempotency-key"]).not.toBe(
      first?.headers["idempotency-key"],
    );
  });
});

async function pickLinkKind(kind: string) {
  fireEvent.keyDown(
    screen.getByRole("button", { name: /Kind of link|Tipo de vínculo/ }),
    { key: "Enter" },
  );
  const menu = await screen.findByRole("menu");
  fireEvent.click(menu.querySelector(`[data-kind=${kind}]`) as Element);
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

describe("TaskLinks", () => {
  test("a clean panel navigates to the linked task right away", async () => {
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id/links": () => ({
        data: [
          {
            id: "1",
            kind: "RELATED",
            direction: "out",
            task: {
              id: "9",
              title: "Deploy noturno",
              projectId: "5",
              doneAt: null,
            },
            createdAt: "2026-09-23T20:00:00.000Z",
          },
        ],
      }),
    });
    restore = api.restore;
    render(
      <MemoryRouter initialEntries={["/t/3"]}>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME, timezone: TZ, refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={null}>
                <Modal modal={controller} title="Task">
                  <TaskLinks taskId="3" />
                </Modal>
                <Where />
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    await act(async () => {});
    fireEvent.click(screen.getByRole("link", { name: /Deploy noturno/ }));
    await act(async () => {});
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(location).toBe("/t/9");
  });

  test("a modified click on a linked task is left to the browser, not intercepted as an in-panel navigation", async () => {
    // NOTE: Ctrl/Cmd-click (and a middle-button click) is a new-tab request the browser handles on
    // its own; `preventDefault()`-ing it unconditionally used to swap the CURRENT panel to the
    // linked task instead, and even prompted to discard unrelated unsaved edits for a navigation
    // that was never going to leave this panel (round 5 review).
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id/links": () => ({
        data: [
          {
            id: "1",
            kind: "RELATED",
            direction: "out",
            task: {
              id: "9",
              title: "Deploy noturno",
              projectId: "5",
              doneAt: null,
            },
            createdAt: "2026-09-23T20:00:00.000Z",
          },
        ],
      }),
    });
    restore = api.restore;
    render(
      <MemoryRouter initialEntries={["/t/3"]}>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME, timezone: TZ, refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={null}>
                <Modal modal={controller} title="Task">
                  <TaskLinks taskId="3" />
                </Modal>
                <Where />
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    await act(async () => {});
    const link = screen.getByRole("link", { name: /Deploy noturno/ });
    const event = fireEvent.click(link, { ctrlKey: true });
    await act(async () => {});
    // NOTE: `fireEvent` returns `false` when the handler called `preventDefault()`; a modified
    // click must leave the browser free to open its own tab, so the event must go through
    // un-prevented.
    expect(event).toBe(true);
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(location).toBe("/t/3");
  });

  test("an unsaved edit elsewhere in the panel is confirmed before a linked-task click navigates", async () => {
    // NOTE: react-router's own navigation never runs through the modal's discard guard, so clicking a
    // linked task with a dirty title/dates/description elsewhere in the panel used to unmount the
    // draft with no confirmation, even though every other exit (Esc, the X, Back) already asks
    // (round 2 review).
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id/links": () => ({
        data: [
          {
            id: "1",
            kind: "RELATED",
            direction: "out",
            task: {
              id: "9",
              title: "Deploy noturno",
              projectId: "5",
              doneAt: null,
            },
            createdAt: "2026-09-23T20:00:00.000Z",
          },
        ],
      }),
    });
    restore = api.restore;
    render(
      <MemoryRouter initialEntries={["/t/3"]}>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME, timezone: TZ, refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={null}>
                <Modal modal={controller} title="Task" unsavedChanges>
                  <TaskLinks taskId="3" />
                </Modal>
                <Where />
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    await act(async () => {});

    fireEvent.click(screen.getByRole("link", { name: /Deploy noturno/ }));
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    expect(location).toBe("/t/3");

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await act(async () => {});
    expect(location).toBe("/t/9");
  });

  test("each link reads from this task's side, and a found task is linked with the chosen kind", async () => {
    const api = await show(<TaskLinks taskId="3" />, {
      "GET /api/v1/tasks/:id/links": () => ({
        data: [
          {
            id: "1",
            kind: "BLOCKED_BY",
            direction: "in",
            task: { id: "2", title: "Relatório", projectId: "5", doneAt: null },
            createdAt: "2026-09-23T20:00:00.000Z",
          },
        ],
      }),
      "POST /api/v1/tasks/search": () => ({
        data: [
          makeTask({ id: "3", title: "Esta" }),
          makeTask({ id: "9", title: "Deploy noturno" }),
        ],
        total: 2,
        limit: 10,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/links": () => ({
        id: "2",
        kind: "BLOCKS",
        direction: "out",
        task: {
          id: "9",
          title: "Deploy noturno",
          projectId: "5",
          doneAt: null,
        },
        createdAt: "2026-09-23T20:00:00.000Z",
      }),
    });
    const row = document.querySelector(
      '[data-link-kind="BLOCKED_BY"]',
    ) as HTMLElement;
    expect(row.textContent).toMatch(/(Blocked by|Bloqueada por)#2 Relatório/);

    await pickLinkKind("BLOCKS");
    fireEvent.click(
      screen.getByRole("button", { name: /Add link|Adicionar vínculo/ }),
    );
    fireEvent.change(
      await screen.findByRole("combobox", {
        name: /Find a task|Buscar uma tarefa/,
      }),
      {
        target: { value: "deploy" },
      },
    );
    const option = await screen.findByRole("option", {
      name: /Deploy noturno/,
    });
    // NOTE: the task itself is never offered.
    expect(screen.queryByRole("option", { name: /^Esta/ })).toBeNull();
    fireEvent.click(option);
    // NOTE: the search is a POST too; only the link is a write.
    const linkWrites = () =>
      api.writes().filter((c) => c.path.endsWith("/links"));
    await waitFor(() => expect(linkWrites()).toHaveLength(1));
    expect(linkWrites()[0]?.body).toEqual({ toTaskId: "9", kind: "BLOCKS" });
  });

  test("a target linked under one kind is not shown as selected under another", async () => {
    const api = await show(<TaskLinks taskId="3" />, {
      "GET /api/v1/tasks/:id/links": () => ({
        data: [
          {
            id: "1",
            kind: "RELATED",
            direction: "out",
            task: {
              id: "9",
              title: "Deploy noturno",
              projectId: "5",
              doneAt: null,
            },
            createdAt: "2026-09-23T20:00:00.000Z",
          },
        ],
      }),
      "POST /api/v1/tasks/search": () => ({
        data: [makeTask({ id: "9", title: "Deploy noturno" })],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      "POST /api/v1/tasks/:id/links": () => ({
        id: "2",
        kind: "BLOCKS",
        direction: "out",
        task: {
          id: "9",
          title: "Deploy noturno",
          projectId: "5",
          doneAt: null,
        },
        createdAt: "2026-09-23T20:00:00.000Z",
      }),
    });
    await pickLinkKind("BLOCKS");
    fireEvent.click(
      screen.getByRole("button", { name: /Add link|Adicionar vínculo/ }),
    );
    fireEvent.change(
      await screen.findByRole("combobox", {
        name: /Find a task|Buscar uma tarefa/,
      }),
      { target: { value: "deploy" } },
    );
    const option = await screen.findByRole("option", {
      name: /Deploy noturno/,
    });
    // NOTE: already linked, but as RELATED: with BLOCKS chosen, the target is not "selected".
    expect(option.getAttribute("aria-selected")).toBe("false");
    fireEvent.click(option);
    // A real addition (POST), never a delete of the existing RELATED link.
    await waitFor(() =>
      expect(api.writes().some((c) => c.method === "POST")).toBe(true),
    );
    expect(api.writes().some((c) => c.method === "DELETE")).toBe(false);
    const added = api.writes().find((c) => c.path.endsWith("/links"));
    expect(added?.body).toEqual({ toTaskId: "9", kind: "BLOCKS" });
  });

  test("a failed fetch is reported with a retry, not shown as an empty list", async () => {
    // NOTE: on a failed `fetchLinks()`, `links.data` stays `undefined` and `links.error` is set;
    // the empty-list branch below only checked `links.data && ... .length > 0`, so a genuine
    // fetch failure fell into its `false` side and rendered "No links yet.", indistinguishable
    // from a task with no links at all, and with no way to retry (round 8 review).
    const controller: ModalController<void> = {
      isOpen: true,
      payload: undefined,
      open: () => {},
      close: () => {},
    };
    let fail = true;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
      "GET /api/v1/tasks/:id/links": () => {
        if (fail) return { status: 500, body: { error: "Erro ao buscar" } };
        return { data: [] };
      },
    });
    restore = api.restore;
    render(
      <MemoryRouter initialEntries={["/t/3"]}>
        <ToastProvider>
          <TooltipPrimitive.Provider>
            <MeContext.Provider
              value={{ me: ME, timezone: TZ, refresh: async () => {} }}
            >
              <TasksLiveProvider enabled socket={null}>
                <Modal modal={controller} title="Task">
                  <TaskLinks taskId="3" />
                </Modal>
              </TasksLiveProvider>
            </MeContext.Provider>
          </TooltipPrimitive.Provider>
        </ToastProvider>
      </MemoryRouter>,
    );
    // NOTE: a 5xx body is never shown (#62); the alert says what to do instead.
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Something went wrong on the server. Try again in a few moments.",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("Erro ao buscar");

    fail = false;
    fireEvent.click(
      screen.getByRole("button", { name: /^(Retry|Tentar de novo)$/ }),
    );
    // NOTE: fazer-ai/projects#1659. With no link the tab is only its button, so the alert leaving is the answer.
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(
      screen.getByRole("button", { name: /^(Add link|Adicionar vínculo)$/ }),
    ).toBeEnabled();
  });

  test("a double click on remove sends only one DELETE", async () => {
    // NOTE: nothing guarded this button against a double click (or a double dispatch, the same
    // class of bug Toast.tsx's Action button had, round 13): no `disabled`, and `remove` had no
    // re-entry guard, so two `removeLink` calls for the same link could fire, and the second always
    // failed with the link already gone (self-scan, round 15).
    const gate = deferred<void>();
    const api = await show(<TaskLinks taskId="3" />, {
      "GET /api/v1/tasks/:id/links": () => ({
        data: [
          {
            id: "1",
            kind: "RELATED",
            direction: "out",
            task: {
              id: "9",
              title: "Deploy noturno",
              projectId: "5",
              doneAt: null,
            },
            createdAt: "2026-09-23T20:00:00.000Z",
          },
        ],
      }),
      "DELETE /api/v1/tasks/:id/links/:linkId": async () => {
        await gate.promise;
        return {};
      },
    });
    const button = screen.getByRole("button", {
      name: /Remove the link to #9|Remover o vínculo com #9/,
    });
    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => gate.resolve());
    expect(api.writes().filter((c) => c.method === "DELETE")).toHaveLength(1);
  });
});

describe("TaskActivityFeed", () => {
  test("says who did what, newest first", async () => {
    await show(
      <TaskActivityFeed taskId="3" taskTimezone={TZ} />,
      {
        "GET /api/v1/tasks/:id/activity": () => ({
          data: [
            {
              id: "3",
              at: "2026-09-23T20:10:00.000Z",
              actor: { id: "1", handle: "gabriel", kind: "HUMAN" },
              via: "WEB",
              action: "task.updated",
              entityType: "TASK",
              entityId: "3",
              before: { title: "a", dueAt: null },
              after: {
                title: "b",
                dueAt: "2026-09-24T12:00:00-03:00",
                mentionUserIds: [],
              },
              meta: null,
            },
            {
              id: "2",
              at: "2026-09-23T20:05:00.000Z",
              actor: { id: "7", handle: "claude", kind: "AGENT" },
              via: "API_KEY",
              action: "recurrence.set",
              entityType: "TASK",
              entityId: "3",
              before: null,
              after: { shorthand: "monthly:1" },
              meta: null,
            },
            {
              id: "1",
              at: "2026-09-23T20:00:00.000Z",
              actor: null,
              via: "SYSTEM",
              action: "task.created",
              entityType: "TASK",
              entityId: "3",
              before: null,
              after: {},
              meta: null,
            },
          ],
          total: 3,
          limit: 50,
          offset: 0,
        }),
      },
      false,
    );
    const rows = [...document.querySelectorAll("li[data-action]")];
    expect(rows.map((r) => r.getAttribute("data-action"))).toEqual([
      "task.updated",
      "recurrence.set",
      "task.created",
    ]);
    expect(rows[0]?.textContent).toMatch(/@gabriel/);
    expect(rows[0]?.textContent).toMatch(
      /(title|título), (due date|vencimento)/,
    );
    expect(rows[0]?.textContent).not.toMatch(/mention/);
    expect(rows[1]?.textContent).toMatch(/@claude/);
  });

  test("a roll's dates are read in the task's own timezone, not the viewer's", async () => {
    // NOTE: `previousDueAt`/`nextDueAt` are whole-day dates stored as the TASK's own local noon
    // (docs/data-model.md), exactly like `dueAt`/`startAt`. Reading them in the VIEWER's zone
    // instead (as `useDescribeActivity` used to) reports a different calendar day whenever the two
    // zones disagree by enough: a task in Pacific/Auckland (+12/+13) rolled on its own "23", read
    // from São Paulo (-03), lands on the "22" (a review finding on this round's PR).
    const taskTimezone = "Pacific/Auckland";
    await show(
      <TaskActivityFeed taskId="3" taskTimezone={taskTimezone} />,
      {
        "GET /api/v1/tasks/:id/activity": () => ({
          data: [
            {
              id: "1",
              at: "2026-09-23T00:10:00.000Z",
              actor: { id: "1", handle: "gabriel", kind: "HUMAN" },
              via: "WEB",
              action: "task.rolled",
              entityType: "TASK",
              entityId: "3",
              before: null,
              after: null,
              meta: {
                previousDueAt: "2026-09-23T12:00:00+13:00",
                nextDueAt: "2026-10-23T12:00:00+13:00",
              },
            },
          ],
          total: 1,
          limit: 50,
          offset: 0,
        }),
      },
      false,
    );
    // NOTE: scoped to the described text, not the whole row: the row's OWN timestamp (`row.at`,
    // "when did this happen") legitimately reads in the viewer's zone and lands on the 22nd, which
    // is correct and not what this test is about.
    const described = document.querySelector('li[data-action="task.rolled"] p');
    // The task's own dates (23 Sep, 23 Oct), not the viewer's São Paulo reading of the same
    // instants (which falls a calendar day earlier, on the 22nd).
    expect(described?.textContent).toMatch(/23 [Ss]et|[Ss]ep 23/);
    expect(described?.textContent).toMatch(/23 [Oo]ut|[Oo]ct 23/);
    expect(described?.textContent).not.toMatch(/22 [Ss]et|[Ss]ep 22/);
  });
});

describe("TaskSearchBox", () => {
  test("`/` focuses it, and Enter opens the first match over the current view", async () => {
    const api = await show(
      <TaskSearchBox />,
      {
        "POST /api/v1/tasks/search": () => ({
          data: [makeTask({ id: "42", title: "Relatório mensal" })],
          total: 1,
          limit: 8,
          offset: 0,
        }),
      },
      false,
    );
    const input = screen.getByRole("combobox", {
      name: /Search tasks|Buscar tarefas/,
    });
    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "relat" } });
    await screen.findByRole(
      "option",
      { name: /Relatório mensal/ },
      { timeout: 2000 },
    );
    fireEvent.keyDown(input, { key: "Enter" });
    expect(location).toBe("/t/42");
    expect(
      api.calls.find((c) => c.path === "/api/v1/tasks/search")?.body,
    ).toMatchObject({
      filter: { field: "text", op: "contains", value: "relat" },
    });
  });

  test("a live event re-runs the current search, not just a new keystroke", async () => {
    // NOTE: this used to only ever search again when `text` itself changed, so a task created,
    // renamed or deleted elsewhere (a successful live invalidation) left the result list showing
    // whatever it showed before that change, even once the change had genuinely landed on the
    // server (round 11 review).
    let renamed = false;
    const api = await show(
      <TaskSearchBox />,
      {
        "POST /api/v1/tasks/search": () => ({
          data: [
            makeTask({
              id: "42",
              title: renamed ? "Relatório revisado" : "Relatório mensal",
            }),
          ],
          total: 1,
          limit: 8,
          offset: 0,
        }),
      },
      false,
    );
    const input = screen.getByRole("combobox", {
      name: /Search tasks|Buscar tarefas/,
    });
    fireEvent.change(input, { target: { value: "relat" } });
    await screen.findByRole(
      "option",
      { name: /Relatório mensal/ },
      { timeout: 2000 },
    );

    renamed = true;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });

    expect(
      await screen.findByRole("option", { name: /Relatório revisado/ }),
    ).toBeInTheDocument();
    expect(
      api.calls.filter((c) => c.path === "/api/v1/tasks/search"),
    ).toHaveLength(2);
  });

  test("changing the query clears the previous results, so Enter cannot open a match for the old text", async () => {
    // NOTE: only the empty-query branch cleared `results`; replacing "alpha" with "beta" left
    // alpha's already-rendered match selectable throughout beta's debounce and request, so pressing
    // Enter before the new response arrived opened alpha's task instead of doing nothing
    // (round 18 review). The `seq` guard stops a STALE RESPONSE from overwriting a newer one; it
    // never stopped Enter from choosing a result rendered for a query no longer in the box.
    location = "";
    await show(
      <TaskSearchBox />,
      {
        "POST /api/v1/tasks/search": (call) => {
          const value = (call.body as { filter: { value: string } }).filter
            .value;
          return {
            data:
              value === "alpha"
                ? [makeTask({ id: "42", title: "Alpha task" })]
                : [],
            total: value === "alpha" ? 1 : 0,
            limit: 8,
            offset: 0,
          };
        },
      },
      false,
    );
    const input = screen.getByRole("combobox", {
      name: /Search tasks|Buscar tarefas/,
    });
    fireEvent.change(input, { target: { value: "alpha" } });
    await screen.findByRole(
      "option",
      { name: /Alpha task/ },
      { timeout: 2000 },
    );

    fireEvent.change(input, { target: { value: "beta" } });
    // NOTE: no `act`-wrapped wait for beta's own (empty) response here on purpose: this asserts the
    // state the instant the query changed, before beta's debounce has any chance to run.
    expect(screen.queryByRole("option", { name: /Alpha task/ })).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(location).not.toBe("/t/42");
  });
});

// NOTE: fazer-ai/projects#124. A read that ARRIVED with a 200 the API never writes (a bare JSON
// string, `null`, an empty body labelled as JSON) said "Could not reach the server. Check your
// connection…" in Comments and "No links yet." / "Nothing recorded yet." in Links and Activity,
// as if the task had none. It is the server's fault, and says so. A request nobody answered keeps
// the connection line.
describe("a panel tab whose read arrives unreadable (#124)", () => {
  const SERVER =
    "Something went wrong on the server. Try again in a few moments.";
  const CONNECTION =
    "Could not reach the server. Check your connection and try again.";
  const tabs = [
    {
      name: "Comments",
      ui: <TaskComments taskId="3" />,
      route: "GET /api/v1/tasks/:id/comments",
      empty: null,
    },
    {
      name: "Links",
      ui: <TaskLinks taskId="3" />,
      route: "GET /api/v1/tasks/:id/links",
      empty: null,
    },
    {
      name: "Activity",
      ui: <TaskActivityFeed taskId="3" taskTimezone={TZ} />,
      route: "GET /api/v1/tasks/:id/activity",
      empty: /No activity on this task yet/,
    },
  ];
  const answers: [string, () => unknown][] = [
    ["a bare JSON string", () => ({ status: 200, body: "ok" })],
    ["a JSON null", () => ({ status: 200, body: null })],
    [
      "an empty body labelled as JSON",
      () => ({ status: 200, body: undefined }),
    ],
  ];

  for (const tab of tabs) {
    for (const [label, answer] of answers) {
      test(`${tab.name}: ${label} is the server's fault, not the connection's, and not an empty list`, async () => {
        await show(tab.ui, { [tab.route]: answer });
        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(SERVER);
        expect(alert).not.toHaveTextContent(CONNECTION);
        if (tab.empty) expect(screen.queryByText(tab.empty)).toBeNull();
      });
    }

    // NOTE: fazer-ai/projects#1659. A list that is really empty is no failure, and has no notice with an icon.
    test(`${tab.name}: a list that is really empty raises no alert and no notice`, async () => {
      const api = await show(tab.ui, {
        [tab.route]: () => ({ data: [], nextCursor: null }),
      });
      if (tab.empty)
        expect((await screen.findByText(tab.empty)).tagName).toBe("P");
      await waitFor(() =>
        expect(screen.queryByText(/^(Loading|Carregando)\.\.\.$/)).toBeNull(),
      );
      expect(api.calls.length).toBeGreaterThan(0);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(
        screen.queryByText(/No comments yet|No links yet|Nothing recorded/),
      ).toBeNull();
    });

    // NOTE: fazer-ai/projects#1663. Retry reads again, and only a read that arrives takes the error away.
    test(`${tab.name}: a failed read offers Retry until one arrives`, async () => {
      let failing = true;
      const api = await show(tab.ui, {
        [tab.route]: () =>
          failing
            ? { status: 500, body: { error: "boom" } }
            : { data: [], total: 0, limit: 200, offset: 0, nextCursor: null },
      });
      const path = tab.route.split("/").at(-1) ?? "";
      const reads = () =>
        api.calls.filter((call) => call.path.endsWith(`/${path}`)).length;
      const retry = async () =>
        fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
      await screen.findByRole("alert");
      expect(reads()).toBe(1);

      await retry();
      await waitFor(() => expect(reads()).toBe(2));
      expect(await screen.findByRole("alert")).toHaveTextContent(SERVER);

      failing = false;
      await retry();
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(reads()).toBe(3);
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    });

    test(`${tab.name}: a request nobody answered still says to check the connection`, async () => {
      await show(tab.ui, {
        [tab.route]: () => {
          throw new TypeError("Failed to fetch");
        },
      });
      expect(await screen.findByRole("alert")).toHaveTextContent(CONNECTION);
    });
  }
});

// NOTE: Codex r4 on #312. A failed read of the task is announced by itself (`useTaskReadVerdicts`):
// a section that passed over its part on a zero that read was to confirm reads it, whether or not
// anything above it renders again.
describe("a failed read of the task reaches the sections on its own", () => {
  const readOfTask = () => {
    const at = taskReadStarted("3");
    taskReadSettled("3", at, true);
    return at;
  };
  const failedRead = () =>
    act(() => {
      const at = taskReadStarted("3");
      taskReadSettled("3", at, false);
    });

  test("comments passed over on a zero are read", async () => {
    let list: ReturnType<typeof comment>[] = [];
    const asOf = readOfTask();
    const api = await show(
      <TaskComments taskId="3" count={0} countAsOf={asOf} />,
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: list,
          total: list.length,
          limit: 200,
          offset: 0,
        }),
      },
    );
    expect(api.calls.filter((c) => c.path.endsWith("/comments"))).toHaveLength(
      0,
    );
    list = [comment("1", "2", "lucas", "Feito em outra aba")];
    failedRead();
    expect(await screen.findByText("Feito em outra aba")).toBeInTheDocument();
  });

  test("a history passed over on a zero is read", async () => {
    let total = 0;
    const asOf = readOfTask();
    const task = makeTask({
      id: "3",
      recurrence: {
        rrule: "FREQ=DAILY",
        shorthand: "daily",
      } as Task["recurrence"],
      completionsCount: 0,
    });
    const api = await show(
      <TaskRecurrence
        task={task}
        onChanged={async () => {}}
        countAsOf={asOf}
      />,
      {
        "GET /api/v1/tasks/:id/completions": () => ({
          data: [],
          total,
          limit: 20,
          offset: 0,
        }),
        "GET /api/v1/tasks/:id/recurrence/preview": () => ({ next: [] }),
      },
    );
    expect(
      api.calls.filter((c) => c.path.endsWith("/completions")),
    ).toHaveLength(0);
    total = 1;
    failedRead();
    expect(
      await screen.findByText(/History \(1\)|Histórico \(1\)/),
    ).toBeInTheDocument();
  });
});
