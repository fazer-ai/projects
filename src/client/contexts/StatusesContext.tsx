import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import { fetchStatuses, type Status } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#297. The statuses are the workspace's, the same list for every task, and
// the board under a task panel already reads them (and rereads them with every live update). The
// panel read them again on every open: one of the five requests an open cost. A board publishes its
// list here and the panel takes it; with no board on screen (the task's own page, the inbox) the
// panel reads them itself, as before. Outside this provider (a component rendered on its own) every
// caller reads for itself.

interface SharedStatuses {
  statuses: readonly Status[] | undefined;
  publish: (owner: object, statuses: readonly Status[] | undefined) => void;
}

const StatusesContext = createContext<SharedStatuses | null>(null);

export function StatusesProvider({ children }: { children: ReactNode }) {
  const [statuses, setStatuses] = useState<readonly Status[] | undefined>();
  // NOTE: the board that published last. One that unmounts clears the list only while it is still
  // that one, so a board leaving after another one published does not take the other's list away.
  const owner = useRef<object | null>(null);
  // NOTE: stable, so a board's effects run when its own list changes and never because the shared
  // one did.
  const publish = useCallback(
    (from: object, next: readonly Status[] | undefined) => {
      if (next === undefined) {
        if (owner.current !== from) return;
        owner.current = null;
      } else {
        owner.current = from;
      }
      setStatuses(next);
    },
    [],
  );
  const value = useMemo<SharedStatuses>(
    () => ({ statuses, publish }),
    [statuses, publish],
  );
  return (
    <StatusesContext.Provider value={value}>
      {children}
    </StatusesContext.Provider>
  );
}

// NOTE: what a board calls with its own read of the statuses, every time it changes.
export function usePublishStatuses(statuses: readonly Status[] | undefined) {
  const shared = useContext(StatusesContext);
  const publish = shared?.publish;
  const [me] = useState(() => ({}));
  useEffect(() => {
    if (publish && statuses) publish(me, statuses);
  }, [publish, statuses, me]);
  useEffect(() => () => publish?.(me, undefined), [publish, me]);
}

// NOTE: the statuses a board on screen published, or else this caller's own read, made only while
// no board has them. Both are live: a replaced list (`statuses.changed`) rereads the board's, and
// this one too (Codex r3 on #312).
export function useStatuses(): { data: readonly Status[] | undefined } {
  const shared = useContext(StatusesContext)?.statuses;
  const own = useLiveResource(() => fetchStatuses(), [], {
    enabled: shared === undefined,
  });
  return { data: shared ?? own.data };
}
