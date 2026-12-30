/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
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
import { useState } from "react";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { resetEmojiForTests } = await import("@/client/lib/projectIcons");

const { CommentReactions, useReactionToggle } = await import(
  "@/client/components/tasks/CommentReactions"
);
const { CommentMenu } = await import("@/client/components/tasks/CommentMenu");
const { ToastProvider } = await import("@/client/components/Toast");
const { MeContext } = await import("@/client/contexts/MeContext");

// NOTE: fazer-ai/projects#407: the chips under a comment, who reacted in each chip's name, a click
// that adds or takes back the reader's own, and the popover that lists every emoji for touch.

const TZ = "America/Sao_Paulo";
const ME = { id: "1", handle: "gabriel", name: "Gabriel", kind: "HUMAN" };
const ANA = { id: "2", handle: "ana", name: "Ana", kind: "HUMAN" };

type Reaction = { emoji: string; count: number; users: (typeof ME)[] };

const commentWith = (reactions: Reaction[]) => ({
  id: "9",
  entityType: "TASK",
  entityId: "1",
  authorId: ANA.id,
  author: { ...ANA, avatarUrl: null, ownerId: null },
  authorVia: "WEB",
  body: "pode olhar?",
  mentionUserIds: [],
  mentionedHandles: [],
  reactions,
  editedAt: null,
  editedBy: null,
  createdAt: "2026-10-10T12:00:00.000Z",
  updatedAt: "2026-10-10T12:00:00.000Z",
});

let restore: (() => void) | null = null;
afterEach(() => {
  resetEmojiForTests();
  cleanup();
  restore?.();
  restore = null;
});

function show(
  reactions: Reaction[],
  answer: (body: { emoji: string }, add: boolean) => Reaction[],
  routes: Parameters<typeof installFakeApi>[0] = {},
) {
  const api = installFakeApi({
    "GET /api/v1/emoji": () => ({
      data: [
        {
          emoji: "🦜",
          label: "parrot",
          tags: ["bird"],
          group: "animals-nature",
        },
        {
          emoji: "🚀",
          label: "rocket",
          tags: ["space"],
          group: "travel-places",
        },
      ],
    }),
    "POST /api/v1/comments/:id/reactions": (call) =>
      commentWith(answer(call.body as { emoji: string }, true)),
    "DELETE /api/v1/comments/:id/reactions": (call) =>
      commentWith(answer(call.body as { emoji: string }, false)),
    ...routes,
  });
  restore = api.restore;
  function Host() {
    const [comment, setComment] = useState(commentWith(reactions));
    const toggle = useReactionToggle(comment as never, setComment as never);
    return (
      <>
        <CommentReactions comment={comment as never} reactions={toggle} />
        <CommentMenu
          mine={false}
          onCopyLink={() => {}}
          onEdit={() => {}}
          onDelete={() => {}}
        />
      </>
    );
  }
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
          <Host />
        </MeContext.Provider>
      </TooltipPrimitive.Provider>
    </ToastProvider>,
  );
  return api;
}

test("each chip names its emoji, count and who reacted, with the reader as you, and is pressed when the reader is among them", () => {
  show(
    [
      { emoji: "👍", count: 2, users: [ANA, ME] },
      { emoji: "🎉", count: 1, users: [ANA] },
    ],
    () => [],
  );
  const mine = screen.getByRole("button", { name: "👍 2: Ana and you" });
  expect(mine.getAttribute("aria-pressed")).toBe("true");
  const theirs = screen.getByRole("button", { name: "🎉 1: Ana" });
  expect(theirs.getAttribute("aria-pressed")).toBe("false");
});

test("a click on a chip takes the reader's reaction back, and a click on another's adds it", async () => {
  const api = show(
    [{ emoji: "👍", count: 2, users: [ANA, ME] }],
    ({ emoji }, add) =>
      add
        ? [
            { emoji: "👍", count: 2, users: [ANA, ME] },
            { emoji, count: 1, users: [ME] },
          ]
        : [{ emoji, count: 1, users: [ANA] }],
  );
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "👍 2: Ana and you" }));
  });
  const after = await screen.findByRole("button", { name: "👍 1: Ana" });
  expect(after.getAttribute("aria-pressed")).toBe("false");
  expect(api.writes().map((c) => [c.method, c.path, c.body])).toEqual([
    ["DELETE", "/api/v1/comments/9/reactions", { emoji: "👍" }],
  ]);
  act(() => {
    fireEvent.click(after);
  });
  await waitFor(() =>
    expect(api.writes().map((c) => c.method)).toEqual(["DELETE", "POST"]),
  );
  expect(
    Object.keys(api.writes()[1]?.headers ?? {}).map((h) => h.toLowerCase()),
  ).toContain("idempotency-key");
});

// NOTE: fazer-ai/projects#460. The popover is a row of the six quick reactions, the reader's own
// pressed, then "+", which opens the full emoji picker the project icon uses: any emoji reacts, and
// one picked there becomes a recent pick.
test("the add-reaction popover is a row of the six, the reader's own pressed, and one toggles", async () => {
  const api = show([{ emoji: "👀", count: 1, users: [ME] }], ({ emoji }) => [
    { emoji: "👀", count: 1, users: [ME] },
    { emoji, count: 1, users: [ME] },
  ]);
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
  });
  const row = await screen.findByRole("toolbar", { name: "Reactions" });
  const buttons = within(row).getAllByRole("button");
  expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
    "React with 👍",
    "React with ❤️",
    "React with 😄",
    "React with 🎉",
    "Remove your 👀",
    "React with ✅",
    "More emoji",
  ]);
  expect(buttons.map((b) => b.textContent?.trim())).toEqual([
    "👍",
    "❤️",
    "😄",
    "🎉",
    "👀",
    "✅",
    "",
  ]);
  expect(buttons[4]).toHaveAttribute("aria-pressed", "true");
  expect(buttons[0]).toHaveAttribute("aria-pressed", "false");
  // NOTE: no sentence per emoji: who reacted lives in the chips.
  expect(row.textContent).not.toContain("you");
  await waitFor(() =>
    expect(document.activeElement).toBe(buttons[0] as HTMLElement),
  );
  act(() => {
    fireEvent.click(buttons[3] as HTMLElement);
  });
  await screen.findByRole("button", { name: "🎉 1: you" });
  expect(api.writes().map((c) => [c.method, c.body])).toEqual([
    ["POST", { emoji: "🎉" }],
  ]);
  // NOTE: a quick reaction closes the popover, as a pick from the full picker does.
  await waitFor(() =>
    expect(screen.queryByRole("toolbar", { name: "Reactions" })).toBeNull(),
  );
});

test("arrows move along the row, and Escape closes it back on the trigger", async () => {
  show([], () => []);
  const trigger = screen.getByRole("button", { name: "Add reaction" });
  act(() => {
    fireEvent.click(trigger);
  });
  const row = await screen.findByRole("toolbar", { name: "Reactions" });
  const buttons = within(row).getAllByRole("button");
  await waitFor(() =>
    expect(document.activeElement).toBe(buttons[0] as HTMLElement),
  );
  act(() => {
    fireEvent.keyDown(buttons[0] as HTMLElement, { key: "ArrowRight" });
  });
  expect(document.activeElement).toBe(buttons[1] as HTMLElement);
  act(() => {
    fireEvent.keyDown(buttons[1] as HTMLElement, { key: "ArrowLeft" });
    fireEvent.keyDown(buttons[0] as HTMLElement, { key: "ArrowLeft" });
  });
  expect(document.activeElement).toBe(buttons.at(-1) as HTMLElement);
  act(() => {
    fireEvent.keyDown(document.activeElement as HTMLElement, {
      key: "Escape",
    });
  });
  await waitFor(() =>
    expect(screen.queryByRole("toolbar", { name: "Reactions" })).toBeNull(),
  );
  expect(document.activeElement).toBe(trigger);
});

test('"+" opens the full emoji picker: any emoji reacts, and becomes a recent pick', async () => {
  window.localStorage.removeItem("@app:recent-project-emoji");
  const api = show([], ({ emoji }) => [{ emoji, count: 1, users: [ME] }]);
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
  });
  const more = await screen.findByRole("button", { name: "More emoji" });
  act(() => {
    fireEvent.click(more);
  });
  const search = await screen.findByRole("searchbox", { name: "Search emoji" });
  await waitFor(() => expect(document.activeElement).toBe(search));
  act(() => {
    fireEvent.change(search, { target: { value: "parrot" } });
  });
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "parrot" }));
  });
  await screen.findByRole("button", { name: "🦜 1: you" });
  expect(api.writes().map((c) => [c.method, c.body])).toEqual([
    ["POST", { emoji: "🦜" }],
  ]);
  expect(
    JSON.parse(
      window.localStorage.getItem("@app:recent-project-emoji") ?? "[]",
    ),
  ).toEqual(["🦜"]);
});

// NOTE: Codex r1 on #464. A reaction the server refused is not a recent pick.
test("a pick from the full picker that fails does not become a recent pick", async () => {
  window.localStorage.removeItem("@app:recent-project-emoji");
  const api = show([], () => {
    throw new Error("down");
  });
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
  });
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "More emoji" }));
  });
  const search = await screen.findByRole("searchbox", { name: "Search emoji" });
  act(() => {
    fireEvent.change(search, { target: { value: "parrot" } });
  });
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "parrot" }));
  });
  await waitFor(() => expect(api.writes()).toHaveLength(1));
  await act(async () => {});
  expect(window.localStorage.getItem("@app:recent-project-emoji")).toBeNull();
});

// NOTE: Codex r2 on #464. The popover opens above its trigger, so the full picker keeps one height
// from "+" until it closes: nothing drawn for the first 300ms, the loading cells after, the list
// once it lands, all in the same box.
test("the full picker keeps its height while the emoji load, and shows no loading state for a fast answer", async () => {
  let land: (value: unknown) => void = () => {};
  show([], () => [], {
    "GET /api/v1/emoji": () =>
      new Promise((resolve) => {
        land = resolve;
      }),
  });
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
  });
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "More emoji" }));
  });
  const box = await waitFor(() => {
    const found = document.querySelector<HTMLElement>("[data-emoji-body]");
    if (!found) throw new Error("no picker body");
    return found;
  });
  expect(box).toHaveClass("h-72");
  expect(within(box).queryByText("Loading...")).toBeNull();
  await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
  expect(within(box).getByText("Loading...")).toBeInTheDocument();
  await act(async () => {
    land({
      data: [
        { emoji: "🦜", label: "parrot", tags: [], group: "animals-nature" },
      ],
    });
  });
  const after = document.querySelector<HTMLElement>("[data-emoji-body]");
  expect(after).toHaveClass("h-72");
  expect(
    within(after as HTMLElement).getByRole("button", { name: "parrot" }),
  ).toBeInTheDocument();
});

// NOTE: Codex r4 on #464. Every emoji the reader already reacted with is pressed in the full picker
// too, so picking one there reads as taking it back.
test("the full picker presses every emoji the reader already reacted with", async () => {
  show(
    [
      { emoji: "🦜", count: 1, users: [ME] },
      { emoji: "🚀", count: 1, users: [ANA] },
    ],
    () => [],
  );
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "Add reaction" }));
  });
  act(() => {
    fireEvent.click(screen.getByRole("button", { name: "More emoji" }));
  });
  const parrot = await screen.findByRole("button", { name: "parrot" });
  expect(parrot).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "rocket" })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
});

// NOTE: fazer-ai/projects#460. Chips draw whatever emoji the server lists, in its order.
test("chips draw any emoji, in the order the server lists them", () => {
  show(
    [
      { emoji: "🦜", count: 1, users: [ANA] },
      { emoji: "👍🏽", count: 2, users: [ANA, ME] },
    ],
    () => [],
  );
  expect(
    screen
      .getAllByRole("button", { name: /^(🦜|👍🏽) / })
      .map((b) => b.getAttribute("aria-label")),
  ).toEqual(["🦜 1: Ana", "👍🏽 2: Ana and you"]);
});

// NOTE: fazer-ai/projects#474. The comment's "⋯" has no React entry: the row is the one way to react.
test("the comment's menu offers no React entry", async () => {
  show([{ emoji: "👍", count: 1, users: [ME] }], () => []);
  const trigger = screen.getByRole("button", { name: "Comment actions" });
  act(() => {
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
  });
  const menu = await screen.findByRole("menu");
  expect(
    within(menu).queryByRole("menuitem", { name: /React|Reagir/ }),
  ).toBeNull();
  expect(screen.queryAllByRole("menuitemcheckbox")).toEqual([]);
});

// NOTE: who reacted is a popover (the issue: a tooltip has no touch route): hover and focus show the
// names; a tap on touch opens them with the toggle inside, instead of toggling blind.
test("who reacted shows on hover and focus, and a tap on touch opens it with the toggle", async () => {
  const api = show([{ emoji: "👍", count: 1, users: [ANA] }], ({ emoji }) => [
    { emoji, count: 2, users: [ANA, ME] },
  ]);
  const chip = screen.getByRole("button", { name: "👍 1: Ana" });
  act(() => {
    fireEvent.pointerEnter(chip, { pointerType: "mouse" });
  });
  expect(await screen.findByText("Ana")).toBeInTheDocument();
  act(() => {
    fireEvent.pointerLeave(chip, { pointerType: "mouse" });
  });
  await waitFor(() => expect(screen.queryByText("Ana")).toBeNull());
  act(() => {
    fireEvent.pointerDown(chip, { pointerType: "touch" });
    fireEvent.click(chip);
  });
  const inside = await screen.findByRole("button", { name: "React with 👍" });
  expect(api.writes()).toEqual([]);
  act(() => {
    fireEvent.click(inside);
  });
  await screen.findByRole("button", { name: "👍 2: Ana and you" });
  expect(api.writes().map((c) => [c.method, c.body])).toEqual([
    ["POST", { emoji: "👍" }],
  ]);
});

test("keyboard focus on a chip shows who reacted", async () => {
  show([{ emoji: "👍", count: 1, users: [ANA] }], () => []);
  const chip = screen.getByRole("button", { name: "👍 1: Ana" });
  act(() => {
    chip.focus();
  });
  expect(await screen.findByText("Ana")).toBeInTheDocument();
});
