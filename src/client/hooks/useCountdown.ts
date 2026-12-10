import { useCallback, useEffect, useState } from "react";

// NOTE: counts down to a deadline rather than decrementing a number, so a tab
// that was in the background (where timers are throttled) shows the right
// value the moment it is visible again.
export function useCountdown() {
  const [deadline, setDeadline] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (deadline === null) return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [deadline]);
  const remaining =
    deadline === null ? 0 : Math.max(0, Math.ceil((deadline - now) / 1000));
  const start = useCallback((seconds: number) => {
    // NOTE: one read of the clock for both, or a millisecond between them
    // rounds the first value shown up to seconds + 1.
    const at = Date.now();
    setNow(at);
    setDeadline(at + seconds * 1000);
  }, []);
  return { remaining, start };
}

export function formatSeconds(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
