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
import type { ServerEvent } from "@/api/features/realtime/realtime.service";
import { useMe } from "@/client/contexts/MeContext";
import { useResource } from "@/client/hooks/useResource";
import { type EdenLikeSocket, useWebSocket } from "@/client/hooks/useWebSocket";
import { api } from "@/client/lib/api";
import { offerCommentsCount } from "@/client/lib/commentCounts";
import { onReconnect } from "@/client/lib/connectivity";
import { answeredAt, isOwnOrigin } from "@/client/lib/liveOrigin";
import {
  createPacer,
  LIVE_PACE,
  type LivePace,
  rateLimitedHoldMs,
} from "@/client/lib/livePacer";
import {
  onCommentReplayed,
  onServerTask,
  realIdOf,
} from "@/client/lib/offlineQueue";
import {
  pageOrganizationId,
  pageOrganizationSlug,
} from "@/client/lib/pageOrganization";
import { msUntilNextMidnight } from "@/client/lib/taskDates";
import { partChanged, type TaskPart, tick } from "@/client/lib/taskParts";
import {
  ApiError,
  fetchCounts,
  fetchTaskRead,
  type ViewCounts,
} from "@/client/lib/tasks";

// Keeps what is on screen in step with the tasks on the server: ONE socket per tab (the server caps
// a user at a handful), and every view registers the read that fills it. A `tasks.changed` or
// `projects.changed` event,
// the tab coming back into focus and the turn of the local day all run every registered read, and
// so does a write this tab made, through `invalidate`; all of them paced (`livePacer.ts`). A change
// to a task's attachments or comments rereads only the reads that show them (`attachmentsOf`,
// `commentsOf`, `detailOf`).

export const LIVE_DEBOUNCE_MS = 300;
// NOTE: `attachmentsOf` for a read that follows the attachments of every task, the tab's one read
// of the attachment limits while it has not loaded (`AttachmentLimitsContext`).
export const ANY_TASK = "*";
// NOTE: how long a view's first read (`fresh` below) waits for the socket to open before reading
// anyway; that read is then reread once the socket does open, as any read from before an open is.
export const LIVE_WAIT_MS = 1000;
// NOTE: an event one of this tab's writes caused (its `origin` names that write, see
// `liveOrigin.ts`) is covered only by a reread of every view that started after that write's answer
// arrived, which is after the change: the write's own `invalidate()`, as a rule. Such an echo is
// dropped, at once when that reread already started, or when one starts within this long of the
// echo; past that it rereads like anyone else's event. A reread that merely happened to be recent
// proves nothing: it may have started before the write committed (#103 r3).
export const OWN_ECHO_WAIT_MS = 2000;

type Refetch = () => Promise<unknown>;

// NOTE: a registered read and how many socket opens there had been when it last started: an open
// rereads only the ones that started before it.
interface LiveRead {
  run: Refetch;
  readAt: number;
  // NOTE: the task whose attachments this read shows, its files or its activity: the only reads a
  // `tasks.changed` with the action `attachments` rereads (fazer-ai/projects#288).
  attachmentsOf?: string;
  // NOTE: the task whose comments this read shows, its list or its activity, and the task this read
  // is a read of (the panel's), whose `commentsCount` the rows of that task take: the reads a
  // `tasks.changed` with the action `comments` rereads (fazer-ai/projects#313).
  commentsOf?: string;
  detailOf?: string;
}

// NOTE: the parts of a task whose change rereads only the reads that show them.
type LivePart = Extract<TaskPart, "attachments" | "comments">;

// NOTE: Anything else the tab's one socket carries (`notifications.changed`), and `open`, which a
// listener treats like the tasks' reads do: events sent while the socket was down are gone, so
// every (re)connection is a reason to reread.
export type LiveSignal = ServerEvent | { type: "open" };
type Listener = (signal: LiveSignal) => void;

interface TasksLiveValue {
  register: (read: LiveRead) => () => void;
  // NOTE: resolves once the socket has opened for the first time, failed to, or `LIVE_WAIT_MS`
  // went by, and at once without a socket.
  whenLive: () => Promise<void>;
  markRead: (read: LiveRead) => void;
  // NOTE: runs every registered read now and resolves once they have all settled (successfully or
  // not: `reload()` swallows a failed read into its own `error` state rather than throwing, so this
  // never rejects either). Nothing in the app conditions dropping an optimistic override on this
  // succeeding anymore (see `TaskListContext`): the list shown is always whatever the last
  // successful read produced, whether or not this particular cycle was it.
  invalidate: () => Promise<void>;
  // NOTE: what this tab runs after changing a task's attachments: the reads of that task's files
  // and activity, debounced like an event, never every view (fazer-ai/projects#288).
  invalidateAttachments: (taskId: string) => void;
  // NOTE: the same after writing a comment: the task's comments, its activity and a read of the
  // task, whose count every row of it takes (fazer-ai/projects#313).
  invalidateComments: (taskId: string) => void;
  // NOTE: how long a 429 still holds every reread, 0 when none does: what a reader outside this
  // provider (the Inbox) waits for before it rereads (fazer-ai/projects#288).
  heldMs: () => number;
  listen: (listener: Listener) => () => void;
}

const TasksLiveContext = createContext<TasksLiveValue | null>(null);
// NOTE: the counters live in a context of their own: every row of a list reaches this one (its
// actions call `invalidate`), and a value that changed with every reread of the counters rendered
// every mounted row again each time (#102).
const TasksCountsContext = createContext<ViewCounts | undefined>(undefined);

export type TasksSocket = () => EdenLikeSocket<never, ServerEvent>;

// NOTE: the socket listens in the page's organization (fazer-ai/projects#649), named in its query
// since a socket carries no header of the page's.
const subscribeTasks: TasksSocket = () => {
  const org = pageOrganizationSlug();
  // NOTE: fazer-ai/projects#851. With the organization the page holds, so a slug that names another
  // one by now is refused instead of heard.
  // `org_id=` with no id while the page does not know it yet, which tells this release from one
  // that pins nothing.
  return api.api.realtime.echo.subscribe(
    org ? { query: { org, org_id: pageOrganizationId() ?? "" } } : undefined,
  );
};

export function TasksLiveProvider({
  enabled,
  socket = subscribeTasks,
  pace = LIVE_PACE,
  children,
}: {
  enabled: boolean;
  // NOTE: null runs without a socket (tests with no server to connect to); a test that exercises
  // the socket hands in its own.
  socket?: TasksSocket | null;
  // NOTE: how often every view may be reread (`livePacer.ts`); a test hands in a quicker one.
  pace?: LivePace;
  children: ReactNode;
}) {
  const { timezone } = useMe();
  const registry = useRef(new Set<LiveRead>());
  const opens = useRef(0);
  const listeners = useRef(new Set<Listener>());
  const signal = useCallback((event: LiveSignal) => {
    for (const listener of listeners.current) listener(event);
  }, []);
  // NOTE: a view's first read waits for the socket (`fresh`): read before the open, it would have
  // to be read again when the socket opens, for whatever changed in between (below), and a new tab
  // on My tasks, Today or Next 7 days read everything twice that way (#102). A hidden tab reads at
  // once: nobody is looking at it, and since #610 it connects while hidden too, so the open rereads.
  const socketOn = enabled && socket !== null;
  const [live] = useState(() => {
    let open = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  });
  useEffect(() => {
    if (!socketOn || document.visibilityState === "hidden") {
      live.open();
      return;
    }
    const wait = setTimeout(live.open, LIVE_WAIT_MS);
    return () => clearTimeout(wait);
  }, [socketOn, live]);

  // NOTE: the counters are one more registered read, and their first read waits for the socket like
  // a view's (`fresh`): read before the open, the open would read them again (#113). Every reread
  // goes through the same fetcher, so each one counts as started after the opens so far.
  const [countsRead] = useState<LiveRead>(() => ({
    run: () => Promise.resolve(),
    readAt: 0,
  }));
  const counts = useResource(
    async () => {
      await live.promise;
      countsRead.readAt = opens.current;
      return fetchCounts();
    },
    [],
    { enabled },
  );
  countsRead.run = counts.reload;
  useEffect(() => {
    if (!enabled) return;
    registry.current.add(countsRead);
    return () => {
      registry.current.delete(countsRead);
    };
  }, [enabled, countsRead]);

  const runReads = useCallback(
    (reads: Iterable<LiveRead>) =>
      Promise.allSettled(
        [...reads].map((read) => {
          read.readAt = opens.current;
          return read.run();
        }),
      ),
    [],
  );

  // NOTE: when the latest reread of every view started, and the tab's own echoes still waiting for
  // one that covers them, by the write they name (`onMessage` below). A full reread is paced
  // (`livePacer.ts`): one in flight, one trailing, a ceiling on how many start while asks keep
  // coming, none while a 429 holds them; its start, for the echoes, is when it actually starts, not
  // when it was asked for.
  const lastFullRead = useRef(Number.NEGATIVE_INFINITY);
  const ownEchoes = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [pacer] = useState(() =>
    createPacer(() => {
      const now = performance.now();
      lastFullRead.current = now;
      for (const [origin, wait] of ownEchoes.current) {
        const answered = answeredAt(origin);
        if (answered === undefined || answered > now) continue;
        clearTimeout(wait);
        ownEchoes.current.delete(origin);
      }
      return runReads(registry.current);
    }, pace),
  );
  const invalidate = useCallback(() => pacer.request(), [pacer]);
  // NOTE: fazer-ai/projects#434. A queued write that replayed or was dropped: every open view
  // rereads (Codex r1 on #438).
  useEffect(() => onServerTask(() => invalidate()), [invalidate]);
  const heldUntil = useRef(Number.NEGATIVE_INFINITY);
  useEffect(() => {
    const onRateLimited = (event: Event) => {
      const ms = rateLimitedHoldMs(
        (event as CustomEvent<{ headers?: Headers } | null>).detail?.headers,
        pace.rateLimitedMs,
      );
      heldUntil.current = Math.max(heldUntil.current, performance.now() + ms);
      pacer.hold(ms);
    };
    window.addEventListener("api:rate-limited", onRateLimited);
    return () => {
      window.removeEventListener("api:rate-limited", onRateLimited);
      pacer.dispose();
    };
  }, [pacer, pace.rateLimitedMs]);

  // NOTE: what the pending debounce will reread: every view, or only the ones that started reading
  // before a socket open (`onOpen` below). A burst that asks for both rereads every view.
  // `dueAfter` is what a full round has to have started after to cover every ask the debounce holds
  // (Codex r5 on #293): when it fires, a round that already started past it (the write's own
  // reread, which the pace let go meanwhile) covers them, and nothing more is asked for. An event,
  // a focus or a visibility change is covered by any round started after it arrived; an expired echo
  // of this tab's write by one started after the write's answer, and by none when there was no
  // answer. The open's catch-up already checks each read's own start (`readAt`).
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const due = useRef<"all" | Set<LiveRead>>("all");
  const dueAfter = useRef(Number.NEGATIVE_INFINITY);
  const schedule = useCallback(
    (
      reads: "all" | Set<LiveRead> = "all",
      after: number = performance.now(),
    ) => {
      const pending =
        timer.current === null ? new Set<LiveRead>() : due.current;
      if (timer.current !== null) clearTimeout(timer.current);
      else dueAfter.current = Number.NEGATIVE_INFINITY;
      due.current =
        reads === "all" || pending === "all"
          ? "all"
          : new Set([...pending, ...reads]);
      dueAfter.current = Math.max(dueAfter.current, after);
      // NOTE: a 429 holds the open's catch-up too (Codex r1 on #293): the reads due wait, kept,
      // until the hold is over, and then run once, or the changes missed while the socket was down
      // would stay off screen until some later event.
      const fire = () => {
        const held = heldUntil.current - performance.now();
        if (held > 0) {
          timer.current = setTimeout(fire, held);
          return;
        }
        timer.current = null;
        const run = due.current;
        if (run === "all") {
          if (lastFullRead.current >= dueAfter.current) return;
          void invalidate();
          return;
        }
        void runReads(
          [...run].filter(
            (read) => registry.current.has(read) && read.readAt < opens.current,
          ),
        );
      };
      timer.current = setTimeout(fire, LIVE_DEBOUNCE_MS);
    },
    [invalidate, runReads],
  );
  const scheduleAll = useCallback(() => schedule("all"), [schedule]);

  // NOTE: fazer-ai/projects#288. A change to a task's attachments reaches only the reads of that
  // task's files and activity, debounced like any event and held like any reread while a 429 lasts;
  // a full reread already asked for, which starts after this, or one that started after the last ask
  // by the time the debounce fires, covers them. The echo of this tab's own upload is read the same
  // way: two requests, not a dozen.
  // NOTE: fazer-ai/projects#313. A comment the same way: the task's list of comments, its activity
  // and a read of the task, the panel's when it is open and one `GET /tasks/:id` otherwise, whose
  // `commentsCount` every row of the task shows (`commentCounts.ts`) until a full reread brings it.
  const partsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const partsDue = useRef(new Map<LivePart, Set<string>>());
  const partsDueAfter = useRef(Number.NEGATIVE_INFINITY);
  // NOTE: the tasks whose own read (the one `GET /tasks/:id` for a task with no panel open) a 429
  // refused: read again once the hold is over, through the same debounce and hold (Codex r3 on #331),
  // or the rows would keep the count from before the comment until some full round.
  const detailDue = useRef(new Set<string>());
  const fireParts = useCallback(() => {
    const held = heldUntil.current - performance.now();
    if (held > 0) {
      partsTimer.current = setTimeout(fireParts, held);
      return;
    }
    partsTimer.current = null;
    const attachments = partsDue.current.get("attachments") ?? new Set();
    const comments = partsDue.current.get("comments") ?? new Set();
    const detail = detailDue.current;
    partsDue.current = new Map();
    detailDue.current = new Set();
    if (pacer.pending() || lastFullRead.current >= partsDueAfter.current)
      return;
    const reads = [...registry.current].filter(
      (read) =>
        // NOTE: `ANY_TASK` follows a change to some task's attachments, never a batch of comments
        // alone, which would supersede a slow read of the attachment limits (Codex r7 on #331).
        (read.attachmentsOf !== undefined &&
          (read.attachmentsOf === ANY_TASK
            ? attachments.size > 0
            : attachments.has(read.attachmentsOf))) ||
        // NOTE: a panel opened on a task created offline holds its temporary id after the create
        // replays; events name the real one (Codex r74 on #438).
        (read.commentsOf !== undefined &&
          comments.has(realIdOf(read.commentsOf))) ||
        (read.detailOf !== undefined && comments.has(realIdOf(read.detailOf))),
    );
    const detailed = new Set(
      reads.map((read) =>
        read.detailOf === undefined ? undefined : realIdOf(read.detailOf),
      ),
    );
    for (const taskId of new Set([...comments, ...detail])) {
      // NOTE: a project's thread (fazer-ai/projects#407) has no task to read a count from.
      if (detailed.has(taskId) || isProjectCommentsKey(taskId)) continue;
      const readAt = tick();
      // NOTE: a task from the offline copy offers no count (Codex r14 on #437).
      fetchTaskRead(taskId).then(
        ({ task, fromCopy }) => {
          if (!fromCopy) offerCommentsCount(taskId, task.commentsCount, readAt);
        },
        (error: unknown) => {
          if (!(error instanceof ApiError) || error.status !== 429) return;
          detailDue.current.add(taskId);
          partsDueAfter.current = performance.now();
          if (partsTimer.current === null)
            partsTimer.current = setTimeout(fireParts, LIVE_DEBOUNCE_MS);
        },
      );
    }
    // NOTE: Codex r4 on #331. A read here refused with a 429 puts nothing on screen and throws
    // nothing (a resource keeps its failure to itself), so a hold that began while these reads were
    // out sends the same parts again once it is over, as the task's own read above is.
    const heldBefore = heldUntil.current;
    void runReads(reads).then(() => {
      if (heldUntil.current <= heldBefore) return;
      for (const [part, ids] of [
        ["attachments", attachments],
        ["comments", comments],
      ] as const) {
        if (ids.size === 0) continue;
        const due = partsDue.current.get(part) ?? new Set<string>();
        for (const taskId of ids) due.add(taskId);
        partsDue.current.set(part, due);
      }
      partsDueAfter.current = performance.now();
      if (partsTimer.current === null)
        partsTimer.current = setTimeout(fireParts, LIVE_DEBOUNCE_MS);
    });
  }, [pacer, runReads]);
  const invalidatePart = useCallback(
    (taskId: string, part: LivePart) => {
      partChanged(taskId, part);
      const due = partsDue.current.get(part) ?? new Set<string>();
      due.add(taskId);
      partsDue.current.set(part, due);
      if (partsTimer.current !== null) clearTimeout(partsTimer.current);
      partsDueAfter.current = performance.now();
      partsTimer.current = setTimeout(fireParts, LIVE_DEBOUNCE_MS);
    },
    [fireParts],
  );
  const invalidateAttachments = useCallback(
    (taskId: string) => invalidatePart(taskId, "attachments"),
    [invalidatePart],
  );
  const invalidateComments = useCallback(
    (taskId: string) => invalidatePart(taskId, "comments"),
    [invalidatePart],
  );
  // NOTE: fazer-ai/projects#434. A comment kept offline that replayed: its thread rereads (a
  // project's, with no part of its own, through the views) (Codex r3 on #438).
  useEffect(
    () =>
      onCommentReplayed((target) =>
        target.type === "TASK" ? invalidateComments(target.id) : invalidate(),
      ),
    [invalidateComments, invalidate],
  );
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
      if (partsTimer.current !== null) clearTimeout(partsTimer.current);
      for (const wait of ownEchoes.current.values()) clearTimeout(wait);
    },
    [],
  );

  const subscribe = useCallback(() => (socket ?? subscribeTasks)(), [socket]);
  const ws = useWebSocket<never, ServerEvent>(subscribe, {
    enabled: socketOn,
    // NOTE: fazer-ai/projects#610. The socket reconnects with the tab hidden, always: a window behind
    // others or minimized used to hear nothing after a drop (a deploy, a network change) until it was
    // shown, unless browser notifications were on (#186). The bell is the reason to stay connected,
    // whoever turned OS notifications on or not.
    pauseWhenHidden: false,
    // NOTE: events sent while the socket was down (a network blip, a hidden tab) are gone, so every
    // open rereads instead of trusting what is on screen, the first one included: the handshake runs
    // independently of each view's own initial HTTP read, and a change landing on the server in that
    // gap (after the read, before this socket subscribes) would otherwise be silently lost until
    // some other trigger (a later event, a focus, midnight) happened to run one (round 16 review).
    // Only the reads that started before the open, though: one that started after it is already
    // followed by every event past it. The project page mounts its board just after the open, and
    // the debounce, stretched by that board's first render, used to run its whole search again
    // (#102).
    onOpen: () => {
      opens.current += 1;
      live.open();
      signal({ type: "open" });
      schedule(
        new Set(
          [...registry.current].filter((read) => read.readAt < opens.current),
        ),
      );
    },
    onClose: live.open,
    onError: live.open,
    onMessage: (event) => {
      signal(event);
      // NOTE: fazer-ai/projects#407. A project's comment thread changed (a comment or a reaction):
      // only that thread rereads, keyed `p:<id>` so it never meets a task of the same id.
      if (event.type === "projects.changed" && event.action === "comments") {
        invalidateComments(projectCommentsKey(event.projectId));
        return;
      }
      // NOTE: fazer-ai/projects#59. A project write rereads every view like a task write: the tree
      // and the project page, and the task views, since a merge moves tasks and a delete trashes
      // them with no `tasks.changed` of their own, and a rename changes the title every task of the
      // project carries. The echo of this tab's own write rereads too, always: telling when a write's
      // own path already covered it took two review rounds and was still wrong (a write that
      // committed and was answered with a 502 rereads nothing there, and a read of the tree alone
      // does not cover the views), while the extra reread costs what a reconnect does (Codex r2 on
      // #140).
      // NOTE: a replaced list of statuses (Codex r3 on #312) rereads every view the same way: a task
      // carries its status, and a status moved to CANCELED takes its tasks out of the open views, so
      // a reread of the statuses alone would leave the rows behind. It is an admin's rare write.
      if (
        event.type === "projects.changed" ||
        event.type === "statuses.changed"
      ) {
        schedule();
        return;
      }
      // NOTE: fazer-ai/projects#1237. A session linked, written, renamed or removed changes the
      // `lastAgentSession` a row of its task shows its owner, the only person this event reaches. A
      // touch that only moves `last_seen_at` sends nothing, so a row's "3h" waits for the next reread.
      if (event.type === "agent-sessions.changed") {
        schedule();
        return;
      }
      if (event.type !== "tasks.changed") return;
      // NOTE: fazer-ai/projects#297. The actions that can record a completion (a roll, or the last
      // occurrence of a series completing for good): a panel's zero `completionsCount` read before
      // this is no longer trusted (`taskParts.ts`). Undoing one only lowers the count.
      if (event.action === "completed" || event.action === "rolled") {
        partChanged(event.taskId, "completions");
      }
      if (event.action === "attachments") {
        invalidateAttachments(event.taskId);
        return;
      }
      // NOTE: fazer-ai/projects#736. Who follows the task is read again with its comments, since a comment
      // changes that list too.
      if (event.action === "comments" || event.action === "subscribers") {
        invalidateComments(event.taskId);
        return;
      }
      const origin = event.origin;
      if (!isOwnOrigin(origin)) {
        schedule();
        return;
      }
      const answered = answeredAt(origin);
      if (answered !== undefined && lastFullRead.current >= answered) return;
      if (ownEchoes.current.has(origin)) return;
      ownEchoes.current.set(
        origin,
        setTimeout(() => {
          ownEchoes.current.delete(origin);
          schedule("all", answeredAt(origin) ?? Number.POSITIVE_INFINITY);
        }, OWN_ECHO_WAIT_MS),
      );
    },
  });
  // NOTE: requests getting through again after failing: a socket that gave up while offline (it
  // stops after a few failed handshakes) reconnects, and its open rereads; with it still up, every
  // view rereads, since what is on screen may be the offline copy (Codex r9 on #437).
  const wsRef = useRef(ws);
  wsRef.current = ws;
  useEffect(
    () =>
      onReconnect(() => {
        // NOTE: the reread does not wait for the socket, whose handshakes may still fail (a proxy
        // that blocks upgrades, the connection cap) while HTTP works (Codex r10 on #437).
        schedule();
        // NOTE: a hidden tab reconnects too (#610); it used to wait for the tab to show (Codex r17
        // on #437), which left a background window with no socket after an outage.
        // NOTE: only a socket that gave up: one still connecting, or with a retry scheduled, keeps
        // its attempt, which a restart would cut short (Codex r21 on #437).
        if (
          socketOn &&
          (wsRef.current.status === "error" ||
            wsRef.current.status === "disconnected") &&
          // NOTE: not one the server refused for good (Codex r23 on #437).
          !wsRef.current.refused
        )
          wsRef.current.reconnect();
      }),
    [socketOn, schedule],
  );

  useEffect(() => {
    if (!enabled) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") schedule();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", scheduleAll);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", scheduleAll);
    };
  }, [enabled, schedule, scheduleAll]);

  // NOTE: "today" is the user's day, not the browser's: the timer is armed for midnight in the
  // zone the API computes the views in, and re-armed when that zone changes.
  useEffect(() => {
    if (!enabled) return;
    let handle: ReturnType<typeof setTimeout>;
    const arm = () => {
      handle = setTimeout(() => {
        void invalidate();
        arm();
      }, msUntilNextMidnight(timezone));
    };
    arm();
    return () => clearTimeout(handle);
  }, [enabled, timezone, invalidate]);

  const register = useCallback((read: LiveRead) => {
    read.readAt = Math.max(read.readAt, opens.current);
    registry.current.add(read);
    return () => {
      registry.current.delete(read);
    };
  }, []);
  const whenLive = useCallback(() => live.promise, [live]);
  const markRead = useCallback((read: LiveRead) => {
    read.readAt = opens.current;
  }, []);

  const listen = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  const heldMs = useCallback(
    () => Math.max(0, heldUntil.current - performance.now()),
    [],
  );
  const value = useMemo<TasksLiveValue>(
    () => ({
      register,
      whenLive,
      markRead,
      invalidate,
      invalidateAttachments,
      invalidateComments,
      heldMs,
      listen,
    }),
    [
      register,
      whenLive,
      markRead,
      invalidate,
      invalidateAttachments,
      invalidateComments,
      heldMs,
      listen,
    ],
  );
  return (
    <TasksLiveContext.Provider value={value}>
      <TasksCountsContext.Provider value={enabled ? counts.data : undefined}>
        {children}
      </TasksCountsContext.Provider>
    </TasksLiveContext.Provider>
  );
}

const NOOP_VALUE: TasksLiveValue = {
  register: () => () => undefined,
  whenLive: async () => undefined,
  markRead: () => undefined,
  invalidate: async () => undefined,
  invalidateAttachments: () => undefined,
  invalidateComments: () => undefined,
  heldMs: () => 0,
  listen: () => () => undefined,
};

function useTasksLiveContext(): TasksLiveValue {
  return useContext(TasksLiveContext) ?? NOOP_VALUE;
}

// NOTE: `refetch` is read through a ref, so an inline arrow does not re-register on every render.
// `fresh` runs a view's own read once the socket is live (`whenLive`), and counts it as started
// after the open, so the open does not reread it: the board reads through it. `attachmentsOf` names
// the task whose files or activity the read shows, so a change to that task's attachments rereads
// it (and nothing else does); `commentsOf` the same for its comments, and `detailOf` the task the
// read is a read of, which a change to its comments rereads too.
export interface LiveParts {
  attachmentsOf?: string;
  commentsOf?: string;
  detailOf?: string;
}

// NOTE: the key a project's comment thread registers under (`commentsOf`) and its live event
// invalidates (fazer-ai/projects#407): a task's thread uses the task's id.
export function projectCommentsKey(projectId: string): string {
  return `p:${projectId}`;
}

function isProjectCommentsKey(key: string): boolean {
  return key.startsWith("p:");
}

export function useTasksLive(
  refetch?: Refetch,
  { attachmentsOf, commentsOf, detailOf }: LiveParts = {},
): {
  invalidate: () => Promise<void>;
  invalidateAttachments: (taskId: string) => void;
  invalidateComments: (taskId: string) => void;
  fresh: <T>(read: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
} {
  const {
    register,
    whenLive,
    markRead,
    invalidate,
    invalidateAttachments,
    invalidateComments,
  } = useTasksLiveContext();
  const ref = useRef(refetch);
  ref.current = refetch;
  const [entry] = useState<LiveRead>(() => ({
    run: () => ref.current?.() ?? Promise.resolve(),
    readAt: 0,
  }));
  entry.attachmentsOf = attachmentsOf;
  entry.commentsOf = commentsOf;
  entry.detailOf = detailOf;
  const hasRefetch = refetch !== undefined;
  useEffect(() => {
    if (!hasRefetch) return;
    return register(entry);
  }, [register, hasRefetch, entry]);
  const fresh = useCallback(
    async <T,>(read: () => Promise<T>, signal?: AbortSignal) => {
      await whenLive();
      signal?.throwIfAborted();
      markRead(entry);
      return read();
    },
    [whenLive, markRead, entry],
  );
  return { invalidate, invalidateAttachments, invalidateComments, fresh };
}

// NOTE: how long a 429 still holds every reread (`heldMs` above).
export function useLiveHold(): () => number {
  return useTasksLiveContext().heldMs;
}

// NOTE: fazer-ai/projects#297, Codex r5 on #312. Runs `run` now, or once a 429's hold is over: the
// one way a read made outside a live round is sent, the task panel's sections reading a part once
// its zero is doubted or its count goes up (`taskParts.ts`). It waits one debounce past the hold, so
// a reread the hold kept goes first (the caller then drops its own), and waits again if another
// hold began meanwhile. It returns the cancel, which the caller's effect returns as its cleanup: a
// section that unmounts (the panel closed, another tab) or whose reason changed sends nothing when
// the hold ends (Codex r6 on #312).
export function useAfterHold(): (run: () => void) => () => void {
  const heldMs = useLiveHold();
  return useCallback(
    (run: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const later = () => {
        const wait = heldMs();
        if (wait <= 0) {
          run();
          return;
        }
        timer = setTimeout(later, wait + LIVE_DEBOUNCE_MS);
      };
      later();
      return () => clearTimeout(timer);
    },
    [heldMs],
  );
}

// NOTE: `listener` is read through a ref, like `useTasksLive`'s refetch.
export function useLiveSignal(listener: Listener): void {
  const { listen } = useTasksLiveContext();
  const ref = useRef(listener);
  ref.current = listener;
  useEffect(() => listen((signal) => ref.current(signal)), [listen]);
}

export type NavCountKey = "mine" | "today" | "upcoming" | "reviews";

// NOTE: the sidebar's number for Today is the API's `todayTotal`, overdue + today, the one number
// every "Today" shows (fazer-ai/projects#220); no bucket is added up here. My tasks' is its total
// (`mine`).
export function navCount(
  counts: ViewCounts | undefined,
  key: NavCountKey,
): number | undefined {
  if (!counts) return undefined;
  if (key === "today") return counts.todayTotal;
  // NOTE: Reviews counts what waits on me (fazer-ai/projects#259), which is in Today's number too.
  if (key === "reviews") return counts.awaitingReview;
  return counts[key];
}

export function useViewCounts(): ViewCounts | undefined {
  return useContext(TasksCountsContext);
}
