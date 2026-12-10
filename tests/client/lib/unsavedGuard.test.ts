/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { renderHook } from "@testing-library/react";
import {
  acquireBeforeUnload,
  afterHistorySettles,
  followHistoryEntry,
  nextBackOrder,
  pushBackBlocker,
  useBackGuard,
  waitForBackGuardSettled,
} from "@/client/lib/unsavedGuard";

const releases: (() => void)[] = [];

function track(release: () => void): () => void {
  releases.push(release);
  return release;
}

afterEach(() => {
  while (releases.length) releases.pop()?.();
});

function beforeUnloadIsArmed(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

// happy-dom does not implement `history.state` (it stays null across pushState)
// and its `back()` dispatches popstate synchronously, so the sentinel state
// machine is invisible to it: every assertion below would pass against a broken
// implementation. This double models the only two things the race depends on,
// state that survives a push and a back() whose popstate lands LATER, and it is
// calibrated against Chrome, where the unfixed module fired the second blocker
// with nobody pressing Back.
function installFakeHistory() {
  // Seeded with a real route BELOW the current one: a second cleanup traversal
  // for a single sentinel lands there, which is what "the app navigated itself
  // away" looks like.
  const stack: unknown[] = [
    { route: "previous", key: "previous" },
    { route: "current", key: "current" },
  ];
  let index = 1;
  let backCalls = 0;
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
      backCalls += 1;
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
  return {
    backCalls: () => backCalls,
    // NOTE: a traversal nobody in this module asked for: the reader's Back (-1) or Forward (+1), or
    // the router's `navigate(-1)`. It lands on a timer, like `back()`, and is not counted there.
    traverse(delta: number) {
      setTimeout(() => {
        index = Math.min(Math.max(index + delta, 0), stack.length - 1);
        window.dispatchEvent(new Event("popstate"));
      }, 0);
    },
    route: () => (stack[index] as { route?: string } | null)?.route ?? null,
    restore() {
      if (original) Object.defineProperty(window, "history", original);
    },
  };
}

// NOTE: Two timer turns, not a guessed delay. The fake's `back()` lands on a timer, and the guard
// defers `afterHistorySettles` callbacks to one more timer queued from inside that landing. Timers
// run in the order they are due, ties in the order they were queued: the first turn here is queued
// after the landing, so it runs after it, and the second is queued after the callback's timer, so
// it runs after that. A fixed 10ms wait lost this race on a loaded machine, where the landing ran
// late and the 10ms timer came due before the callback's timer was even queued
// (fazer-ai/projects#96).
const nextTimer = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  await nextTimer();
  await nextTimer();
};

// NOTE: Codex r3 on #162, measured in Chrome. The router renders a landing synchronously from its
// own popstate listener, and `NavGuardProvider` then records the new entry (`followHistoryEntry`).
// The guard's listener has to run first, or a traversal to another entry reads as a Back on it.
// Listeners on `window` run in the order they were added, so the guard adds its own when the module
// loads, before any router; this test comes first in the file so it is the first to arm the trap.
test("the guard reads a traversal before a router listener added after it loaded", async () => {
  const fake = installFakeHistory();
  const router = () => followHistoryEntry();
  window.addEventListener("popstate", router);
  try {
    const fired: string[] = [];
    const removePage = pushBackBlocker(() => fired.push("page"), 0);
    window.history.pushState({ route: "task", key: "task" }, "");
    followHistoryEntry();
    fake.traverse(-1);
    await settle();
    expect(fired).toEqual([]);
    expect(fake.route()).toBe("current");
    removePage();
    await settle();
  } finally {
    window.removeEventListener("popstate", router);
    fake.restore();
  }
});

// `history.back()` is asynchronous. A disarm and a re-arm in the same tick
// (closing one dirty modal straight into another) both finish before the
// traversal is processed, and the queued pop must not be read as a user Back.
describe("re-arming before the cleanup pop lands", () => {
  test("does not fire the new blocker on its own", async () => {
    const fake = installFakeHistory();
    try {
      const fired: string[] = [];
      const removeFirst = pushBackBlocker(() => fired.push("first"));
      // same tick: the first guard goes away and a second one takes its place
      removeFirst();
      const removeSecond = pushBackBlocker(() => fired.push("second"));

      await settle();
      expect(fired).toEqual([]);

      removeSecond();
      await settle();
    } finally {
      fake.restore();
    }
  });

  // The pending-pop bookkeeping must not outlive the traversal that created it,
  // or it swallows the next real Back instead: the failure mode the previous
  // detach-before-back design existed to avoid.
  test("a later real Back still reaches the blocker", async () => {
    const fake = installFakeHistory();
    try {
      const fired: string[] = [];
      const removeFirst = pushBackBlocker(() => fired.push("first"));
      removeFirst();
      const removeSecond = pushBackBlocker(() => fired.push("second"));
      await settle();

      window.history.back();
      await settle();
      expect(fired).toEqual(["second"]);

      removeSecond();
      await settle();
    } finally {
      fake.restore();
    }
  });
});

// Only ONE traversal may be queued per sentinel. A second back() for the same
// sentinel pops a REAL history entry: measured in Chrome, the app navigated
// itself off /admin without anyone asking.
describe("disarm, re-arm and disarm inside the traversal window", () => {
  test("queues a single cleanup traversal", async () => {
    const fake = installFakeHistory();
    try {
      const removeFirst = pushBackBlocker(() => undefined);
      removeFirst();
      const removeSecond = pushBackBlocker(() => undefined);
      removeSecond();

      await settle();

      expect(fake.backCalls()).toBe(1);
      // Still on the route it started from: no real entry was consumed.
      expect(fake.route()).toBe("current");
    } finally {
      fake.restore();
    }
  });
});

// A close that also navigates (the task panel, whose open state is the URL) has to
// wait for the guard's cleanup traversal: navigating while it is queued either
// buries the sentinel under the new entry or has the traversal pop the new entry.
describe("afterHistorySettles", () => {
  test("runs right away when no cleanup is queued", () => {
    const ran: string[] = [];
    afterHistorySettles(() => ran.push("now"));
    expect(ran).toEqual(["now"]);
  });

  test("waits for the cleanup traversal of a released guard to land", async () => {
    const fake = installFakeHistory();
    try {
      const remove = pushBackBlocker(() => undefined);
      remove();
      const routes: (string | null)[] = [];
      afterHistorySettles(() => routes.push(fake.route()));
      // The sentinel is still the current entry: the traversal has not landed.
      expect(routes).toEqual([]);

      await settle();
      expect(routes).toEqual(["current"]);
      expect(fake.backCalls()).toBe(1);
    } finally {
      fake.restore();
    }
  });

  test("runs after the other popstate listeners (the router's) have taken the landing in", async () => {
    const fake = installFakeHistory();
    const seen: string[] = [];
    const router = () => seen.push("router");
    try {
      const remove = pushBackBlocker(() => undefined);
      remove();
      window.addEventListener("popstate", router);
      afterHistorySettles(() => seen.push("callback"));
      await settle();
      expect(seen).toEqual(["router", "callback"]);
    } finally {
      window.removeEventListener("popstate", router);
      fake.restore();
    }
  });

  // NOTE: fazer-ai/projects#96. A loaded machine, reproduced: the thread is busy for longer than a
  // guessed settle delay right after the guard releases, so the landing and the settle come due
  // together and only their order decides the test.
  test("the callback still runs before the settle when the landing itself runs late", async () => {
    const fake = installFakeHistory();
    try {
      const remove = pushBackBlocker(() => undefined);
      remove();
      const routes: (string | null)[] = [];
      afterHistorySettles(() => routes.push(fake.route()));
      const settled = settle();
      const busyUntil = performance.now() + 30;
      while (performance.now() < busyUntil) {
        // NOTE: Holding the thread, as other processes do on a loaded machine.
      }
      await settled;
      expect(routes).toEqual(["current"]);
    } finally {
      fake.restore();
    }
  });

  test("a cancelled wait never runs", async () => {
    const fake = installFakeHistory();
    try {
      const remove = pushBackBlocker(() => undefined);
      remove();
      const ran: string[] = [];
      const cancel = afterHistorySettles(() => ran.push("late"));
      cancel();
      await settle();
      expect(ran).toEqual([]);
    } finally {
      fake.restore();
    }
  });
});

// Back has to address the modal the user is LOOKING at, which is the one opened
// last. Registration order is when each modal turned dirty, which is a different
// thing: an outer modal going dirty after an inner one already is would answer
// Back, and discarding it unmounts the inner form with the changes still in it.
describe("blocker order follows modal open order", () => {
  test("the modal opened last answers Back, whatever the dirty order was", () => {
    const fired: string[] = [];
    const outerOrder = nextBackOrder(); // outer modal opens first
    const innerOrder = nextBackOrder(); // inner modal opens on top of it

    // ...but the INNER one is the first to become dirty
    track(pushBackBlocker(() => fired.push("inner"), innerOrder));
    track(pushBackBlocker(() => fired.push("outer"), outerOrder));

    window.dispatchEvent(new Event("popstate"));

    expect(fired).toEqual(["inner"]);
  });

  test("without an explicit order it stays last-registered-wins", () => {
    const fired: string[] = [];
    track(pushBackBlocker(() => fired.push("first")));
    track(pushBackBlocker(() => fired.push("second")));

    window.dispatchEvent(new Event("popstate"));

    expect(fired).toEqual(["second"]);
  });
});

describe("acquireBeforeUnload", () => {
  test("prevents the unload while armed, and stops once released", () => {
    expect(beforeUnloadIsArmed()).toBe(false);

    const release = track(acquireBeforeUnload());
    expect(beforeUnloadIsArmed()).toBe(true);

    release();
    expect(beforeUnloadIsArmed()).toBe(false);
  });

  // Two dirty forms at once: whichever closes first must not disarm the other.
  test("is ref-counted across several holders", () => {
    const first = track(acquireBeforeUnload());
    const second = track(acquireBeforeUnload());

    first();
    expect(beforeUnloadIsArmed()).toBe(true);

    second();
    expect(beforeUnloadIsArmed()).toBe(false);
  });

  test("a release is idempotent, so it cannot drive the count negative", () => {
    const first = track(acquireBeforeUnload());
    const second = track(acquireBeforeUnload());

    first();
    first();
    first();
    expect(beforeUnloadIsArmed()).toBe(true);

    second();
    expect(beforeUnloadIsArmed()).toBe(false);
  });
});

describe("pushBackBlocker", () => {
  test("pushes one sentinel entry and notifies on Back", () => {
    const seen: string[] = [];
    track(pushBackBlocker(() => seen.push("first")));

    expect(window.history.state?.__unsavedBackGuard).toBe(true);

    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(seen).toEqual(["first"]);
  });

  test("re-arms after a Back, so dismissing the prompt keeps the trap", () => {
    const seen: string[] = [];
    track(pushBackBlocker(() => seen.push("first")));

    window.dispatchEvent(new PopStateEvent("popstate"));
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(seen).toEqual(["first", "first"]);
    expect(window.history.state?.__unsavedBackGuard).toBe(true);
  });

  // Stacked modals: Back addresses the innermost one.
  test("notifies the topmost blocker only, LIFO", () => {
    const seen: string[] = [];
    track(pushBackBlocker(() => seen.push("outer")));
    const removeInner = track(pushBackBlocker(() => seen.push("inner")));

    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(seen).toEqual(["inner"]);

    removeInner();
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(seen).toEqual(["inner", "outer"]);
  });

  test("a removed blocker stops being notified", () => {
    const seen: string[] = [];
    const remove = track(pushBackBlocker(() => seen.push("first")));

    remove();
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(seen).toEqual([]);
  });

  // REGRESSION: disarm() pops its own sentinel, which fires a popstate. If the
  // listener were detached after that call (or guarded by an "ignore next"
  // flag), the cleanup pop would leak into the NEXT real Back press and swallow
  // it — the trap would then miss the first Back after any modal closes.
  test("the cleanup pop does not swallow the next Back", () => {
    const seen: string[] = [];
    const removeFirst = track(pushBackBlocker(() => seen.push("first")));
    removeFirst();

    track(pushBackBlocker(() => seen.push("second")));
    window.dispatchEvent(new PopStateEvent("popstate"));

    expect(seen).toEqual(["second"]);
  });
});

// REGRESSION: `bun test` preloads ONE happy-dom `window` for the whole process, and Bun runs the
// whole unit suite in that one process too, so a disarm() left mid-flight when a test ends is not
// that test's own problem: its `history.back()` is asynchronous against the REAL happy-dom window
// (unlike the calibrated `installFakeHistory()` fake above), with no bound this module can observe,
// and when there is nothing behind the sentinel to navigate back to it never fires `popstate` at
// all. Left unresolved, that traversal's `cleanupPopPending` flag survives into whichever test runs
// next — in this file or another — and swallows that test's own, unrelated Back press as if it were
// this disarm's cleanup landing late. Measured: `bun test --randomize --seed=3` reproduced exactly
// this, sourced in an AdminAgentsPage.test.tsx test (the test now lives in
// SettingsAgentsPage.test.tsx) that leaves a dirty modal mounted on purpose, corrupting Modal.test.tsx's "Back addresses the modal opened last, dirty from the start" several
// files later in the same process. `tests/setup.ts` awaits `waitForBackGuardSettled()` after every
// test so this can never cross a test boundary; this pins the mechanism directly.
describe("waitForBackGuardSettled", () => {
  test("forces a clean state when the expected popstate never lands, so a later Back is not swallowed", async () => {
    const originalBack = window.history.back.bind(window.history);
    // Models happy-dom's own "nothing behind the sentinel to navigate back to" branch, which
    // settles the attempt without ever dispatching popstate (measured against the real global
    // window, not a fake: `window.history.state` was still the sentinel's the instant after a
    // real `back()` call returned).
    window.history.back = () => undefined;
    try {
      const seen: string[] = [];
      const removeFirst = pushBackBlocker(() => seen.push("first"));
      removeFirst(); // disarm(): cleanupPopPending=true, and the stubbed back() above never settles it on its own.

      await waitForBackGuardSettled();

      track(pushBackBlocker(() => seen.push("second")));
      window.dispatchEvent(new PopStateEvent("popstate"));

      expect(seen).toEqual(["second"]);
    } finally {
      window.history.back = originalBack;
    }
  });
});

// NOTE: Codex r2 on #162. A guard protects the history entry it was registered on, the way the
// router keys an entry (`history.state.key`, which the sentinel copies). A page form dirty at
// /settings/profile and a task panel opened over it at /t/:id are two entries: Back from the panel
// is the panel's to answer, and landing back on the page's own sentinel from above is arriving at
// the page, not leaving it.
describe("a guard answers Back only on the entry it protects", () => {
  test("a dirty page, a task opened over it and edited: Back asks the panel, Discard closes it, and the page is still guarded", async () => {
    const fake = installFakeHistory();
    try {
      const fired: string[] = [];
      const removePage = pushBackBlocker(() => fired.push("page"), 0);
      // NOTE: the router pushes the task's entry over the page's sentinel.
      window.history.pushState({ route: "task", key: "task" }, "");
      followHistoryEntry();
      const removePanel = pushBackBlocker(
        () => fired.push("panel"),
        nextBackOrder(),
      );

      fake.traverse(-1);
      await settle();
      expect(fired).toEqual(["panel"]);
      expect(fake.route()).toBe("task");

      // NOTE: Discard: the panel's guard goes, and the panel navigates back once that settles.
      removePanel();
      await settle();
      expect(fake.route()).toBe("task");
      fake.traverse(-1);
      await settle();
      expect(fake.route()).toBe("current");
      expect(fired).toEqual(["panel"]);

      fake.traverse(-1);
      await settle();
      expect(fired).toEqual(["panel", "page"]);
      expect(fake.route()).toBe("current");

      removePage();
      await settle();
    } finally {
      fake.restore();
    }
  });

  test("a clean task opened over a dirty page: Back goes back to the page without asking, and Forward reopens it without asking", async () => {
    const fake = installFakeHistory();
    try {
      const fired: string[] = [];
      const removePage = pushBackBlocker(() => fired.push("page"), 0);
      window.history.pushState({ route: "task", key: "task" }, "");
      followHistoryEntry();

      fake.traverse(-1);
      await settle();
      expect(fired).toEqual([]);
      expect(fake.route()).toBe("current");

      fake.traverse(1);
      await settle();
      expect(fired).toEqual([]);
      expect(fake.route()).toBe("task");

      removePage();
      await settle();
    } finally {
      fake.restore();
    }
  });
});

// NOTE: Codex r3 on #162. The page guard stands up again, after a leave that went nowhere, while a
// task panel is the current entry; it still protects the page's entry below, not the task's.
describe("a guard registered for an entry other than the current one", () => {
  test("a page guard stood up again under a panel: closing the panel asks nothing, and Back on the page asks the page", async () => {
    const fake = installFakeHistory();
    try {
      const fired: string[] = [];
      window.history.pushState({ route: "task", key: "task" }, "");
      followHistoryEntry();
      const removePanel = pushBackBlocker(
        () => fired.push("panel"),
        nextBackOrder(),
      );
      const removePage = pushBackBlocker(
        () => fired.push("page"),
        0,
        "current",
      );

      // NOTE: the panel's Discard, then its `navigate(-1)` back to the page.
      removePanel();
      await settle();
      expect(fake.route()).toBe("task");
      fake.traverse(-1);
      await settle();
      followHistoryEntry();
      expect(fired).toEqual([]);
      expect(fake.route()).toBe("current");

      fake.traverse(-1);
      await settle();
      expect(fired).toEqual(["page"]);
      expect(fake.route()).toBe("current");

      removePage();
      await settle();
    } finally {
      fake.restore();
    }
  });
});

describe("useBackGuard", () => {
  test("hands the entry it is given to its blocker: registered from a task for the page below, it puts no sentinel over the task", async () => {
    const fake = installFakeHistory();
    try {
      window.history.pushState({ route: "task", key: "task" }, "");
      followHistoryEntry();
      const hook = renderHook(() =>
        useBackGuard(true, () => undefined, 0, "current"),
      );
      expect(
        (window.history.state as Record<string, unknown>).__unsavedBackGuard,
      ).toBeUndefined();
      hook.unmount();
      await settle();
    } finally {
      fake.restore();
    }
  });
});

// NOTE: an entry react-router never wrote state for (the one a page load lands on) is its
// "default" key, which is what the view's `backgroundLocation` carries there.
test("an entry with no state is the 'default' entry, as the router keys it", async () => {
  const fake = installFakeHistory();
  try {
    window.history.pushState(null, "");
    followHistoryEntry();
    const remove = pushBackBlocker(() => undefined, 0, "default");
    expect(
      (window.history.state as Record<string, unknown>).__unsavedBackGuard,
    ).toBe(true);
    remove();
    await settle();
  } finally {
    fake.restore();
  }
});
