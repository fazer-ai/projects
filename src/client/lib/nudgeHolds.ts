import { useSyncExternalStore } from "react";

// NOTE: "Cobrar" held for a request until the instant the server named, by the request's id, for
// every screen at once (Codex r3, r4, r7, r9 and r10 on fazer-ai/projects#277). What the server
// says of one request only moves forward while it lives: its approver never changes (another
// approver is another request) and the instant they were last told only grows, so once a nudge's
// answer, or its refusal for the day, said "told until T", no read (early, late, made before the
// nudge or failed) can make a nudge go before T. The hold is never released by a read, only by T.
// An approver who changes timezone mid-day may see it held a little past their new next day; it
// still lets go at T, and nothing is refused in between.

const holds = new Map<string, number>();
const listeners = new Set<() => void>();

function changed(): void {
  for (const listener of listeners) listener();
}

// NOTE: past instants go whenever another hold is taken, so the map never grows past the requests
// held since; a sign out clears it all.
function prune(now: number): void {
  for (const [reviewId, until] of holds) {
    if (until <= now) holds.delete(reviewId);
  }
}

export function holdNudge(reviewId: string, until: string | null): void {
  const target = until === null ? Number.NaN : new Date(until).getTime();
  const now = Date.now();
  prune(now);
  if (Number.isNaN(target) || target <= now) return;
  if ((holds.get(reviewId) ?? 0) >= target) return;
  holds.set(reviewId, target);
  changed();
}

// NOTE: the instant as it was held, past or not: whether it has come is the reader's to watch
// (`useNudgeHold`), so the button does not flicker between the hold passing and its read.
function heldUntil(reviewId: string | null | undefined): string | null {
  if (!reviewId) return null;
  const until = holds.get(reviewId);
  return until === undefined ? null : new Date(until).toISOString();
}

export function useNudgeHeldUntil(
  reviewId: string | null | undefined,
): string | null {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => heldUntil(reviewId),
    () => null,
  );
}

// NOTE: the holds belong to the person signed in: cleared when that person changes (sign out, or
// another account), with the rest of what the tab knew of them.
export function clearNudgeHolds(): void {
  if (holds.size === 0) return;
  holds.clear();
  changed();
}
