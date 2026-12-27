import { createContext, useEffect, useRef } from "react";

// Browser-level guards against losing typed input, kept as module-level state on
// purpose: the listeners have to outlive any single component and compose across
// several simultaneously-dirty forms, which per-component state cannot do.
//
// Two independent, ref-counted mechanisms:
//   - the native "Leave site?" prompt (refresh, tab close, external navigation);
//   - a Back-button trap, since inside an SPA the browser's Back never triggers
//     that native prompt.

const isBrowser = typeof window !== "undefined";

let beforeUnloadCount = 0;

function onBeforeUnload(event: BeforeUnloadEvent) {
  // NOTE: both lines are needed. preventDefault() is the modern contract;
  // returnValue is what older engines still read. The browser shows its own
  // wording either way — a custom message has been ignored for a decade.
  event.preventDefault();
  event.returnValue = "";
}

// Arms the native unload prompt. Returns the release function; the listener is
// attached on the first acquire and removed on the last release, so several
// dirty forms cannot detach each other's guard.
export function acquireBeforeUnload(): () => void {
  if (!isBrowser) return () => undefined;
  beforeUnloadCount += 1;
  if (beforeUnloadCount === 1) {
    window.addEventListener("beforeunload", onBeforeUnload);
    tellUnsaved(true);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    beforeUnloadCount -= 1;
    if (beforeUnloadCount === 0) {
      window.removeEventListener("beforeunload", onBeforeUnload);
      tellUnsaved(false);
    }
  };
}

// NOTE: fazer-ai/projects#1212, whether anything holds unsaved work, which is exactly when the
// native unload prompt is armed, and a way to hear it change (only on the crossings between none and
// some). The collab frame protocol reads it (collab-embed.ts).
const unsavedListeners = new Set<(dirty: boolean) => void>();

function tellUnsaved(dirty: boolean) {
  for (const listener of [...unsavedListeners]) listener(dirty);
}

export function hasUnsavedWork(): boolean {
  return beforeUnloadCount > 0;
}

export function onUnsavedWorkChange(
  listener: (dirty: boolean) => void,
): () => void {
  unsavedListeners.add(listener);
  return () => {
    unsavedListeners.delete(listener);
  };
}

const SENTINEL_KEY = "__unsavedBackGuard";

type BackBlocker = () => void;

// NOTE: `order` is the modal's OPEN order, not the order in which its dirty
// state happened to activate. Back must address the modal the user is looking
// at, which is the one opened last (docs/modals.md: stacking is open order, not
// nesting depth, because sibling modals stack too). Registration order gets this
// wrong whenever an outer modal turns dirty after an inner one already is: the
// outer would answer Back, and discarding it unmounts the inner form with the
// changes still in it.
//
// `key` is the history entry the guard protects, as the router keys it (`history.state.key`, which
// the sentinel copies): a page form's entry is its page, a task panel's is the task's address,
// pushed over the page. Only the guards of the CURRENT entry keep a sentinel above it and answer
// Back there; landing on an older entry's sentinel from above is arriving at that entry, not
// leaving it (Codex r2 on #162: the page's sentinel sat under the panel, so Back popped the panel's
// address and closed it with its edits before anything asked).
type BackBlockerEntry = {
  onBack: BackBlocker;
  order: number;
  key: unknown;
};

const blockers: BackBlockerEntry[] = [];
let orderSeq = 0;

// A ticket for the ordering above. <Modal> takes one each time it opens.
export function nextBackOrder(): number {
  orderSeq += 1;
  return orderSeq;
}
let listenerAttached = false;
// NOTE: whether this module has queued a cleanup traversal that has not landed
// yet. `history.back()` is asynchronous, so a disarm and a re-arm in the same
// tick (switching straight from one dirty modal to another) both complete before
// it is processed. A BOOLEAN, not a counter: there is at most one sentinel, so
// there must be at most one traversal in flight for it. See onPopState, disarm,
// and the gotcha in docs/unsaved-changes.md.
let cleanupPopPending = false;

// NOTE: resolves once a disarm()'s cleanup traversal has fully settled: its
// popstate landed (onPopState clears it), or, when nothing was left to
// navigate back to, `waitForBackGuardSettled()` below gave up waiting for one
// that will never come. Test-only: `bun test` preloads ONE happy-dom `window`
// for the whole process (tests/happy-dom.ts), and Bun runs every unit test
// file in that one process too, so a disarm() left mid-flight when a test ends
// is not that test's problem alone — its eventual, unbounded-latency popstate
// can land during ANY later test, in any file, and get read as that test's OWN
// cleanup pop (see onPopState), swallowing a real Back press it was never
// meant to guard. `tests/setup.ts` awaits `waitForBackGuardSettled()` after
// every test so nothing is ever left in flight to leak (docs/unsaved-changes.md
// has the browser-facing side of this gotcha).
let pendingSettle: Promise<void> | null = null;
let resolvePendingSettle: (() => void) | null = null;

function settlePending() {
  pendingSettle = null;
  const resolve = resolvePendingSettle;
  resolvePendingSettle = null;
  resolve?.();
}

// Test-only: never called from any production runtime path, so it cannot change the timing any
// real user sees. `disarm()` itself is deliberately left untouched by this — the wait lives ENTIRELY
// out here so it cannot race the fixed, calibrated `setTimeout(0)` fake `history` that
// unsavedGuard.test.ts substitutes to model a real browser's async popstate.
export async function waitForBackGuardSettled(): Promise<void> {
  const pending = pendingSettle;
  if (!pending) return;
  // NOTE: `history.back()`'s popstate can take an unbounded number of ticks to land, or, when
  // there was nothing behind the sentinel to navigate back to, never land at all (measured against
  // real happy-dom: `window.history.state` was still the sentinel's the instant after `back()`
  // returned, and the eventual traversal it triggers can land during a LATER, unrelated test — see
  // the NOTE on `pendingSettle`). A frame boundary is a real completion signal, not a guessed
  // delay: it is the same primitive happy-dom's own navigation code uses to mark an attempt
  // settled. Give the real popstate a few real frames to land before giving up on it.
  for (let i = 0; i < 5 && pendingSettle === pending; i++) {
    await new Promise((resolve) => {
      requestAnimationFrame(() => resolve(undefined));
    });
  }
  if (pendingSettle === pending) {
    // It never arrived: force the same clean state onPopState's cleanup branch would have left,
    // so the NEXT test starts from a guard that is provably idle rather than one still waiting on
    // a traversal that is never coming.
    cleanupPopPending = false;
    if (guardsHere().length > 0 && !hasSentinel()) {
      window.history.pushState(sentinelState(), "");
    }
    settlePending();
  }
}

function sentinelState(): unknown {
  const current =
    (window.history.state as Record<string, unknown> | null) ?? {};
  return { ...current, [SENTINEL_KEY]: true };
}

function hasSentinel(): boolean {
  const state = window.history.state as Record<string, unknown> | null;
  return !!state && state[SENTINEL_KEY] === true;
}

// NOTE: react-router's reading of it: an entry it never wrote state for (the one a page load
// lands on) is "default", which is also the key a `location` and its `backgroundLocation` carry
// there (Codex r3 on #162: read as undefined, the page guard of a freshly loaded page never
// matched its own entry).
function entryKey(): unknown {
  return (
    (window.history.state as Record<string, unknown> | null)?.key ?? "default"
  );
}

// NOTE: the entry the app was last seen on: by a popstate here, a registration, or the router
// through `followHistoryEntry`. A traversal compares it with where it landed.
let currentKey: unknown;

// NOTE: for the router's own navigations, which this module cannot observe (`NavGuardProvider` calls
// it on every location change): records the entry the app is on, and puts the sentinel above it
// if a guard protects it and none is there.
export function followHistoryEntry(): void {
  if (!isBrowser) return;
  currentKey = entryKey();
  if (!cleanupPopPending && guardsHere().length > 0 && !hasSentinel()) {
    window.history.pushState(sentinelState(), "");
  }
}

function guardsHere(): BackBlockerEntry[] {
  const key = entryKey();
  return blockers.filter((entry) => entry.key === key);
}

// Callbacks waiting for the cleanup traversal to land. See afterHistorySettles.
const settledCallbacks: (() => void)[] = [];

function onPopState() {
  const from = currentKey;
  const key = entryKey();
  currentKey = key;
  if (cleanupPopPending) {
    cleanupPopPending = false;
    settlePending();
    // Our own cleanup landing, not a user Back. If a blocker was registered
    // again while the traversal sat queued, the sentinel it needs is the one
    // this traversal just consumed, so put it back. Silently: the whole point
    // is that nobody pressed anything.
    if (guardsHere().length > 0 && !hasSentinel()) {
      window.history.pushState(sentinelState(), "");
    }
    // NOTE: deferred past this event, so the router's own popstate listener
    // has taken the landing in before a callback navigates on top of it.
    for (const callback of settledCallbacks.splice(0)) {
      setTimeout(callback, 0);
    }
    return;
  }
  // NOTE: a traversal to ANOTHER entry (Back from a task opened over a dirty page onto the page's
  // sentinel, the panel closing with `navigate(-1)`, Forward) arrives there; only popping the
  // current entry's own sentinel is an attempt to leave it.
  if (key !== from) return;
  const here = guardsHere();
  if (here.length === 0) return;
  // Re-push immediately so the trap survives the user dismissing the prompt and
  // pressing Back again.
  window.history.pushState(sentinelState(), "");
  // The topmost guard answers: highest open order, ties going to whichever
  // registered last.
  let top = here[0];
  for (const entry of here) {
    if (top && entry.order >= top.order) top = entry;
  }
  top?.onBack();
}

// NOTE: attached when this module loads, before the router mounts and adds its own: listeners on
// `window` run in the order they were added (the capture phase does not reorder them there), and
// the router renders a landing synchronously, so `NavGuardProvider`'s `followHistoryEntry` had
// already recorded the new entry and a traversal to another entry read as a Back on it (measured in
// Chrome, Codex r3 on #162: closing a panel over a dirty page asked the page).
if (isBrowser) {
  listenerAttached = true;
  window.addEventListener("popstate", onPopState);
}

// NOTE: brings the sentinel in line with the guards of the current entry: one above it while any
// is registered there, none otherwise.
function sync() {
  if (guardsHere().length > 0) arm();
  else disarm();
}

function arm() {
  // NOTE: attached once and kept. See the counter above: a listener that comes
  // and goes cannot observe its own cleanup pop, which is what let a queued
  // traversal be read as a user Back after a re-arm.
  if (!listenerAttached) {
    listenerAttached = true;
    window.addEventListener("popstate", onPopState);
  }
  // A same-URL history entry: popping it leaves the router's location untouched,
  // so Back "closes the modal" instead of navigating the app. Skipped when one
  // is already in place: a cleanup pop queued in this same tick has not landed
  // yet, so its sentinel is still on the stack and pushing a second one here
  // would leave one behind once the traversal finally runs.
  if (!hasSentinel()) window.history.pushState(sentinelState(), "");
}

function disarm() {
  // NOTE: one traversal per sentinel. A disarm -> arm -> disarm inside the
  // window would otherwise queue a second back() for a sentinel the first one
  // is already removing, and that second traversal pops a REAL history entry:
  // measured in Chrome, the app navigated itself off /admin. When it lands, the
  // pending traversal finds no guard of its entry and leaves the sentinel off.
  if (cleanupPopPending) return;
  if (hasSentinel()) {
    cleanupPopPending = true;
    pendingSettle = new Promise((resolve) => {
      resolvePendingSettle = resolve;
    });
    window.history.back();
  }
}

// Runs `fn` once the cleanup traversal of a just-released guard has landed, or
// right away when none is queued. This is how a close that ALSO navigates (a
// panel whose open state is the URL) stays coordinated: navigating while the
// traversal is still queued either buries the sentinel under the new entry or
// has the traversal pop the entry just pushed (docs/unsaved-changes.md,
// Limitations). Call it after the guard is released, i.e. from an effect of the
// render that closed the modal. Returns a canceller.
export function afterHistorySettles(fn: () => void): () => void {
  if (!cleanupPopPending) {
    fn();
    return () => undefined;
  }
  settledCallbacks.push(fn);
  return () => {
    const index = settledCallbacks.indexOf(fn);
    if (index >= 0) settledCallbacks.splice(index, 1);
  };
}

// NOTE: fazer-ai/projects#1488. Changes the address on screen while the current entry is guarded, on the
// sentinel over it, and says whether it was: the entry's key, which the guards protect, stays. The
// router does not hear of it, and still has the entry's own address when the guard is released.
export function readdressGuarded(href: string): boolean {
  if (!isBrowser || !hasSentinel()) return false;
  window.history.replaceState(window.history.state, "", href);
  return true;
}

// Registers a Back-button blocker and returns its remover. While at least one is
// registered, a single history sentinel is kept in place.
// NOTE: the entry a blocker protects when its caller names none: the one the app is on.
export const CURRENT_ENTRY: unique symbol = Symbol("current history entry");

// NOTE: fazer-ai/projects#430. The entry of the location a page is drawn at while a task panel is
// open over it (the panel's `backgroundLocation`), provided by `ViewRoutes` around the page's
// routes, and undefined everywhere else. A dirty modal of the page protects THAT entry: a project's
// comments sheet with a draft typed at `/p/1#c-N`, drawn again at `/p/1#comentarios` under a panel
// (`history.go(-2)`), had its guard left on `#c-N`'s entry, so closing the panel with Back landed on
// the thread's entry with no sentinel above it and the next Back left the draft with no question.
export const DrawnBehindPanelContext = createContext<string | undefined>(
  undefined,
);

export function pushBackBlocker(
  onBack: BackBlocker,
  // Defaults to a fresh ticket, so a caller with no modal behind it (a page
  // form) keeps plain registration order.
  order: number = nextBackOrder(),
  // NOTE: a page form under a task panel protects the page's entry, not the task's it is
  // registered from (Codex r3 on #162); see `NavGuardProvider`.
  key: unknown = CURRENT_ENTRY,
): () => void {
  if (!isBrowser) return () => undefined;
  currentKey = entryKey();
  const entry: BackBlockerEntry = {
    onBack,
    order,
    key: key === CURRENT_ENTRY ? currentKey : key,
  };
  blockers.push(entry);
  sync();
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const index = blockers.lastIndexOf(entry);
    if (index >= 0) blockers.splice(index, 1);
    sync();
  };
}

export function useBeforeUnload(active: boolean) {
  useEffect(() => {
    if (!active) return;
    return acquireBeforeUnload();
  }, [active]);
}

export function useBackGuard(
  active: boolean,
  onBack: () => void,
  // The caller's place in the modal stack; see BackBlockerEntry.
  order?: number,
  key: unknown = CURRENT_ENTRY,
) {
  // The callback is read through a ref so re-arming never depends on its
  // identity: a new closure on every render would otherwise pop and re-push the
  // sentinel continuously.
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  useEffect(() => {
    if (!active) return;
    return pushBackBlocker(() => onBackRef.current(), order, key);
  }, [active, order, key]);
}
