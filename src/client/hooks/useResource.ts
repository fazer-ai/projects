import {
  type DependencyList,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { ApiError, isBehindWrite } from "@/client/lib/tasks";

export interface Resource<T> {
  data: T | undefined;
  // NOTE: true only while nothing has loaded yet. A reload keeps the data on screen (a refetch on
  // every WebSocket event must not flash the skeleton), and a failed reload keeps it too.
  loading: boolean;
  error: ApiError | null;
  reload: () => Promise<void>;
  // NOTE: how many reads have put their answer on screen, the latest one's only (an older one is
  // discarded, and a failed one or a local `setData` puts nothing): `applied` renders, `appliedNow()`
  // reads it at once, for a caller that must know whether a read landed after some point (#61, Codex
  // r7: a reload's promise also settles when a newer reload aborted it, having applied nothing).
  applied: number;
  appliedNow: () => number;
  // NOTE: for a caller that puts something off while a read is out: `readingNow()` says whether
  // one is, from the moment it was asked for, and `settled` counts the reads that came to an end,
  // whichever way, so what waited is looked at again after a read that failed too (Codex r3 on
  // #257). A read a newer one aborted settles nothing: the newer one is still out.
  settled: number;
  readingNow: () => boolean;
  setData: (update: (current: T | undefined) => T | undefined) => void;
}

// NOTE: One read with its loading, error and reload. Only the latest request may write: a reload
// started while an older one is in flight (a burst of events, a focus right after a write) must not
// be overwritten by the older answer arriving last. The older one is aborted too, and so is the one
// in flight when the deps change or the view unmounts: `signal` is how a read that pages through
// several requests stops sending them for a list nobody is looking at anymore (#102).
export function useResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: DependencyList,
  { enabled = true }: { enabled?: boolean } = {},
): Resource<T> {
  const [data, setDataStateRaw] = useState<T | undefined>(undefined);
  // NOTE: the data as of the last write, read at once: a `setData` followed at once by a reload is
  // seen by that reload, before React applies it (Codex r41 on #437).
  const dataRef = useRef<T | undefined>(undefined);
  const setDataState = useCallback((next: T | undefined) => {
    dataRef.current = next;
    setDataStateRaw(next);
  }, []);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(enabled);
  const seq = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  const hasData = useRef(false);
  const inFlight = useRef<AbortController | null>(null);
  const appliedRef = useRef(0);
  const [applied, setApplied] = useState(0);
  const reading = useRef(false);
  const [settled, setSettled] = useState(0);

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    reading.current = true;
    if (!hasData.current) setLoading(true);
    try {
      const next = await loadRef.current(controller.signal);
      if (mine !== seq.current) return;
      // NOTE: a copy read before a write this tab saw confirmed does not replace what the screen
      // shows, which may hold that write (a view just saved, dates just dragged) (Codex r35 on #437).
      // NOTE: it is an answer all the same: an error from a read before it goes (Codex r37 on #437).
      if (hasData.current && isBehindWrite(next)) {
        setError(null);
        return;
      }
      hasData.current = true;
      setDataState(next);
      setError(null);
      appliedRef.current++;
      setApplied(appliedRef.current);
    } catch (err) {
      if (mine !== seq.current) return;
      // NOTE: a request nobody answered comes back from `unwrap` as an ApiError with status 0. What
      // reaches here as anything else arrived and could not be read (a JSON body that does not parse,
      // a body cut while it was read), so it is reported as the server's fault, not the connection's
      // (#124).
      setError(
        err instanceof ApiError
          ? err
          : new ApiError(0, null, { cause: err, unreadable: true }),
      );
    } finally {
      if (mine === seq.current) {
        reading.current = false;
        setSettled((count) => count + 1);
        setLoading(false);
      }
    }
  }, [setDataState]);

  useEffect(() => {
    if (!enabled) return;
    hasData.current = false;
    setDataState(undefined);
    void reload();
    return () => {
      seq.current++;
      reading.current = false;
      inFlight.current?.abort();
    };
  }, [enabled, reload, ...deps, setDataState]);

  const setData = useCallback(
    (update: (current: T | undefined) => T | undefined) => {
      // NOTE: a local edit wins over any read still in flight, which predates it.
      seq.current++;
      reading.current = false;
      setLoading(false);
      // NOTE: data put here counts as data on screen, so a copy behind the write that put it does not
      // replace it (Codex r39 on #437).
      const next = update(dataRef.current);
      hasData.current = next !== undefined;
      setDataState(next);
    },
    [setDataState],
  );

  const appliedNow = useCallback(() => appliedRef.current, []);
  const readingNow = useCallback(() => reading.current, []);

  return {
    data,
    loading,
    error,
    reload,
    applied,
    appliedNow,
    settled,
    readingNow,
    setData,
  };
}
