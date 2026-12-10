import { useEffect, useSyncExternalStore } from "react";
import { api } from "@/client/lib/api";

// NOTE: the counts behind the admin's "Reported problems" tab and the badge on the sidebar's Admin
// item (#524): reports still in New, and reports with a reply from their reporter that no admin has
// opened. One copy for the whole tab, read when a consumer mounts, when the window regains focus, and
// after the inbox changes something (`refreshAdminBugReportSummary`).

export type AdminBugReportSummary = NonNullable<
  Extract<
    Awaited<
      ReturnType<(typeof api.api.admin)["bug-reports"]["summary"]["get"]>
    >["data"],
    { new: number }
  >
>;

let summary: AdminBugReportSummary | null = null;
let inFlight: Promise<void> | null = null;
let generation = 0;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function refreshAdminBugReportSummary(): Promise<void> {
  // NOTE: a refresh asked for while one is in flight runs after it, so a change made meanwhile is
  // counted rather than answered with the older read.
  const mine = ++generation;
  const run = (inFlight ?? Promise.resolve()).then(async () => {
    if (mine !== generation) return;
    try {
      const { data } = await api.api.admin["bug-reports"].summary.get();
      // NOTE: an account change (resetAdminBugReportSummary) or a newer refresh supersedes this
      // answer, so the previous admin's counts never come back after the reset.
      if (mine !== generation) return;
      if (data && "new" in data) {
        summary = data;
        emit();
      }
    } catch {
      // NOTE: a badge that failed to load keeps its last value; nothing to tell the person.
    }
  });
  const tracked = run.finally(() => {
    if (inFlight === tracked) inFlight = null;
  });
  inFlight = tracked;
  return run;
}

// NOTE: for the tests and for a sign-out: the next admin starts from nothing.
export function resetAdminBugReportSummary(): void {
  generation += 1;
  // NOTE: the next account's refreshes must not queue behind a request of the previous one, which
  // may never answer; its result is already void by the generation above.
  inFlight = null;
  summary = null;
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAdminBugReportSummary(
  enabled: boolean,
): AdminBugReportSummary | null {
  const value = useSyncExternalStore(
    subscribe,
    () => summary,
    () => null,
  );
  useEffect(() => {
    if (!enabled) return;
    void refreshAdminBugReportSummary();
    const onFocus = () => void refreshAdminBugReportSummary();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [enabled]);
  return enabled ? value : null;
}
