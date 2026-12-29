import { useEffect } from "react";

// NOTE: under the 5 minutes a person may be left with what changed elsewhere, so the read has time to
// answer (fazer-ai/projects#1585).
export const IN_VIEW_REFRESH_MS = 4 * 60_000;
// NOTE: a browser coming back to a tab fires visibility and focus a few milliseconds apart, and both
// mean the same read.
export const IN_VIEW_GAP_MS = 1000;

// Reads again what may change with nothing in this tab to say so: on mount, when the tab comes back
// into view, and every few minutes while it stays in view. A hidden tab never asks. `changedEvent` is
// the window event for a change this tab made, and it reads at once, whatever was read just before.
export function useRefreshInView(
  refresh: (changedHere: boolean) => void,
  changedEvent: string,
): void {
  useEffect(() => {
    let lastRead = Number.NEGATIVE_INFINITY;
    const read = (changedHere: boolean) => {
      lastRead = performance.now();
      refresh(changedHere);
    };
    const onSignal = () => {
      if (document.visibilityState !== "visible") return;
      if (performance.now() - lastRead >= IN_VIEW_GAP_MS) read(false);
    };
    const onChanged = () => read(true);
    read(false);
    const timer = setInterval(onSignal, IN_VIEW_REFRESH_MS);
    window.addEventListener(changedEvent, onChanged);
    window.addEventListener("focus", onSignal);
    document.addEventListener("visibilitychange", onSignal);
    return () => {
      clearInterval(timer);
      window.removeEventListener(changedEvent, onChanged);
      window.removeEventListener("focus", onSignal);
      document.removeEventListener("visibilitychange", onSignal);
    };
  }, [refresh, changedEvent]);
}
