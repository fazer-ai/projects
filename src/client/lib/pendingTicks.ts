import { useEffect, useSyncExternalStore } from "react";

// NOTE: fazer-ai/projects#454 (Codex r5 to r11 on #459). The ticks of a description or a comment
// still on the wire, by key (`task:<id>`, `comment:<id>`), outside any component: a panel closed and
// reopened, or a comments tab remounted on a switch to Links or Activity, still sees them.
//
// While a tick is on the wire the markdown shown is the optimistic one and editing waits (`busy`).
// Once the last answer is in, what shows is the newer of two versions by the server's own `updatedAt`:
// the one the last answer carried (a landed tick's, or a 409's `current`) and the one the view read.
// Comparing revisions, not text, is what keeps a late answer from hiding a newer read, and a read
// from before the answer from undoing it, whichever arrives first.
export interface Revision {
  body: string;
  // NOTE: the server's `updatedAt` for that body.
  at: string;
}

interface Entry {
  optimistic: string;
  inFlight: number;
  confirmed?: Revision;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let version = 0;

function changed(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function newer(a: Revision, b: Revision): boolean {
  return Date.parse(a.at) > Date.parse(b.at);
}

export function beginTick(key: string, optimistic: string): void {
  const current = entries.get(key);
  entries.set(key, {
    optimistic,
    inFlight: (current?.inFlight ?? 0) + 1,
    confirmed: current?.confirmed,
  });
  changed();
}

function settle(key: string, carried?: Revision): void {
  const current = entries.get(key);
  if (!current) return;
  const kept = current.confirmed;
  const confirmed = carried && (!kept || newer(carried, kept)) ? carried : kept;
  const next = { ...current, inFlight: current.inFlight - 1, confirmed };
  if (next.inFlight <= 0 && next.confirmed === undefined) entries.delete(key);
  else entries.set(key, next);
  changed();
}

export function tickLanded(key: string, saved: Revision): void {
  settle(key, saved);
}

// NOTE: `current` is what a refusal carried as the server has it now (a 409's `current`); without
// it the view's own copy, reread by the caller, shows.
export function tickFailed(key: string, current?: Revision): void {
  settle(key, current);
}

// NOTE: one chain per key, as long-lived as the entries above (Codex r10 on #459): a view remounted
// while a tick is on the wire must not send its next tick past the one before it. `after` is a write
// of the same thing that must go first (a comment's edit queue).
const queues = new Map<string, Promise<unknown>>();

export function queueTick<T>(
  key: string,
  after: Promise<unknown> | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const before = [queues.get(key), after].map((write) =>
    (write ?? Promise.resolve()).catch(() => {}),
  );
  const next = Promise.all(before).then(run);
  queues.set(key, next);
  const settled = () => {
    if (queues.get(key) === next) queues.delete(key);
  };
  next.then(settled, settled);
  return next;
}

// NOTE: `current` is the version the view holds (the task's description, the comment's body, with
// their `updatedAt`).
export function usePendingTick(
  key: string,
  current: Revision,
): { shown: string; busy: boolean } {
  useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => version,
    () => 0,
  );
  const entry = entries.get(key);
  const confirmed = entry?.confirmed;
  const superseded =
    entry !== undefined &&
    entry.inFlight <= 0 &&
    (confirmed === undefined || !newer(confirmed, current));
  // NOTE: an entry the view's copy has caught up with is done.
  useEffect(() => {
    if (superseded && entries.get(key) === entry) {
      entries.delete(key);
      changed();
    }
  }, [key, entry, superseded]);
  if (!entry || superseded) return { shown: current.body, busy: false };
  if (entry.inFlight > 0) return { shown: entry.optimistic, busy: true };
  return { shown: confirmed?.body ?? current.body, busy: false };
}

export function resetPendingTicksForTests(): void {
  entries.clear();
  queues.clear();
  changed();
}
