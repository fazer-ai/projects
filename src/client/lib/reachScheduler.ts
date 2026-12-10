// NOTE: the longest delay a timer takes (a signed 32-bit count of milliseconds); a longer wait is
// armed in steps.
const MAX_DELAY_MS = 2 ** 31 - 1;

// NOTE: instants that hold something on screen until they come, watched by one timer for the next
// of them (Codex r9 on fazer-ai/projects#277): every watcher whose instant has come is told, and
// `onReach` runs once for all of them, so a hundred rows that let go at the same instant read
// what they show once, not a hundred times.
export interface ReachScheduler {
  watch(at: string, onReached: () => void): () => void;
}

export function createReachScheduler(onReach: () => void): ReachScheduler {
  const watchers = new Set<{ target: number; onReached: () => void }>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = () => {
    clearTimeout(timer);
    timer = undefined;
    let next = Number.POSITIVE_INFINITY;
    for (const watcher of watchers) next = Math.min(next, watcher.target);
    if (next === Number.POSITIVE_INFINITY) return;
    // NOTE: never from inside `watch`: an instant already past waits for the next turn of the
    // event loop, so every row mounted with one reads again once with the others (Codex r10).
    const left = Math.max(0, next - Date.now());
    timer = setTimeout(fire, Math.min(left, MAX_DELAY_MS));
  };

  const fire = () => {
    timer = undefined;
    const now = Date.now();
    const due = [...watchers].filter((watcher) => watcher.target <= now);
    for (const watcher of due) watchers.delete(watcher);
    for (const watcher of due) watcher.onReached();
    if (due.length > 0) onReach();
    arm();
  };

  return {
    watch(at, onReached) {
      const target = new Date(at).getTime();
      if (Number.isNaN(target)) return () => undefined;
      const watcher = { target, onReached };
      watchers.add(watcher);
      arm();
      return () => {
        if (watchers.delete(watcher)) arm();
      };
    },
  };
}
