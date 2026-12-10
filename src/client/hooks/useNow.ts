import { useSyncExternalStore } from "react";

// NOTE: fazer-ai/projects#384. One clock for every relative label on the page, so "just now" does not
// stay "just now" an hour later on an open page: a single interval, started by the first label that
// mounts and stopped when the last one leaves, and each tick rerenders the labels with the same
// moment. A minute is the label's finest unit past the first minute, and 30 s keeps the turn from
// "now" to "1 minute ago" within half a minute of the truth.
export const NOW_TICK_MS = 30_000;

let now = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === null) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const notify of listeners) notify();
    }, NOW_TICK_MS);
    return unsubscribe(listener);
  }
  // NOTE: a label that mounts between ticks (a comment just posted, a notification just in) reads the
  // clock as of now, not as of the last tick, or it would say "in 20 seconds" until the next one; the
  // labels already on the page move with it, so they all read the same moment (Codex r1 on #426).
  // Never backwards, so a test's advanced clock survives a label mounting after it, and only past a
  // second, so a list mounting a hundred labels at once moves the clock once, not a hundred times.
  const current = Date.now();
  if (current - now >= 1000) {
    now = current;
    for (const notify of listeners) if (notify !== listener) notify();
  }
  return unsubscribe(listener);
}

function unsubscribe(listener: () => void) {
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export function useNow(): number {
  return useSyncExternalStore(
    subscribe,
    () => now,
    () => now,
  );
}

// NOTE: for tests: moves the page's clock and rerenders every label, as a tick would. No test waits on
// a clock (docs/testing.md).
export function advanceNowForTests(ms: number) {
  now += ms;
  for (const notify of listeners) notify();
}
