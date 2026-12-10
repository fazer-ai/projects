import { useEffect, useState } from "react";

// NOTE: how long a floating layer waits for its first answer before it shows its loading state
// instead. Under it nothing is drawn at all (AGENTS.md, UX: no indicator for a load under ~300ms).
export const LOADING_REVEAL_MS = 300;

// NOTE: a layer still out of sight, for code outside the hook that has to tell (the page's discard
// guard, which leaves alone a link the layer will not follow).
export const OUT_OF_SIGHT_SELECTOR = "[data-floating-hidden]";

export interface LoadOnOpen {
  // NOTE: shown: the first answer landed, or the loading state is revealed, during this opening.
  // A latch: it never goes back to hidden before the next opening.
  ready: boolean;
  // NOTE: the loading state was revealed during this opening. The caller holds the size it showed
  // until the layer closes, so an answer of another size cannot move its edges.
  slow: boolean;
  // NOTE: open and shown, the only state that acts on a click or a key.
  live: boolean;
  // NOTE: spread on the Radix `Content`, with `revealClassName` in its classes.
  contentProps: {
    "data-ready": boolean;
    "data-floating-hidden": "" | undefined;
    inert: boolean;
  };
  revealClassName: string;
}

// NOTE: the lifecycle of a popover or menu that loads what it shows when it opens (fazer-ai/projects
// #237 in PickerPopover, shared for the notification bell in #243). A layer drawn while it loads has
// its loading size, and the answer replaced it with another: a tall loading state shrank into one
// notification, a one-line one grew into a list, and above the trigger its top edge moved by the
// difference. So it has three states.
// Pending: open for Radix from the first click (a second click, Escape, an outside click or the
// focus moving away close it), mounted and laid out, but transparent and not hit-testable, for up
// to `revealLoadingAfterMs`. Shown: the first answer landed, or the wait ran out and the loading
// state is revealed (`slow`); the fade-in starts here, not at mount. Closing: `open` is false while
// Radix plays the exit animation; the layer keeps what it showed (the caller must not clear it on
// close, only on the next open) and is inert, so nothing fading acts.
// Shown is a latch of the opening (Codex r1 on #247): it only advances while open, never goes back to
// hidden in the same opening, and is frozen while closing. Read from the current load instead, a
// retry after a failed first answer hid the panel on screen until the retry landed, and an answer
// landing during the exit animation showed a panel the user had already closed.
// `loaded` is whether the layer has an answer to show, an error included; it may go back to false
// (a retry), which no longer hides anything, nor starts the wait for the loading state again.
export function useLoadOnOpen({
  open,
  loaded,
  revealLoadingAfterMs = LOADING_REVEAL_MS,
}: {
  open: boolean;
  loaded: boolean;
  revealLoadingAfterMs?: number;
}): LoadOnOpen {
  const [slow, setSlow] = useState(false);
  const [shown, setShown] = useState(false);
  // NOTE: both are set during render, so no frame of a new opening sees the previous one's state,
  // and none of this one goes out hidden once it has an answer.
  const [wasOpen, setWasOpen] = useState(open);
  let opening = false;
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      opening = true;
      setSlow(false);
      setShown(false);
    }
  }
  const ready = opening ? loaded : shown || (open && (loaded || slow));
  if (open && ready && !shown) setShown(true);

  useEffect(() => {
    if (!open || shown || loaded) return;
    const timer = setTimeout(() => setSlow(true), revealLoadingAfterMs);
    return () => clearTimeout(timer);
  }, [open, shown, loaded, revealLoadingAfterMs]);

  return {
    ready,
    slow,
    live: open && ready,
    contentProps: {
      "data-ready": ready,
      // NOTE: public/index.css turns it into `pointer-events: none` on the layer and on Radix's
      // popper wrapper, `!important` to beat the inline `auto` DismissableLayer writes inside a
      // modal (Codex r2 and r3 on #241).
      "data-floating-hidden": ready ? undefined : "",
      inert: !open,
    },
    revealClassName: ready
      ? "data-[state=open]:fade-in-0 data-[state=open]:animate-in"
      : "opacity-0",
  };
}

// NOTE: the same wait for a list that loads as you type rather than when it opens (the header
// search, the `@` mentions; holdout s8 on #247): true once `pending` has held for `afterMs`, false as
// soon as it does not. It follows `pending`, not one request, so a burst of keystrokes is one wait.
export function useSlowReveal(
  pending: boolean,
  afterMs = LOADING_REVEAL_MS,
): boolean {
  const [slow, setSlow] = useState(false);
  if (!pending && slow) setSlow(false);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setSlow(true), afterMs);
    return () => clearTimeout(timer);
  }, [pending, afterMs]);
  return pending && slow;
}

// NOTE: the states of a list that loads as you type (Codex r5 on #247, after three fixes made one
// transition at a time: s8, r4, r5). `idle`: nothing to show (closed, or nothing typed to search).
// `pending-hidden`: a request out for under the wait, nothing kept, nothing drawn. `loading-shown`:
// the wait ran out with nothing to show, so the loading rows are drawn and the list's full height is
// latched. `results`: the answer for what is typed. `results-pending`: a request out while earlier
// results that still match stay on screen; the wait does not run over them, and nothing changes
// size until the answer. `empty`: the answer for what is typed has no one in it.
export type TypeaheadState =
  | "idle"
  | "pending-hidden"
  | "loading-shown"
  | "results"
  | "results-pending"
  | "empty";

export interface TypeaheadFacts {
  // NOTE: the list may be up: open, with something typed to search for.
  active: boolean;
  // NOTE: the answer for what is typed has not landed (only that answer settles anything).
  pending: boolean;
  // NOTE: how many results are on screen: the answer's, or earlier ones still kept while it loads.
  kept: number;
  // NOTE: the wait ran out while pending with nothing kept (useSlowReveal).
  slow: boolean;
}

export interface TypeaheadMachine {
  state: TypeaheadState;
  // NOTE: the full height is latched. Only entering `loading-shown` sets it, only closing clears it.
  held: boolean;
}

export const TYPEAHEAD_IDLE: TypeaheadMachine = { state: "idle", held: false };

// NOTE: one step of the machine, from the previous one and the facts now. Pure, so the whole
// transition table is tested without a clock (tests/client/hooks/typeahead-machine.test.ts).
export function typeaheadStep(
  previous: TypeaheadMachine,
  facts: TypeaheadFacts,
): TypeaheadMachine {
  if (!facts.active) return TYPEAHEAD_IDLE;
  if (facts.kept > 0) {
    return {
      state: facts.pending ? "results-pending" : "results",
      held: previous.held,
    };
  }
  if (facts.pending) {
    const loading = previous.held || facts.slow;
    return {
      state: loading ? "loading-shown" : "pending-hidden",
      held: loading,
    };
  }
  return { state: "empty", held: previous.held };
}

// NOTE: whether a state is drawn. `empty` is drawn when the list says so (the search's "No task
// matches"), or when the latched height would otherwise collapse (the mentions' "No one found").
export function typeaheadVisible(
  machine: TypeaheadMachine,
  { showEmpty }: { showEmpty: boolean },
): boolean {
  switch (machine.state) {
    case "idle":
    case "pending-hidden":
      return false;
    case "empty":
      return showEmpty || machine.held;
    default:
      return true;
  }
}

export function useTypeahead({
  active,
  pending,
  kept,
  showEmpty,
  revealLoadingAfterMs = LOADING_REVEAL_MS,
}: Omit<TypeaheadFacts, "slow"> & {
  showEmpty: boolean;
  revealLoadingAfterMs?: number;
}): TypeaheadMachine & { visible: boolean } {
  // NOTE: the wait runs only with nothing on screen: over kept results it would latch a height that
  // no loading rows ever showed, and the list grew with nothing new in it (Codex r5 on #247).
  const slow = useSlowReveal(
    active && pending && kept === 0,
    revealLoadingAfterMs,
  );
  const [machine, setMachine] = useState(TYPEAHEAD_IDLE);
  const next = typeaheadStep(machine, { active, pending, kept, slow });
  if (next.state !== machine.state || next.held !== machine.held) {
    setMachine(next);
  }
  return { ...next, visible: typeaheadVisible(next, { showEmpty }) };
}
