/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import {
  type Location,
  MemoryRouter,
  NavigationType,
  Route,
  Routes,
  useLocation,
  useNavigationType,
} from "react-router";
import {
  backgroundLocationOf,
  matchTaskPath,
  TaskNavigationProvider,
  taskPath,
  useOpenTask,
} from "@/client/lib/taskLinks";

let open: ((id: string | number) => void) | null = null;
let seen: { location: Location; type: NavigationType } | null = null;

function Probe() {
  open = useOpenTask();
  seen = { location: useLocation(), type: useNavigationType() };
  return null;
}

function renderAt(entry: string | { pathname: string; state?: unknown }) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Probe />
    </MemoryRouter>,
  );
}

describe("task links", () => {
  afterEach(() => {
    cleanup();
    open = null;
    seen = null;
  });

  test("paths", () => {
    expect(taskPath(12)).toBe("/t/12");
    expect(matchTaskPath("/t/12")).toBe("12");
    expect(matchTaskPath("/proximas")).toBeNull();
  });

  test("from a view, opening pushes the task with that view behind it", () => {
    renderAt("/proximas?x=1");
    act(() => open?.(42));
    expect(seen?.type).toBe(NavigationType.Push);
    expect(seen?.location.pathname).toBe("/t/42");
    const background = seen ? backgroundLocationOf(seen.location) : undefined;
    expect(background?.pathname).toBe("/proximas");
    expect(background?.search).toBe("?x=1");
  });

  test("from a task, opening another replaces it and keeps the same view", () => {
    renderAt("/proximas");
    act(() => open?.(42));
    act(() => open?.(43));
    expect(seen?.type).toBe(NavigationType.Replace);
    expect(seen?.location.pathname).toBe("/t/43");
    const background = seen ? backgroundLocationOf(seen.location) : undefined;
    expect(background?.pathname).toBe("/proximas");
  });

  test("a stray background outside a task path is ignored", () => {
    renderAt({
      pathname: "/proximas",
      state: { backgroundLocation: { pathname: "/" } },
    });
    expect(
      seen ? backgroundLocationOf(seen.location) : "unset",
    ).toBeUndefined();
  });
});

// Round 32 review, findings 2 and 3. `ViewRoutes` renders `TaskNavigationProvider` ABOVE its own
// `<Routes location={backgroundLocation}>` override, and everything under that override -- `Layout`,
// the quick capture toast, the search box, a keyboard shortcut -- has its OWN `useLocation()`
// report the BACKGROUND view, never the true URL, while a task panel is open. This harness
// reproduces exactly that nesting (a real `<Routes>` override between the provider and the
// consumer) so a regression here fails the same way the real bug did, not a simplified stand-in for
// it. `EntryPoint` below stands for every one of the real call sites: a `<TaskRow>` click, the quick
// capture toast's "Open", `TaskSearchBox`'s pick, and a keyboard shortcut -- none of them is retested
// individually because they all reduce to the exact same `useOpenTask()` call proven here (see
// `taskMutations-fence`-style reasoning: one shared chokepoint needs one proof, not four copies of
// it); `known callers all funnel through useOpenTask` below is what keeps that reduction honest.
describe("round 32 review: guarded, location-correct navigation from ANY entry point", () => {
  let innerLocation: Location | null = null;
  let openFromEntryPoint: ((id: string | number) => void) | null = null;

  function EntryPoint() {
    // NOTE: this is what a toast/shortcut/search box rendered inside `Layout` sees when it calls
    // `useLocation()` ITSELF -- the background view, per the override above it -- which is exactly
    // the trap `useOpenTask()` must NOT fall into.
    innerLocation = useLocation();
    openFromEntryPoint = useOpenTask();
    return null;
  }

  // NOTE: mirrors `ViewRoutes` exactly: ONE `useLocation()` call (here, inside `Inner`) feeds both
  // the `<Routes location={...}>` override AND, via `Probe` rendered as its sibling at the SAME
  // tree depth (same router context), what the test observes as the TRUE location. Computing the
  // override eagerly in `Harness`'s own render (before any child has mounted) would read a location
  // from nowhere; it has to happen inside a component actually rendered under `<MemoryRouter>`.
  function Inner({ guard }: { guard: (action: () => void) => void }) {
    const guardRef = useRef(guard);
    guardRef.current = guard;
    const location = useLocation();
    return (
      <TaskNavigationProvider guardRef={guardRef}>
        <Routes location={backgroundLocationOf(location) ?? location}>
          <Route path="*" element={<EntryPoint />} />
        </Routes>
      </TaskNavigationProvider>
    );
  }

  function Harness({
    guard,
    entry,
  }: {
    guard: (action: () => void) => void;
    entry: string | { pathname: string; state?: unknown };
  }) {
    return (
      <MemoryRouter initialEntries={[entry]}>
        <Probe />
        <Inner guard={guard} />
      </MemoryRouter>
    );
  }

  afterEach(() => {
    cleanup();
    innerLocation = null;
    openFromEntryPoint = null;
  });

  const runImmediately = (action: () => void) => action();

  test.each([
    {
      name: "no panel open: pushes the task with the current view behind it",
      entry: "/proximas?x=1",
      guard: runImmediately,
      expectType: NavigationType.Push,
      expectBackground: "/proximas",
    },
    {
      name: "a panel is ALREADY open: replaces it, even though the entry point's OWN useLocation() reports the background",
      entry: {
        pathname: "/t/42",
        state: { backgroundLocation: { pathname: "/proximas" } },
      },
      guard: runImmediately,
      expectType: NavigationType.Replace,
      expectBackground: "/proximas",
    },
  ])("$name", ({ entry, guard, expectType, expectBackground }) => {
    render(<Harness guard={guard} entry={entry} />);
    // Sanity check the trap is actually armed: the entry point's own location must NOT be `/t/...`
    // for this to be a meaningful test of reading the outer, true one instead.
    expect(matchTaskPath(innerLocation?.pathname ?? "")).toBeNull();

    act(() => openFromEntryPoint?.(99));

    expect(seen?.type).toBe(expectType);
    expect(seen?.location.pathname).toBe("/t/99");
    const background = seen ? backgroundLocationOf(seen.location) : undefined;
    expect(background?.pathname).toBe(expectBackground);
  });

  test("a guard that defers the action (an unsaved-changes confirmation still pending) blocks navigation entirely", () => {
    let deferredAction: (() => void) | null = null;
    const deferGuard = (action: () => void) => {
      deferredAction = action;
    };
    render(
      <Harness
        guard={deferGuard}
        entry={{
          pathname: "/t/1",
          state: { backgroundLocation: { pathname: "/proximas" } },
        }}
      />,
    );

    act(() => openFromEntryPoint?.(2));
    // The guard captured the action instead of running it: no navigation happened.
    expect(seen?.location.pathname).toBe("/t/1");

    // Confirming ("Discard") is what actually runs it.
    act(() => deferredAction?.());
    expect(seen?.location.pathname).toBe("/t/2");
    expect(seen?.type).toBe(NavigationType.Replace);
  });

  test("a guard that rejects the action (Keep editing) leaves the open task untouched", () => {
    const rejectGuard = (_action: () => void) => {
      // "Keep editing": never calls `_action`.
    };
    render(
      <Harness
        guard={rejectGuard}
        entry={{
          pathname: "/t/1",
          state: { backgroundLocation: { pathname: "/proximas" } },
        }}
      />,
    );

    act(() => openFromEntryPoint?.(2));
    expect(seen?.location.pathname).toBe("/t/1");
  });
});

// The "one chokepoint" argument above only holds while every real entry point actually calls
// through it. Rather than re-testing each one's own UI (a toast click, a search pick, a row
// action), this pins the cheaper, more durable invariant: each file imports `useOpenTask` from
// `@/client/lib/taskLinks` rather than rolling its own `navigate(taskPath(...))`.
//
// `TaskRow.tsx` is NOT in this list on purpose: it renders a real `<Link>` (so a row's title can be
// opened in a new tab), computing the same background/replace state `useOpenTask` would inline,
// with its own `useLocation()` -- correct there because a `<TaskRow>` only ever renders as a CHILD
// of the `<Routes>` override, same as `TaskLinks.tsx` (the task's own related-links, also excluded,
// also rendered inside the panel and already covered by round 2's review). Neither is a caller
// `useOpenTask()` needs to reach.
describe("known callers all funnel through useOpenTask", () => {
  test.each([
    "src/client/components/tasks/useQuickCaptureSubmit.ts",
    "src/client/components/tasks/useTaskActions.ts",
    "src/client/components/tasks/TaskSearchField.tsx",
  ])("%s imports useOpenTask from taskLinks", async (relPath) => {
    const source = await Bun.file(relPath).text();
    expect(source).toMatch(
      /import\s*\{[^}]*\buseOpenTask\b[^}]*\}\s*from\s*["']@\/client\/lib\/taskLinks["']/,
    );
  });
});
