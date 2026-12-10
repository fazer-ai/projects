import { useEffect, useSyncExternalStore } from "react";
import { api } from "@/client/lib/api";

// NOTE: whether one of the person's reports has an update they have not seen (#524): a reply of the
// team or a move of the status. It is the dot on the user menu, on its "Report a problem" item, on the
// panel's "See my reports" link and on the Settings → Reports tab. There is no realtime channel for the
// person in the template, so it is read when a consumer mounts (the app shell at sign-in and on every
// load, the panel when it opens), when the window regains focus, when the user menu opens, and after
// Settings → Reports reads or deletes a report (`refreshMyBugReportUpdates`).

let updates = false;
let inFlight: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function refreshMyBugReportUpdates(): Promise<void> {
  // NOTE: a refresh asked for while one is in flight runs after it, so a read acknowledged meanwhile
  // is reflected rather than answered with the older state.
  const mine = ++generation;
  const run = (inFlight ?? Promise.resolve()).then(async () => {
    if (mine !== generation) return;
    try {
      const { data } = await api.api.v1["bug-reports"].summary.get();
      if (mine !== generation) return;
      if (data && "updates" in data && data.updates !== updates) {
        updates = data.updates;
        emit();
      }
    } catch {
      // NOTE: a dot that failed to load keeps its last value; nothing to tell the person.
    }
  });
  const tracked = run.finally(() => {
    if (inFlight === tracked) inFlight = null;
  });
  inFlight = tracked;
  return run;
}

// NOTE: for the tests and for a sign-out: the next person starts from nothing.
export function resetMyBugReportUpdates(): void {
  generation += 1;
  // NOTE: the next account's refreshes must not queue behind a request of the previous one, which
  // may never answer; its result is already void by the generation above.
  inFlight = null;
  if (updates) {
    updates = false;
    emit();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMyBugReportUpdates(enabled: boolean): boolean {
  const value = useSyncExternalStore(
    subscribe,
    () => updates,
    () => false,
  );
  useEffect(() => {
    if (!enabled) return;
    void refreshMyBugReportUpdates();
    const onFocus = () => void refreshMyBugReportUpdates();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled]);
  return enabled && value;
}
