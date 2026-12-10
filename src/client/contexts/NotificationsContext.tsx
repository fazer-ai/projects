import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from "react";
import {
  useLiveHold,
  useLiveSignal,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { useSharedReachScheduler } from "@/client/hooks/useReachedAt";
import { useResource } from "@/client/hooks/useResource";
import { fetchUnreadCount } from "@/client/lib/notifications";
import {
  createReachScheduler,
  type ReachScheduler,
} from "@/client/lib/reachScheduler";

// The Inbox's live state for the whole tab (fazer-ai/projects#88): the unread count the header bell
// shows, and the reads that list notifications (the bell's panel, the /inbox page). They reread
// together when the server says the person's Inbox changed (`notifications.changed`, over the tab's
// one socket), and after a write this tab made (`invalidate`). Everything else that rereads them (a
// task or project event, the socket's (re)open, focus, midnight) is one of the task views' rounds:
// the Inbox is a registered read of `TasksLiveProvider`, so it rides the same pace, the same 429 hold
// and the same coverage rule (fazer-ai/projects#288). The server decides what is unread; the client
// never counts.

export const NOTIFICATIONS_DEBOUNCE_MS = 200;

type Refetch = () => Promise<unknown>;

interface NotificationsValue {
  unread: number | undefined;
  register: (refetch: Refetch) => () => void;
  invalidate: () => Promise<void>;
  // NOTE: the one schedule of what holds a notification until an instant (`useNudgeHold`): one
  // timer for the next instant, and one paced round for every row that lets go at it.
  expiry: ReachScheduler;
}

const NotificationsContext = createContext<NotificationsValue | null>(null);

export function NotificationsProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const count = useResource(fetchUnreadCount, [], { enabled });
  const reloadCount = count.reload;
  const registry = useRef(new Set<Refetch>());

  // NOTE: a 429 holds the Inbox's rereads like the task views' (fazer-ai/projects#288): one asked
  // for while it lasts waits for it to end, then reads.
  const heldMs = useLiveHold();
  const invalidate = useCallback(async () => {
    for (let held = heldMs(); held > 0; held = heldMs()) {
      await new Promise((resolve) => setTimeout(resolve, held));
    }
    await Promise.allSettled([
      reloadCount(),
      ...[...registry.current].map((refetch) => refetch()),
    ]);
  }, [reloadCount, heldMs]);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const schedule = useCallback(() => {
    if (!enabled) return;
    if (timer.current !== null) clearTimeout(timer.current);
    const fire = () => {
      const held = heldMs();
      if (held > 0) {
        timer.current = setTimeout(fire, held);
        return;
      }
      timer.current = null;
      void invalidate();
    };
    timer.current = setTimeout(fire, NOTIFICATIONS_DEBOUNCE_MS);
  }, [enabled, invalidate, heldMs]);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  // NOTE: a task event must reread the Inbox too: the server leaves out a notification whose task the
  // reader no longer sees (moved into a private project, deleted), and that reaches the tab as a task
  // event, not an Inbox one; taking the reader off a private project, or making a public one private,
  // as a project event (Codex r17 on #92). Those, the socket's (re)open and focus reach it as a
  // registered read of the task views' rounds, paced: on its own 200 ms debounce it read the count
  // once per event, 29 of the 301 requests of the verifier's minute (s6 on #293). A change to a task's
  // attachments notifies nobody and hides nothing, and the rounds it starts leave this out.
  const { invalidate: paced } = useTasksLive(enabled ? invalidate : undefined);
  // NOTE: what a hold reads again when it lets go goes through the same paced round (Codex r9 on
  // fazer-ai/projects#277, #288): the hold itself lets go at its instant, on screen, and the round
  // confirms it when the pace allows. The schedule is the round's, so the panel's holds, whose
  // reread is that round too, share its timer and its call.
  const expiry = useSharedReachScheduler(paced);
  useLiveSignal((signal) => {
    if (signal.type === "notifications.changed") schedule();
  });

  const register = useCallback((refetch: Refetch) => {
    registry.current.add(refetch);
    return () => {
      registry.current.delete(refetch);
    };
  }, []);

  const value = useMemo<NotificationsValue>(
    () => ({
      unread: enabled ? count.data : undefined,
      register,
      invalidate,
      expiry,
    }),
    [enabled, count.data, register, invalidate, expiry],
  );
  return (
    <NotificationsContext.Provider value={value}>
      {children}
    </NotificationsContext.Provider>
  );
}

const NOOP_VALUE: NotificationsValue = {
  unread: undefined,
  register: () => () => undefined,
  invalidate: async () => undefined,
  expiry: createReachScheduler(() => undefined),
};

export function useNotifications(): NotificationsValue {
  return useContext(NotificationsContext) ?? NOOP_VALUE;
}

// NOTE: A read of notifications that must follow the Inbox: registered while mounted, `refetch` read
// through a ref so an inline arrow does not re-register on every render.
export function useNotificationsLive(refetch: Refetch): {
  invalidate: () => Promise<void>;
} {
  const { register, invalidate } = useNotifications();
  const ref = useRef(refetch);
  ref.current = refetch;
  useEffect(() => register(() => ref.current()), [register]);
  return { invalidate };
}
