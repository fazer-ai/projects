import { useEffect, useMemo, useRef, useState } from "react";
import {
  createReachScheduler,
  type ReachScheduler,
} from "@/client/lib/reachScheduler";

// NOTE: whether the instant `at` has come, re-rendering when it does: for what the server said
// holds until a given instant with no event to say it stopped (Codex r4 on fazer-ai/projects#277:
// "the approver was told today" ends at the start of their next day). A timer that ran its whole
// delay counts as the instant reached; null is never reached. `scheduler` is the one shared by
// everything that reads the same thing again when its instant comes (`createReachScheduler`).
export function useReachedAtWith(
  scheduler: ReachScheduler,
  at: string | null,
): boolean {
  const [reached, setReached] = useState<string | null>(null);
  useEffect(() => {
    if (at === null) return;
    return scheduler.watch(at, () => setReached(at));
  }, [scheduler, at]);
  return at !== null && reached === at;
}

// NOTE: a schedule of a component's own, with `onReach` read through a ref so an inline arrow does
// not make a new one on every render.
export function useReachScheduler(onReach?: () => void): ReachScheduler {
  const latest = useRef(onReach);
  latest.current = onReach;
  return useMemo(() => createReachScheduler(() => latest.current?.()), []);
}

// NOTE: one schedule per reread: everything that reads the same thing again with the same function
// (`invalidate`, a panel's `onChanged`) shares one timer and one call for an instant.
const shared = new WeakMap<() => unknown, ReachScheduler>();

export function sharedReachScheduler(onReach: () => unknown): ReachScheduler {
  let scheduler = shared.get(onReach);
  if (!scheduler) {
    scheduler = createReachScheduler(() => void onReach());
    shared.set(onReach, scheduler);
  }
  return scheduler;
}

export function useSharedReachScheduler(
  onReach: () => unknown,
): ReachScheduler {
  return useMemo(() => sharedReachScheduler(onReach), [onReach]);
}

// NOTE: the same with a schedule of its own, and `onReach` when the instant comes.
export function useReachedAt(at: string | null, onReach?: () => void): boolean {
  return useReachedAtWith(useReachScheduler(onReach), at);
}
