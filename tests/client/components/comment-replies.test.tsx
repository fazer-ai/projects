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
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { reply as answer, deferred, installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";

holdMidday();

await stubModule("react-i18next", reactI18nextMock());

const { TaskComments, resetConfirmedCommentsForTests } = await import(
  "@/client/components/tasks/TaskComments"
);
const { ToastProvider } = await import("@/client/components/Toast");
const { resetPendingTicksForTests } = await import("@/client/lib/pendingTicks");
const { MeContext } = await import("@/client/contexts/MeContext");
const queue = await import("@/client/lib/offlineQueue");
const { replacePostedComment } = await import("@/client/lib/postedComments");
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);
const { TaskNavigationProvider } = await import("@/client/lib/taskLinks");

// NOTE: fazer-ai/projects#458. Replies, one level deep: under their root, oldest first, the newest
// few with the rest on request, a composer under the thread, and a deleted root's place kept.

const TZ = "America/Sao_Paulo";
const ME = { id: "1", handle: "gabriel", name: "Gabriel", kind: "HUMAN" };
const ANA = { id: "2", handle: "ana", name: "Ana", kind: "HUMAN" };

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  resetConfirmedCommentsForTests();
  restore?.();
  restore = null;
  resetPendingTicksForTests();
});

function comment(
  id: string,
  author: typeof ME,
  body: string,
  parentId: string | null = null,
) {
  return {
    id,
    entityType: "TASK",
    entityId: "1",
    authorId: author.id,
    author: { ...author, avatarUrl: null, ownerId: null },
    authorVia: "WEB",
    body,
    parentId,
    mentionUserIds: [],
    mentionedHandles: [],
    reactions: [],
    editedAt: null,
    editedBy: null,
    createdAt: "2026-10-10T12:00:00.000Z",
    updatedAt: "2026-10-10T12:00:00.000Z",
  };
}

function root(
  c: ReturnType<typeof comment>,
  replies: ReturnType<typeof comment>[],
  repliesCount = replies.length,
  deleted = false,
) {
  return { ...c, replies, repliesCount, deleted };
}

// NOTE: an address that arrives after the thread is on screen.
let revealLater: (r: { key: string; commentId: string }) => void = () => {};

function Thread({
  reveal,
  onRevealed,
  lifted,
}: {
  reveal?: { key: string; commentId: string };
  onRevealed?: (key: string, found: boolean | null) => void;
  lifted?: boolean;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [address, setAddress] = useState(reveal);
  // NOTE: lifted like the panel's, so a remount keeps it.
  const editKeysRef = useRef(new Map<string, { key: string; body: string }>());
  revealLater = setAddress;
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen((v) => !v)}>
        toggle
      </button>
      {open && (
        <TaskComments
          taskId="1"
          reveal={address}
          // NOTE: fazer-ai/projects#617. Answered, the address is resolved and goes away, as
          // `useDeepLink` does in the app; kept, every later read of the thread answered it again.
          onRevealed={(key, found) => {
            onRevealed?.(key, found);
            setAddress((current) =>
              current?.key === key ? undefined : current,
            );
          }}
          {...(lifted && {
            editingDrafts: drafts,
            onEditingDraftsChange: setDrafts,
            editKeysRef,
          })}
        />
      )}
    </>
  );
}

function show(
  page: unknown[],
  routes: Parameters<typeof installFakeApi>[0] = {},
  {
    socket = null,
    guard,
    ...props
  }: Parameters<typeof Thread>[0] & {
    socket?: ReturnType<typeof fakeSockets>["factory"] | null;
    guard?: (action: () => unknown) => unknown;
  } = {},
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
      data: page,
      total: page.length,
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
          <TasksLiveProvider enabled socket={socket}>
            <MemoryRouter initialEntries={["/t/1"]}>
              {guard ? (
                <TaskNavigationProvider guardRef={{ current: guard }}>
                  <Thread {...props} />
                </TaskNavigationProvider>
              ) : (
                <Thread {...props} />
              )}
              <Where />
            </MemoryRouter>
          </TasksLiveProvider>
        </MeContext.Provider>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  return api;
}

function Where() {
  const location = useLocation();
  return (
    <output data-testid="where">{location.pathname + location.hash}</output>
  );
}

// NOTE: opens the editor of a comment on screen and types into it.
async function editTo(id: string, text: string) {
  const item = document.querySelector<HTMLElement>(
    `[data-comment-id='${id}']`,
  ) as HTMLElement;
  const trigger = within(item).getAllByRole("button", {
    name: "Comment actions",
  })[0] as HTMLElement;
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
  act(() => {
    fireEvent.click(
      within(screen.getByRole("menu")).getByRole("menuitem", {
        name: "Edit comment",
      }),
    );
  });
  fireEvent.change(
    await within(
      document.querySelector<HTMLElement>(
        `[data-comment-id='${id}']`,
      ) as HTMLElement,
    ).findByRole("textbox", { name: "Edit comment" }),
    { target: { value: text } },
  );
}

const bodies = () =>
  Array.from(document.querySelectorAll("[data-comment-id]")).map(
    (el) => el.getAttribute("data-comment-id") ?? "",
  );

describe("comment replies (fazer-ai/projects#458)", () => {
  test("replies show under their root, oldest first, and the rest load on request", async () => {
    const api = show(
      [
        root(
          comment("10", ME, "a raiz"),
          [
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          5,
        ),
        root(comment("20", ANA, "outra raiz"), []),
      ],
      {
        "GET /api/v1/comments/:id/replies": () => ({
          data: [
            comment("11", ANA, "primeira", "10"),
            comment("12", ME, "segunda", "10"),
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          total: 5,
          limit: 200,
          offset: 0,
        }),
      },
    );
    await screen.findByText("quinta");
    expect(bodies()).toEqual(["10", "13", "14", "15", "20"]);
    const rootItem = document.querySelector("[data-comment-id='10']");
    // NOTE: the replies sit inside the root's item, not beside it.
    expect(rootItem?.querySelector("[data-comment-id='13']")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "2 more replies" }));
    await screen.findByText("primeira");
    expect(bodies()).toEqual(["10", "11", "12", "13", "14", "15", "20"]);
    expect(screen.queryByRole("button", { name: /more repl/ })).toBeNull();
    expect(
      api.calls.filter((c) => c.path === "/api/v1/comments/10/replies"),
    ).toHaveLength(1);
  });

  // NOTE: fazer-ai/projects#489. Replies read from the copy offline may still hold one deleted here.
  test("a reply deleted here stays gone from the replies read again, even when they still hold it", async () => {
    show(
      [
        root(
          comment("10", ME, "a raiz"),
          [
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          5,
        ),
      ],
      {
        "GET /api/v1/comments/:id/replies": () => ({
          data: [
            comment("11", ME, "primeira", "10"),
            comment("12", ME, "segunda", "10"),
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          total: 5,
          limit: 200,
          offset: 0,
        }),
        "DELETE /api/v1/comments/:id": () => ({ ok: true }),
      },
    );
    await screen.findByText("quinta");
    fireEvent.click(screen.getByRole("button", { name: "2 more replies" }));
    await screen.findByText("primeira");
    const item = document.querySelector<HTMLElement>(
      "[data-comment-id='11']",
    ) as HTMLElement;
    const trigger = within(item).getAllByRole("button", {
      name: "Comment actions",
    })[0] as HTMLElement;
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
    await waitFor(() => expect(screen.queryByText("primeira")).toBeNull());
    // NOTE: the replies read again (a remount reads them anew) still answer with it.
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.click(await screen.findByRole("button", { name: /more repl/ }));
    await screen.findByText("segunda");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("primeira")).toBeNull();
    // NOTE: and the root asks for no more: every reply left is shown (Codex r6 on #513).
    expect(screen.queryByRole("button", { name: /more repl/ })).toBeNull();
  });

  // NOTE: fazer-ai/projects#489.
  test("a reply edited here keeps its new text in the replies read again, even when they hold the old one", async () => {
    show(
      [
        root(
          comment("10", ME, "a raiz"),
          [
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          5,
        ),
      ],
      {
        "GET /api/v1/comments/:id/replies": () => ({
          data: [
            comment("11", ME, "primeira", "10"),
            comment("12", ME, "segunda", "10"),
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          total: 5,
          limit: 200,
          offset: 0,
        }),
        "PATCH /api/v1/comments/:id": (call) => ({
          ...comment("11", ME, (call.body as { body: string }).body, "10"),
          editedAt: "2026-10-20T12:00:00.000Z",
        }),
      },
    );
    await screen.findByText("quinta");
    fireEvent.click(screen.getByRole("button", { name: "2 more replies" }));
    await screen.findByText("primeira");
    const item = document.querySelector<HTMLElement>(
      "[data-comment-id='11']",
    ) as HTMLElement;
    const trigger = within(item).getAllByRole("button", {
      name: "Comment actions",
    })[0] as HTMLElement;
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
      { target: { value: "primeira editada" } },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await screen.findByText("primeira editada");
    // NOTE: the replies read again (a remount reads them anew) still answer with the old text.
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.click(await screen.findByRole("button", { name: /more repl/ }));
    await screen.findByText("segunda");
    expect(screen.getByText("primeira editada")).toBeTruthy();
    expect(screen.queryByText("primeira")).toBeNull();
  });

  // NOTE: Codex r1 on #513.
  test("a reaction toggled here on an older reply stays when the replies come back from the copy", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const old = {
      ...comment("11", ANA, "primeira", "10"),
      reactions: [{ emoji: "👍", count: 1, users: [ANA] }],
    };
    let fromCopy = false;
    const replies = () => ({
      data: [
        old,
        comment("12", ANA, "segunda", "10"),
        comment("13", ANA, "terceira", "10"),
        comment("14", ANA, "quarta", "10"),
        comment("15", ME, "quinta", "10"),
      ],
      total: 5,
      limit: 200,
      offset: 0,
    });
    show(
      [
        root(
          comment("10", ME, "a raiz"),
          [
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          5,
        ),
      ],
      {
        "GET /api/v1/comments/:id/replies": () =>
          fromCopy
            ? new Response(JSON.stringify(replies()), {
                headers: {
                  "content-type": "application/json",
                  [OFFLINE_CACHED_HEADER]: "2026-10-10T12:00:00.000Z",
                },
              })
            : replies(),
        "POST /api/v1/comments/:id/reactions": () => {
          fromCopy = true;
          return {
            ...old,
            reactions: [{ emoji: "👍", count: 2, users: [ANA, ME] }],
          };
        },
      },
    );
    await screen.findByText("quinta");
    fireEvent.click(screen.getByRole("button", { name: "2 more replies" }));
    await screen.findByText("primeira");
    const item = document.querySelector<HTMLElement>(
      "[data-comment-id='11']",
    ) as HTMLElement;
    act(() => {
      fireEvent.click(within(item).getByRole("button", { name: /^👍 1/ }));
    });
    await within(item).findByRole("button", { name: /^👍 2/ });
    // NOTE: the replies read again (a remount reads them anew) come from the copy, as read before.
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.click(await screen.findByRole("button", { name: /more repl/ }));
    await screen.findByText("primeira");
    const again = document.querySelector<HTMLElement>(
      "[data-comment-id='11']",
    ) as HTMLElement;
    expect(within(again).getByRole("button", { name: /^👍 2/ })).toBeTruthy();
  });

  // NOTE: holdout s8 on #488: the thread goes on under the placeholder.
  test("a deleted root keeps its place with its replies, which are still answered under it", async () => {
    const api = show(
      [
        root(
          { ...comment("10", ME, ""), mentionedHandles: [] },
          [comment("11", ANA, "a resposta", "10")],
          1,
          true,
        ),
      ],
      {
        "POST /api/v1/comments/:id/replies": () =>
          comment("12", ME, "@ana sigo", "10"),
      },
    );
    await screen.findByText("a resposta");
    expect(screen.getByText("Comment deleted")).toBeTruthy();
    // NOTE: one Reply, the reply's: the placeholder has none of its own.
    const buttons = screen.getAllByRole("button", { name: "Reply" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0] as HTMLElement);
    const box = (await screen.findByLabelText("Reply")) as HTMLTextAreaElement;
    expect(box.value).toBe("@ana ");
    fireEvent.change(box, { target: { value: "@ana sigo" } });
    fireEvent.click(
      screen.getAllByRole("button", { name: "Reply" }).at(-1) as HTMLElement,
    );
    await waitFor(() => expect(api.writes()).toHaveLength(1));
    expect(api.writes()[0]?.path).toBe("/api/v1/comments/10/replies");
  });

  test("Reply on a reply mentions its author, and the reply goes to the root and shows under it", async () => {
    let posted = false;
    const made = comment("12", ME, "@ana pode deixar", "10");
    const api = show(
      [
        root(comment("10", ME, "a raiz"), [
          comment("11", ANA, "uma dúvida", "10"),
        ]),
      ],
      {
        "POST /api/v1/comments/:id/replies": () => {
          posted = true;
          return made;
        },
        "GET /api/v1/tasks/:id/comments": () => ({
          data: [
            root(
              comment("10", ME, "a raiz"),
              posted
                ? [comment("11", ANA, "uma dúvida", "10"), made]
                : [comment("11", ANA, "uma dúvida", "10")],
            ),
          ],
          total: 1,
          limit: 200,
          offset: 0,
        }),
      },
    );
    await screen.findByText("uma dúvida");
    const reply = document.querySelector<HTMLElement>("[data-comment-id='11']");
    if (!reply) throw new Error("no reply");
    fireEvent.click(within(reply).getByRole("button", { name: "Reply" }));
    const box = await screen.findByLabelText("Reply");
    expect((box as HTMLTextAreaElement).value).toBe("@ana ");
    fireEvent.change(box, { target: { value: "@ana pode deixar" } });
    const thread = document.querySelector<HTMLElement>(
      "[data-comment-id='10']",
    );
    if (!thread) throw new Error("no root");
    // NOTE: the composer's own button, after the thread's replies.
    const send = within(thread)
      .getAllByRole("button", { name: "Reply" })
      .at(-1);
    fireEvent.click(send as HTMLElement);
    await waitFor(() =>
      expect(document.querySelector("[data-comment-id='12']")).not.toBeNull(),
    );
    const write = api.writes()[0];
    expect(write?.path).toBe("/api/v1/comments/10/replies");
    expect(write?.body).toEqual({ body: "@ana pode deixar", taskId: "1" });
    expect(write?.headers["idempotency-key"]).toBeTruthy();
    await waitFor(() => expect(screen.queryByLabelText("Reply")).toBeNull());
    expect(thread.querySelector("[data-comment-id='12']")).not.toBeNull();
  });

  // NOTE: fazer-ai/projects#528.
  test("Cancel on a reply with text asks first; on an empty one it closes at once", async () => {
    show([root(comment("10", ME, "a raiz"), [])]);
    await screen.findByText("a raiz");
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(await screen.findByLabelText("Reply"), {
      target: { value: "meio escrito" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Discard changes?")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    await waitFor(() =>
      expect(screen.queryByText("Discard changes?")).toBeNull(),
    );
    expect(screen.getByLabelText("Reply")).toHaveValue("meio escrito");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByLabelText("Reply")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(await screen.findByLabelText("Reply")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Discard changes?")).toBeNull();
    expect(screen.queryByLabelText("Reply")).toBeNull();
  });

  test("a reply's draft outlives the thread unmounting, as the main one does", async () => {
    show([root(comment("10", ME, "a raiz"), [])], {}, { lifted: true });
    await screen.findByText("a raiz");
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const box = await screen.findByLabelText("Reply");
    fireEvent.change(box, { target: { value: "meio escrito" } });
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    const again = await screen.findByLabelText("Reply");
    expect((again as HTMLTextAreaElement).value).toBe("meio escrito");
  });

  // NOTE: Codex r2 on #513.
  test("an address naming a reply the replies read from the copy do not hold is not told it was removed", async () => {
    const { OFFLINE_CACHED_HEADER } = await import("@/client/lib/offlineCache");
    const answers: (boolean | null)[] = [];
    show(
      [
        root(
          comment("10", ME, "a raiz"),
          [
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          5,
        ),
      ],
      {
        // NOTE: a copy read before reply 12 was written.
        "GET /api/v1/comments/:id/replies": () =>
          new Response(
            JSON.stringify({
              data: [
                comment("11", ANA, "a escondida", "10"),
                comment("13", ANA, "terceira", "10"),
                comment("14", ANA, "quarta", "10"),
                comment("15", ME, "quinta", "10"),
              ],
              total: 4,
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
      },
      {
        reveal: { key: "r1", commentId: "12" },
        onRevealed: (_, found) => answers.push(found),
      },
    );
    await waitFor(() => expect(answers).toEqual([null]));
  });

  test("an address naming a reply its root does not show reads that root's replies and lands on it", async () => {
    const answers: (boolean | null)[] = [];
    const api = show(
      [
        root(
          comment("10", ME, "a raiz"),
          [
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          4,
        ),
        root(
          comment("20", ANA, "outra raiz"),
          [comment("21", ANA, "da outra", "20")],
          1,
        ),
      ],
      {
        "GET /api/v1/comments/:id/replies": (call) => ({
          data:
            call.path === "/api/v1/comments/10/replies"
              ? [
                  comment("11", ANA, "a escondida", "10"),
                  comment("13", ANA, "terceira", "10"),
                  comment("14", ANA, "quarta", "10"),
                  comment("15", ME, "quinta", "10"),
                ]
              : [],
          total: 4,
          limit: 200,
          offset: 0,
        }),
      },
      {
        reveal: { key: "r1", commentId: "11" },
        onRevealed: (_, found) => answers.push(found),
      },
    );
    await waitFor(() => expect(answers).toEqual([true]));
    expect(screen.getByText("a escondida")).toBeTruthy();
    expect(
      api.calls.filter((c) => c.path.endsWith("/replies")).map((c) => c.path),
    ).toEqual(["/api/v1/comments/10/replies"]);
  });

  // NOTE: fazer-ai/projects#1240 (Codex r2 on #1308). A reply written here is numbered in the order
  // it was written: its root is the one whose shown replies are all numbered after it, read alone,
  // even when a newer root also has replies not shown.
  test("an address naming a reply written here reads only its own root, not a newer one with replies not shown", async () => {
    const answers: (boolean | null)[] = [];
    const api = show(
      [
        root(
          comment("10", ME, "a raiz"),
          [
            comment("26", ANA, "sexta", "10"),
            comment("27", ANA, "sétima", "10"),
            comment("28", ME, "oitava", "10"),
          ],
          4,
        ),
        root(
          comment("20", ANA, "outra raiz"),
          [
            comment("22", ANA, "b", "20"),
            comment("23", ANA, "c", "20"),
            comment("24", ANA, "d", "20"),
          ],
          4,
        ),
      ],
      {
        "GET /api/v1/comments/:id/replies": (call) => ({
          data:
            call.path === "/api/v1/comments/10/replies"
              ? [
                  comment("25", ANA, "a escondida", "10"),
                  comment("26", ANA, "sexta", "10"),
                  comment("27", ANA, "sétima", "10"),
                  comment("28", ME, "oitava", "10"),
                ]
              : [
                  comment("21", ANA, "a", "20"),
                  comment("22", ANA, "b", "20"),
                  comment("23", ANA, "c", "20"),
                  comment("24", ANA, "d", "20"),
                ],
          total: 4,
          limit: 200,
          offset: 0,
        }),
      },
      {
        reveal: { key: "r1", commentId: "25" },
        onRevealed: (_, found) => answers.push(found),
      },
    );
    await waitFor(() => expect(answers).toEqual([true]));
    expect(screen.getByText("a escondida")).toBeTruthy();
    expect(
      api.calls.filter((c) => c.path.endsWith("/replies")).map((c) => c.path),
    ).toEqual(["/api/v1/comments/10/replies"]);
  });

  // NOTE: fazer-ai/projects#1240. A root shows its newest replies by date, which an imported reply's
  // id does not follow: the address is looked for under every older root with replies not shown,
  // the newest first.
  test("an address naming an imported reply, numbered after the ones shown, reads the roots that can hold it until one does", async () => {
    const answers: (boolean | null)[] = [];
    const api = show(
      [
        root(
          comment("10", ME, "a raiz"),
          [
            comment("13", ANA, "terceira", "10"),
            comment("14", ANA, "quarta", "10"),
            comment("15", ME, "quinta", "10"),
          ],
          4,
        ),
        root(
          comment("20", ANA, "outra raiz"),
          [comment("22", ANA, "da outra", "20")],
          2,
        ),
      ],
      {
        "GET /api/v1/comments/:id/replies": (call) => ({
          data:
            call.path === "/api/v1/comments/10/replies"
              ? [
                  {
                    ...comment("30", ANA, "a importada", "10"),
                    createdAt: "2026-09-01T12:00:00.000Z",
                  },
                  comment("13", ANA, "terceira", "10"),
                  comment("14", ANA, "quarta", "10"),
                  comment("15", ME, "quinta", "10"),
                ]
              : [
                  comment("21", ANA, "a primeira da outra", "20"),
                  comment("22", ANA, "da outra", "20"),
                ],
          total: call.path === "/api/v1/comments/10/replies" ? 4 : 2,
          limit: 200,
          offset: 0,
        }),
      },
      {
        reveal: { key: "r1", commentId: "30" },
        onRevealed: (_, found) => answers.push(found),
      },
    );
    await waitFor(() => expect(answers).toEqual([true]));
    expect(screen.getByText("a importada")).toBeTruthy();
    expect(
      api.calls.filter((c) => c.path.endsWith("/replies")).map((c) => c.path),
    ).toEqual(["/api/v1/comments/20/replies", "/api/v1/comments/10/replies"]);
  });

  test("a reply shows under its root as soon as its post answers, before the reread does", async () => {
    const held = deferred();
    let posted = false;
    const before = [
      root(comment("10", ME, "a raiz"), [
        comment("11", ANA, "uma dúvida", "10"),
      ]),
    ];
    show(before, {
      "POST /api/v1/comments/:id/replies": () => {
        posted = true;
        return comment("12", ME, "logo ali", "10");
      },
      // NOTE: the reread after the post stays out for the whole test.
      "GET /api/v1/tasks/:id/comments": async () => {
        if (posted) await held.promise;
        return { data: before, total: 1, limit: 200, offset: 0 };
      },
    });
    await screen.findByText("uma dúvida");
    const thread = document.querySelector<HTMLElement>(
      "[data-comment-id='10']",
    );
    if (!thread) throw new Error("no root");
    fireEvent.click(
      within(thread).getAllByRole("button", {
        name: "Reply",
      })[0] as HTMLElement,
    );
    fireEvent.change(await screen.findByLabelText("Reply"), {
      target: { value: "logo ali" },
    });
    fireEvent.click(
      within(thread)
        .getAllByRole("button", { name: "Reply" })
        .at(-1) as HTMLElement,
    );
    await waitFor(() =>
      expect(thread.querySelector("[data-comment-id='12']")).not.toBeNull(),
    );
    expect(bodies()).toEqual(["10", "11", "12"]);
    held.resolve();
  });

  // NOTE: Codex r1 on #488.
  test("the replies read with more replies are read again when the thread is, so one deleted elsewhere goes", async () => {
    const sockets = fakeSockets();
    const all = [
      comment("11", ANA, "primeira", "10"),
      comment("12", ME, "segunda", "10"),
      comment("13", ANA, "terceira", "10"),
      comment("14", ANA, "quarta", "10"),
      comment("15", ME, "quinta", "10"),
    ];
    let replies = all;
    show(
      [root(comment("10", ME, "a raiz"), all.slice(2), 5)],
      {
        "GET /api/v1/comments/:id/replies": () => ({
          data: replies,
          total: replies.length,
          limit: 200,
          offset: 0,
        }),
      },
      { socket: sockets.factory },
    );
    act(() => sockets.opened[0]?.open());
    await screen.findByText("quinta");
    fireEvent.click(screen.getByRole("button", { name: "2 more replies" }));
    await screen.findByText("primeira");
    replies = all.filter((r) => r.id !== "11");
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    await waitFor(() => expect(screen.queryByText("primeira")).toBeNull());
    expect(screen.getByText("segunda")).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#492. "More replies" still being read when a reread of the thread lands:
  // its answer predates that reread, so it is asked again instead of installed over it.
  test("more replies answering after a reread of the thread does not bring back a reply deleted meanwhile", async () => {
    const sockets = fakeSockets();
    const all = [
      comment("11", ANA, "primeira", "10"),
      comment("12", ME, "segunda", "10"),
      comment("13", ANA, "terceira", "10"),
      comment("14", ANA, "quarta", "10"),
      comment("15", ME, "quinta", "10"),
    ];
    let replies = all;
    let threadReads = 0;
    const first = deferred();
    let asked = 0;
    const page = (list: typeof all) => ({
      data: list,
      total: list.length,
      limit: 200,
      offset: 0,
    });
    show(
      [root(comment("10", ME, "a raiz"), all.slice(2), 5)],
      {
        "GET /api/v1/tasks/:id/comments": () => {
          threadReads += 1;
          return page([
            root(
              comment("10", ME, "a raiz"),
              replies.slice(-3),
              replies.length,
            ),
          ]);
        },
        "GET /api/v1/comments/:id/replies": async () => {
          asked += 1;
          // NOTE: the first read answers what was there when it was asked.
          if (asked === 1) {
            const then = replies;
            await first.promise;
            return page(then);
          }
          return page(replies);
        },
      },
      { socket: sockets.factory },
    );
    act(() => sockets.opened[0]?.open());
    await screen.findByText("quinta");
    fireEvent.click(screen.getByRole("button", { name: "2 more replies" }));
    await waitFor(() => expect(asked).toBe(1));
    const before = threadReads;
    // NOTE: deleted elsewhere, and the newest edited, which shows when the reread has landed.
    replies = all
      .filter((r) => r.id !== "11")
      .map((r) => (r.id === "15" ? { ...r, body: "quinta, editada" } : r));
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    await screen.findByText("quinta, editada");
    expect(threadReads).toBeGreaterThan(before);
    await act(async () => first.resolve());
    // NOTE: right after the old answer, before any later reread could mend it.
    expect(screen.queryByText("primeira")).toBeNull();
    await screen.findByText("segunda");
    expect(asked).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("primeira")).toBeNull();
  });

  // NOTE: fazer-ai/projects#617. The old answer is released by a MutationObserver in the microtask
  // right after the commit that shows the reread, before React runs that commit's passive effects
  // (in this suite they run after it). The reread has to count from the commit itself, or the old
  // answer passes as newer than every read of the thread.
  test("more replies answering right after the commit that shows a reread does not bring back a deleted reply", async () => {
    const sockets = fakeSockets();
    const all = [
      comment("11", ANA, "primeira", "10"),
      comment("12", ME, "segunda", "10"),
      comment("13", ANA, "terceira", "10"),
      comment("14", ANA, "quarta", "10"),
      comment("15", ME, "quinta", "10"),
    ];
    let replies = all;
    const first = deferred();
    let asked = 0;
    let watching: MutationObserver | undefined;
    const page = (list: typeof all) => ({
      data: list,
      total: list.length,
      limit: 200,
      offset: 0,
    });
    show(
      [root(comment("10", ME, "a raiz"), all.slice(2), 5)],
      {
        "GET /api/v1/tasks/:id/comments": () =>
          page([
            root(
              comment("10", ME, "a raiz"),
              replies.slice(-3),
              replies.length,
            ),
          ]),
        "GET /api/v1/comments/:id/replies": async () => {
          asked += 1;
          if (asked === 1) {
            const then = replies;
            await first.promise;
            return page(then);
          }
          return page(replies);
        },
      },
      { socket: sockets.factory },
    );
    act(() => sockets.opened[0]?.open());
    await screen.findByText("quinta");
    fireEvent.click(screen.getByRole("button", { name: "2 more replies" }));
    await waitFor(() => expect(asked).toBe(1));
    replies = all
      .filter((r) => r.id !== "11")
      .map((r) => (r.id === "15" ? { ...r, body: "quinta, editada" } : r));
    // NOTE: once the reread is on screen, the deleted reply must never show again, not even for the
    // render before a later read mends it.
    let reappeared = false;
    let reread = false;
    const released = new Promise<void>((done) => {
      const observer = new MutationObserver(() => {
        const text = document.body.textContent ?? "";
        if (reread) {
          if (text.includes("primeira")) reappeared = true;
          return;
        }
        if (!text.includes("quinta, editada")) return;
        reread = true;
        first.resolve();
        done();
      });
      watching = observer;
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    await released;
    await screen.findByText("segunda");
    await waitFor(() => expect(asked).toBeGreaterThanOrEqual(2));
    watching?.disconnect();
    expect(screen.queryByText("primeira")).toBeNull();
    expect(reappeared).toBe(false);
  });

  test("a reply being written under a root written offline stays when the root takes the server's id", async () => {
    const temp = "offline-kr";
    show([root(comment(temp, ME, "a raiz"), [])], {}, { lifted: true });
    await screen.findByText("a raiz");
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(await screen.findByLabelText("Reply"), {
      target: { value: "meio escrito" },
    });
    queue.resolveTemporaryCommentIdForTests(temp, "50");
    act(() => replacePostedComment(temp, comment("50", ME, "a raiz") as never));
    await waitFor(() =>
      expect(document.querySelector("[data-comment-id='50']")).not.toBeNull(),
    );
    const box = await screen.findByLabelText("Reply");
    expect((box as HTMLTextAreaElement).value).toBe("meio escrito");
  });

  // NOTE: Codex r2 on #488.
  test("an address naming a reply waits for the expanded replies being read again before calling it gone", async () => {
    const sockets = fakeSockets();
    const reply = (n: number) => comment(String(n), ANA, `resposta ${n}`, "10");
    let page = root(comment("10", ME, "a raiz"), [13, 14, 15].map(reply), 5);
    let replies = [11, 12, 13, 14, 15].map(reply);
    const held = deferred();
    let hold = false;
    const answers: (boolean | null)[] = [];
    show(
      [],
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: [page],
          total: 1,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/comments/:id/replies": async () => {
          if (hold) await held.promise;
          return {
            data: replies,
            total: replies.length,
            limit: 200,
            offset: 0,
          };
        },
      },
      {
        socket: sockets.factory,
        onRevealed: (_, found) => answers.push(found),
      },
    );
    act(() => sockets.opened[0]?.open());
    await screen.findByText("resposta 15");
    fireEvent.click(screen.getByRole("button", { name: "2 more replies" }));
    await screen.findByText("resposta 11");
    // NOTE: four replies arrive elsewhere; the one the address names is outside the newest three.
    page = root(comment("10", ME, "a raiz"), [17, 18, 19].map(reply), 9);
    replies = [11, 12, 13, 14, 15, 16, 17, 18, 19].map(reply);
    hold = true;
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    await screen.findByText("resposta 19");
    act(() => revealLater({ key: "r2", commentId: "16" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(answers).toEqual([]);
    await act(async () => held.resolve());
    await waitFor(() => expect(answers).toEqual([true]));
    expect(screen.getByText("resposta 16")).toBeTruthy();
    // NOTE: fazer-ai/projects#617. A read of the thread after the answer moves nothing: the address
    // was resolved by it.
    hold = false;
    page = root(comment("10", ME, "a raiz"), [18, 19, 20].map(reply), 10);
    replies = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map(reply);
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    await screen.findByText("resposta 20");
    await act(
      () => new Promise((r) => requestAnimationFrame(() => r(undefined))),
    );
    expect(answers).toEqual([true]);
  });

  // NOTE: Codex r5 on #488.
  test("a reply that answers keeps the retry key of a newer one sent meanwhile", async () => {
    const first = deferred();
    const keys: string[] = [];
    const api = show(
      [root(comment("10", ME, "a raiz"), [])],
      {
        "POST /api/v1/comments/:id/replies": async (call) => {
          const body = (call.body as { body: string }).body;
          keys.push(call.headers["idempotency-key"] as string);
          if (body === "A") {
            await first.promise;
            return comment("11", ME, "A", "10");
          }
          return keys.filter((k) => k === keys.at(-1)).length === 1
            ? answer(500, { error: "boom" })
            : comment("12", ME, "B", "10");
        },
      },
      { lifted: true },
    );
    await screen.findByText("a raiz");
    const thread = () =>
      document.querySelector<HTMLElement>(
        "[data-comment-id='10']",
      ) as HTMLElement;
    const send = () =>
      fireEvent.click(
        within(thread())
          .getAllByRole("button", { name: "Reply" })
          .at(-1) as HTMLElement,
      );
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(await screen.findByLabelText("Reply"), {
      target: { value: "A" },
    });
    send();
    await waitFor(() => expect(keys).toHaveLength(1));
    // NOTE: a tab switch remounts the composer, whose lock is its own.
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    fireEvent.change(await screen.findByLabelText("Reply"), {
      target: { value: "B" },
    });
    send();
    await waitFor(() => expect(keys).toHaveLength(2));
    // NOTE: B's send failed: the composer is free again, its key kept for the retry.
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Reply") as HTMLTextAreaElement).disabled,
      ).toBe(false),
    );
    await act(async () => first.resolve());
    await waitFor(() =>
      expect(document.querySelector("[data-comment-id='11']")).not.toBeNull(),
    );
    send();
    await waitFor(() => expect(keys).toHaveLength(3));
    expect(keys[2]).toBe(keys[1]);
    expect(api.writes()).toHaveLength(3);
  });

  // NOTE: Codex r8 on #488.
  test("Reply on a reply mentions its author unless the draft already does, as a mention and not as text", async () => {
    show(
      [
        root(comment("10", ME, "a raiz"), [
          comment("11", ANA, "uma dúvida", "10"),
        ]),
      ],
      {},
      { lifted: true },
    );
    await screen.findByText("uma dúvida");
    const answer = () =>
      fireEvent.click(
        within(
          document.querySelector<HTMLElement>(
            "[data-comment-id='11']",
          ) as HTMLElement,
        ).getByRole("button", { name: "Reply" }),
      );
    answer();
    const box = (await screen.findByLabelText("Reply")) as HTMLTextAreaElement;
    for (const text of ["@anabela oi", "`@ana` oi"]) {
      fireEvent.change(box, { target: { value: text } });
      answer();
      expect(box.value).toBe(`@ana ${text}`);
    }
    fireEvent.change(box, { target: { value: "oi @ANA" } });
    answer();
    expect(box.value).toBe("oi @ANA");
  });

  // NOTE: fazer-ai/projects#1317. A merge or its undo carrying a conversation away while it is being
  // edited or answered takes its editor with it: the draft stays, on its own, with where it went.
  test("a draft whose conversation a merge carried away stays in a block of its own, with where it went, copy and discard; an edit names the task it was written on", async () => {
    const sockets = fakeSockets();
    const held: (() => unknown)[] = [];
    let page = [
      root(comment("10", ME, "a raiz"), []),
      root(comment("20", ME, "outra"), []),
    ];
    const api = show(
      [],
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: page,
          total: page.length,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/comments/:id": (call) =>
          call.path.endsWith("/10")
            ? { ...comment("10", ME, "a raiz"), entityId: "70" }
            : answer(404, { error: "Comment not found" }),
        "PATCH /api/v1/comments/:id": () =>
          answer(409, {
            error: "This conversation is on task #70 now",
            code: "comment_moved",
            taskId: "70",
          }),
      },
      {
        socket: sockets.factory,
        lifted: true,
        guard: (action) => held.push(action),
      },
    );
    act(() => sockets.opened[0]?.open());
    await screen.findByText("a raiz");
    const item = document.querySelector<HTMLElement>(
      "[data-comment-id='10']",
    ) as HTMLElement;
    const trigger = within(item).getAllByRole("button", {
      name: "Comment actions",
    })[0] as HTMLElement;
    act(() => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
      fireEvent.click(trigger);
    });
    act(() => {
      fireEvent.click(
        within(screen.getByRole("menu")).getByRole("menuitem", {
          name: "Edit comment",
        }),
      );
    });
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Edit comment" }),
      { target: { value: "texto novo" } },
    );
    // NOTE: the save names the task it was written on, and its refusal keeps the editor open.
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        api.calls.filter((c) => c.method === "PATCH").map((c) => c.body),
      ).toEqual([{ body: "texto novo", taskId: "1" }]),
    );
    const other = document.querySelector<HTMLElement>(
      "[data-comment-id='20']",
    ) as HTMLElement;
    fireEvent.click(within(other).getByRole("button", { name: "Reply" }));
    fireEvent.change(await screen.findByLabelText("Reply"), {
      target: { value: "resposta presa" },
    });

    page = [];
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    const block = await screen.findByRole("region", {
      name: "Drafts of conversations that left this task",
    });
    // NOTE: where "Keep editing" leaves the reader: the block takes the focus as it appears.
    await waitFor(() => expect(document.activeElement).toBe(block));
    expect(within(block).getByText("texto novo")).toBeTruthy();
    expect(within(block).getByText("resposta presa")).toBeTruthy();
    const moved = await within(block).findByRole("link", {
      name: "The conversation is on #70 now.",
    });
    expect(moved.getAttribute("href")).toBe("/t/70#c-10");
    // NOTE: a plain click asks the panel's discard guard first, which here holds it: the drafts are
    // still unsaved. A modified click is the browser's, for another tab, and leaves this one alone.
    expect(fireEvent.click(moved, { ctrlKey: true })).toBe(true);
    expect(held).toHaveLength(0);
    fireEvent.click(moved);
    expect(held).toHaveLength(1);
    expect(screen.getByTestId("where").textContent).toBe("/t/1");
    act(() => {
      held[0]?.();
    });
    expect(screen.getByTestId("where").textContent).toBe("/t/70#c-10");
    await within(block).findByText(
      /The conversation is no longer on this task\./,
    );
    const drafts = () =>
      Array.from(block.querySelectorAll("[data-stranded-draft]")).map((el) =>
        el.getAttribute("data-stranded-draft"),
      );
    expect(drafts()).toEqual(["10", "reply:20"]);
    fireEvent.click(
      within(
        block.querySelector("[data-stranded-draft='reply:20']") as HTMLElement,
      ).getByRole("button", { name: "Discard draft" }),
    );
    await waitFor(() => expect(drafts()).toEqual(["10"]));
  });

  // NOTE: fazer-ai/projects#1317. Where a draft's conversation is comes from a read of it, not from what
  // the thread saw before a tab switch: one that left while another tab was open is still listed, and
  // one still on this thread, behind "more replies", is not.
  test("a draft whose conversation left while another tab was open is listed when the thread comes back, and one still here is not", async () => {
    let page = [
      root(comment("10", ME, "a raiz"), []),
      root(comment("20", ME, "outra"), [comment("22", ANA, "a nova", "20")], 2),
    ];
    show(
      [],
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: page,
          total: page.length,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/comments/:id/replies": () => ({
          data: [
            comment("21", ME, "a antiga", "20"),
            comment("22", ANA, "a nova", "20"),
          ],
          total: 2,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/comments/:id": (call) =>
          call.path.endsWith("/10")
            ? { ...comment("10", ME, "a raiz"), entityId: "70" }
            : { ...comment("21", ME, "a antiga", "20") },
      },
      { lifted: true },
    );
    await screen.findByText("a raiz");
    await editTo("10", "texto novo");
    fireEvent.click(screen.getByRole("button", { name: /more repl/ }));
    await screen.findByText("a antiga");
    await editTo("21", "resposta editada");
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    page = [page[1] as (typeof page)[number]];
    fireEvent.click(screen.getByRole("button", { name: "toggle" }));
    const block = await screen.findByRole("region", {
      name: "Drafts of conversations that left this task",
    });
    await within(block).findByRole("link", {
      name: "The conversation is on #70 now.",
    });
    expect(
      Array.from(block.querySelectorAll("[data-stranded-draft]")).map((el) =>
        el.getAttribute("data-stranded-draft"),
      ),
    ).toEqual(["10"]);
    expect(within(block).queryByText("resposta editada")).toBeNull();
  });

  // NOTE: fazer-ai/projects#1317. The editors the thread renders, not the rows it keeps: a reply read with
  // "more replies" whose root left, and a root deleted since, which stays as a placeholder with no
  // editor of its own.
  test("a draft is listed when its editor is gone: an expanded reply whose root left, and a root now a deleted placeholder", async () => {
    const sockets = fakeSockets();
    let page = [
      root(
        comment("10", ME, "a raiz"),
        [comment("12", ANA, "a nova", "10")],
        2,
      ),
      root(comment("30", ME, "a outra raiz"), [
        comment("31", ANA, "resposta", "30"),
      ]),
    ];
    show(
      [],
      {
        "GET /api/v1/tasks/:id/comments": () => ({
          data: page,
          total: page.length,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/comments/:id/replies": () => ({
          data: [
            comment("11", ME, "a antiga", "10"),
            comment("12", ANA, "a nova", "10"),
          ],
          total: 2,
          limit: 200,
          offset: 0,
        }),
        "GET /api/v1/comments/:id": (call) =>
          call.path.endsWith("/11")
            ? { ...comment("11", ME, "a antiga", "10"), entityId: "70" }
            : answer(404, { error: "Comment not found" }),
      },
      { socket: sockets.factory, lifted: true },
    );
    act(() => sockets.opened[0]?.open());
    await screen.findByText("a raiz");
    fireEvent.click(screen.getByRole("button", { name: /more repl/ }));
    await screen.findByText("a antiga");
    await editTo("11", "resposta editada");
    await editTo("30", "raiz editada");
    page = [
      root(
        comment("30", ME, "a outra raiz"),
        [comment("31", ANA, "resposta", "30")],
        1,
        true,
      ),
    ];
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "1",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    const block = await screen.findByRole("region", {
      name: "Drafts of conversations that left this task",
    });
    await within(block).findByRole("link", {
      name: "The conversation is on #70 now.",
    });
    await waitFor(() =>
      expect(
        Array.from(block.querySelectorAll("[data-stranded-draft]")).map((el) =>
          el.getAttribute("data-stranded-draft"),
        ),
      ).toEqual(["11", "30"]),
    );
    expect(within(block).getByText("raiz editada")).toBeTruthy();
  });
});
