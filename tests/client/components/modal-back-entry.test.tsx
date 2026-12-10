/// <reference lib="dom" />

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { useContext, useEffect, useRef } from "react";
import { type Location, MemoryRouter, Route, Routes } from "react-router";
import { Modal, useModalController } from "@/client/components/Modal";
import { DrawnBehindPanel } from "@/client/components/ViewRoutes";
import {
  DrawnBehindPanelContext,
  followHistoryEntry,
} from "@/client/lib/unsavedGuard";

// NOTE: fazer-ai/projects#430. A dirty modal protects the history entry of the location it is drawn
// at, and that location moves with it: a project's comments sheet with a draft, typed at
// `/p/1#c-N` (reached from the bell of a task panel opened over `/p/1#comentarios`), is drawn under
// the panel at `/p/1#comentarios` again after `history.go(-2)`. Its guard stayed on `#c-N`'s entry,
// so once the panel closed with Back the sheet's entry had no sentinel above it and the next Back
// left the draft with no question.

afterEach(() => cleanup());

// NOTE: happy-dom keeps no `history.state` and fires popstate synchronously (see
// unsavedGuard.test.ts), so the guard runs on a double whose entries carry the router's keys and
// whose traversals land on a timer, as in a browser.
function installFakeHistory(entries: { route: string; key: string }[]) {
  const stack: unknown[] = [...entries];
  let index = stack.length - 1;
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
      fake.go(-1);
    },
    go(delta: number) {
      setTimeout(() => {
        index = Math.min(Math.max(index + delta, 0), stack.length - 1);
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
  return {
    go: (delta: number) => fake.go(delta),
    route: () => (stack[index] as { route?: string } | null)?.route ?? null,
    isSentinel: () =>
      !!(stack[index] as Record<string, unknown> | null)?.__unsavedBackGuard,
    restore() {
      if (original) Object.defineProperty(window, "history", original);
    },
  };
}

const nextTimer = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  await nextTimer();
  await nextTimer();
};

function DirtySheet() {
  const modal = useModalController();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    modal.open();
  }, [modal]);
  return (
    <Modal modal={modal} title="Comments" unsavedChanges>
      <p>draft</p>
    </Modal>
  );
}

// NOTE: the page's routes drawn at a location the test names, the way `ViewRoutes` draws the view
// behind a task panel at the panel's `backgroundLocation` and names that entry for the page's
// modals (`behind`).
function Page({
  at,
  behind,
}: {
  at: Pick<Location, "pathname" | "hash" | "key">;
  behind?: string;
}) {
  return (
    <MemoryRouter>
      <DrawnBehindPanelContext.Provider value={behind}>
        <Routes location={{ ...at, search: "", state: null }}>
          <Route path="/p/:id" element={<DirtySheet />} />
        </Routes>
      </DrawnBehindPanelContext.Provider>
    </MemoryRouter>
  );
}

function discardAsked() {
  return Array.from(document.querySelectorAll('[role="dialog"]')).some(
    (dialog) => dialog.textContent?.includes("Discard changes?"),
  );
}

test("a sheet's draft drawn again under a task panel keeps its Back guard once the panel closes", async () => {
  const fake = installFakeHistory([
    { route: "/p/1#comentarios", key: "thread" },
    { route: "/t/7", key: "task" },
    { route: "/p/1#c-9", key: "comment" },
  ]);
  try {
    const sheetAt = { pathname: "/p/1", hash: "#c-9", key: "comment" };
    const view = render(<Page at={sheetAt} />);
    await settle();
    expect(fake.isSentinel()).toBe(true);

    // NOTE: two entries at once, to the task panel, whose view behind is the thread's entry.
    fake.go(-2);
    await settle();
    expect(fake.route()).toBe("/t/7");
    const thread = { pathname: "/p/1", hash: "#comentarios", key: "thread" };
    view.rerender(<Page at={thread} behind="thread" />);
    await settle();
    expect(discardAsked()).toBe(false);

    // NOTE: the panel closes with Back; the router reports the landing.
    fake.go(-1);
    await settle();
    view.rerender(<Page at={thread} />);
    act(() => followHistoryEntry());
    expect(fake.route()).toBe("/p/1#comentarios");
    expect(fake.isSentinel()).toBe(true);

    fake.go(-1);
    await act(settle);
    expect(discardAsked()).toBe(true);
    expect(fake.route()).toBe("/p/1#comentarios");
  } finally {
    cleanup();
    await settle();
    fake.restore();
  }
});

// NOTE: what `ViewRoutes` hands the page: the entry of the panel's view behind it, and nothing with no
// panel open (a task's address with no view behind, or any other page).
test("the page under a task panel is told the entry of the view it is drawn at, and nothing without a panel", () => {
  const seen: (string | undefined)[] = [];
  function Probe() {
    seen.push(useContext(DrawnBehindPanelContext));
    return null;
  }
  const at = (location: Partial<Location>) => (
    <DrawnBehindPanel
      location={{
        pathname: "/",
        search: "",
        hash: "",
        state: null,
        key: "here",
        ...location,
      }}
    >
      <Probe />
    </DrawnBehindPanel>
  );
  const view = render(
    at({
      pathname: "/t/7",
      key: "task",
      state: {
        backgroundLocation: {
          pathname: "/p/1",
          search: "",
          hash: "#comentarios",
          state: null,
          key: "thread",
        },
      },
    }),
  );
  view.rerender(at({ pathname: "/t/7", key: "deep" }));
  view.rerender(at({ pathname: "/p/1", key: "page" }));
  expect(seen).toEqual(["thread", undefined, undefined]);
});
