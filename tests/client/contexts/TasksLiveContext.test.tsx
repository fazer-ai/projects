/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { memo, useEffect } from "react";
import { MeContext } from "@/client/contexts/MeContext";
import {
  LIVE_DEBOUNCE_MS,
  LIVE_WAIT_MS,
  navCount,
  OWN_ECHO_WAIT_MS,
  TasksLiveProvider,
  type TasksSocket,
  useTasksLive,
  useViewCounts,
} from "@/client/contexts/TasksLiveContext";
import {
  reportNetworkFailure,
  reportResponse,
} from "@/client/lib/connectivity";
import { liveFetch, nextLiveOrigin } from "@/client/lib/liveOrigin";
import { LIVE_PACE, type LivePace } from "@/client/lib/livePacer";
import {
  countIsCurrent,
  taskReadSettled,
  taskReadStarted,
} from "@/client/lib/taskParts";
import { deferred, installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";

holdMidday();

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

describe("navCount", () => {
  // NOTE: fazer-ai/projects#220. Today is the API's `todayTotal` as it is: nothing is added up here,
  // so a breakdown that does not sum to it (in progress, by the status alone) never leaks in.
  test("Today is the API's todayTotal, never the buckets added up; the others are their own count", () => {
    const counts = {
      overdue: 2,
      today: 3,
      todayTotal: 5,
      inProgress: 3,
      upcoming: 3,
      mine: 9,
      noDate: 4,
      inbox: 2,
      awaitingReview: 0,
      waitingOnOthers: 0,
    };
    expect(navCount(counts, "today")).toBe(5);
    expect(navCount(counts, "upcoming")).toBe(3);
    expect(navCount(counts, "mine")).toBe(9);
    expect(navCount(undefined, "today")).toBeUndefined();
  });
});

describe("TasksLiveProvider", () => {
  let counted = 0;
  function setup() {
    counted = 0;
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => {
        counted += 1;
        return {
          overdue: 0,
          today: counted,
          todayTotal: counted,
          inProgress: 0,
          upcoming: 0,
        };
      },
    });
    restore = api.restore;
  }

  function View({
    onRead,
    onApi,
  }: {
    onRead: () => Promise<void>;
    onApi?: (api: ReturnType<typeof useTasksLive>) => void;
  }) {
    const live = useTasksLive(onRead);
    useEffect(() => onApi?.(live), [live, onApi]);
    return null;
  }

  function Counts({ seen }: { seen: (n: number | undefined) => void }) {
    seen(useViewCounts()?.today);
    return null;
  }

  const wrap = (
    ui: React.ReactNode,
    socket: TasksSocket | null = null,
    pace?: LivePace,
  ) => (
    <MeContext.Provider
      value={{
        me: undefined,
        timezone: "America/Sao_Paulo",
        refresh: async () => {},
      }}
    >
      <TasksLiveProvider enabled socket={socket} pace={pace}>
        {ui}
      </TasksLiveProvider>
    </MeContext.Provider>
  );

  test("a burst of focus events rereads every view and the counters once", async () => {
    setup();
    let reads = 0;
    render(wrap(<View onRead={async () => void reads++} />));
    await act(async () => {});
    expect(counted).toBe(1);
    act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(reads).toBe(1), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    expect(counted).toBe(2);
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(reads).toBe(1);
  });

  test("the tab regaining focus rereads, and so does it becoming visible, each on its own", async () => {
    setup();
    let reads = 0;
    render(wrap(<View onRead={async () => void reads++} />));
    await act(async () => {});
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(reads).toBe(1), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(reads).toBe(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
  });

  test("invalidate rereads at once and settles only when every read has", async () => {
    setup();
    const gate = deferred();
    let live: ReturnType<typeof useTasksLive> | null = null;
    let seen: number | undefined;
    render(
      wrap(
        <>
          <View
            onRead={() => gate.promise}
            onApi={(api) => {
              live = api;
            }}
          />
          <Counts
            seen={(n) => {
              seen = n;
            }}
          />
        </>,
      ),
    );
    await act(async () => {});
    expect(seen).toBe(1);
    let settled = false;
    act(() => {
      void live?.invalidate().then(() => {
        settled = true;
      });
    });
    await act(async () => {});
    expect(settled).toBe(false);
    await act(async () => gate.resolve());
    expect(settled).toBe(true);
    expect(seen).toBe(2);
  });

  test("a view that unmounts is no longer reread", async () => {
    setup();
    let reads = 0;
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    const view = render(
      wrap(
        <View
          onRead={async () => void reads++}
          onApi={(api) => {
            holder.live = api;
          }}
        />,
      ),
    );
    await act(async () => {});
    const invalidate = holder.live?.invalidate;
    view.rerender(wrap(null));
    await act(async () => {
      await invalidate?.();
    });
    expect(reads).toBe(0);
  });
  test("a tasks.changed event rereads every view and the counters, once per burst; other events do not", async () => {
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    render(wrap(<View onRead={async () => void reads++} />, sockets.factory));
    await act(async () => {});
    const idle = () =>
      act(async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
        );
      });

    // NOTE: the open itself rereads too (round 16 review), settled here so the assertions below are
    // about the MESSAGES that follow it, not this one's own debounced reread.
    act(() => sockets.opened[0]?.open());
    await idle();
    expect(reads).toBe(1);

    act(() => sockets.opened[0]?.message({ type: "notifications.changed" }));
    await idle();
    expect(reads).toBe(1);

    act(() => {
      for (const action of ["created", "updated", "completed"]) {
        sockets.opened[0]?.message({
          type: "tasks.changed",
          taskId: "7",
          projectId: "1",
          action,
        });
      }
    });
    await waitFor(() => expect(reads).toBe(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    expect(counted).toBe(2);
    await idle();
    expect(reads).toBe(2);
  });

  // NOTE: fazer-ai/projects#317. A link nests subtasks in the rows and draws the Gantt's arrows, so
  // its event rereads every view and the counters, like any other change to a task.
  test("a links event rereads every view and the counters, once per burst", async () => {
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    render(wrap(<View onRead={async () => void reads++} />, sockets.factory));
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(reads).toBe(1);
    act(() => {
      for (const taskId of ["7", "8"]) {
        sockets.opened[0]?.message({
          type: "tasks.changed",
          taskId,
          projectId: "1",
          action: "links",
          origin: "another-tab-1",
        });
      }
    });
    await waitFor(() => expect(reads).toBe(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    expect(counted).toBe(2);
  });

  // NOTE: fazer-ai/projects#313. A comment changes only the task's comments and its count, so its
  // event rereads no view and not the counters (the reads of that task's comments do, see
  // `comments-live.test.tsx`); it marks the task's comments changed, so a zero counted before it is
  // no longer trusted.
  test("a comments event rereads no view and not the counters, and no zero comments count read before it is trusted", async () => {
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    render(wrap(<View onRead={async () => void reads++} />, sockets.factory));
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(reads).toBe(1);
    const countedBefore = counted;
    const asOf = taskReadStarted("7");
    taskReadSettled("7", asOf, true);
    expect(countIsCurrent("7", "comments", asOf)).toBe(true);

    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "1",
        action: "comments",
        origin: "another-tab-1",
      }),
    );
    expect(countIsCurrent("7", "comments", asOf)).toBe(false);
    expect(countIsCurrent("7", "attachments", asOf)).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, LIVE_DEBOUNCE_MS * 3));
    });
    expect(reads).toBe(1);
    expect(counted).toBe(countedBefore);
  });

  test("an open rereads only the views already reading when it came, however late its debounce fires", async () => {
    // NOTE: #102. A view that starts reading after the socket opened is already subscribed to every
    // change that follows its read, so the open has nothing to add to it. The project page mounts
    // its board a moment after the socket opens, and the debounce, stretched by the board's own
    // first render, used to fire after the board had registered and read all its pages again.
    setup();
    const sockets = fakeSockets();
    let early = 0;
    let late = 0;
    const view = render(
      wrap(<View onRead={async () => void early++} />, sockets.factory),
    );
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    view.rerender(
      wrap(
        <>
          <View onRead={async () => void early++} />
          <View onRead={async () => void late++} />
        </>,
        sockets.factory,
      ),
    );
    const idle = () =>
      act(async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
        );
      });
    await idle();
    expect(early).toBe(1);
    expect(late).toBe(0);
    expect(counted).toBe(1);

    // NOTE: past the open, it is a view like any other: an event rereads it, and so does the next
    // open after a drop, which it was already reading for.
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "7",
        projectId: "1",
        action: "updated",
      }),
    );
    await idle();
    expect([early, late]).toEqual([2, 1]);
    act(() => sockets.opened[0]?.drop());
    await waitFor(() => expect(sockets.opened).toHaveLength(2), {
      timeout: 3000,
    });
    act(() => sockets.opened[1]?.open());
    await waitFor(() => expect([early, late]).toEqual([3, 2]), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
  });

  for (const before of [false, true]) {
    test(`${before ? "a focus right before the open" : "an event right after the open"} still rereads every view, the ones that came after the open included`, async () => {
      setup();
      const sockets = fakeSockets();
      let early = 0;
      let late = 0;
      const view = render(
        wrap(<View onRead={async () => void early++} />, sockets.factory),
      );
      await act(async () => {});
      if (before) act(() => void window.dispatchEvent(new Event("focus")));
      act(() => sockets.opened[0]?.open());
      view.rerender(
        wrap(
          <>
            <View onRead={async () => void early++} />
            <View onRead={async () => void late++} />
          </>,
          sockets.factory,
        ),
      );
      if (!before)
        act(() =>
          sockets.opened[0]?.message({
            type: "tasks.changed",
            taskId: "7",
            projectId: "1",
            action: "created",
          }),
        );
      await act(async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
        );
      });
      expect([early, late]).toEqual([1, 1]);
    });
  }

  test("a view the open found but that unmounts before its reread is not reread", async () => {
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    const view = render(
      wrap(<View onRead={async () => void reads++} />, sockets.factory),
    );
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    view.rerender(wrap(null, sockets.factory));
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(reads).toBe(0);
    expect(counted).toBe(1);
  });

  test("every open rereads, the first one included, and so does a socket that comes back after a drop", async () => {
    // NOTE: the first open used to read nothing more, on the theory that each view's own initial
    // HTTP fetch already covers it. That handshake runs independently of those reads, though: a
    // change landing on the server in the gap between them (after the read, before this socket
    // subscribes) was silently lost until some other trigger happened to run one (round 16 review).
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    render(wrap(<View onRead={async () => void reads++} />, sockets.factory));
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, LIVE_DEBOUNCE_MS + 50),
      );
    });
    expect(reads).toBe(1);
    // NOTE: #113. The counters' first read waits for the socket like a view's, so the first open
    // has nothing of theirs to read again; a socket that comes back rereads them like any view.
    expect(counted).toBe(1);

    // NOTE: the hook opens the next socket after its backoff (half a second to a second).
    act(() => sockets.opened[0]?.drop());
    await waitFor(() => expect(sockets.opened).toHaveLength(2), {
      timeout: 3000,
    });
    act(() => sockets.opened[1]?.open());
    await waitFor(() => expect(reads).toBe(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    expect(counted).toBe(2);
  });
  // NOTE: a view whose first read goes through `fresh`, as the board's does.
  function FreshView({ onRead }: { onRead: () => Promise<void> }) {
    const live = useTasksLive(onRead);
    const { fresh } = live;
    useEffect(() => {
      void fresh(onRead);
    }, [fresh, onRead]);
    return null;
  }

  const wait = (ms: number) =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });

  test("a first read through fresh waits for the socket to open, and the open does not read it again", async () => {
    // NOTE: #102. A new tab on My tasks read before the socket opened, and the open, rightly, read
    // it all again for whatever changed in between: two rounds of every page.
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    const onRead = async () => void reads++;
    render(wrap(<FreshView onRead={onRead} />, sockets.factory));
    await wait(50);
    expect(reads).toBe(0);
    expect(counted).toBe(0);
    act(() => sockets.opened[0]?.open());
    await waitFor(() => expect(reads).toBe(1));
    await wait(LIVE_DEBOUNCE_MS + 100);
    expect(reads).toBe(1);
    expect(counted).toBe(1);
  });

  test("a socket that does not open in time lets the first read go, and its open reads it again", async () => {
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    const onRead = async () => void reads++;
    render(wrap(<FreshView onRead={onRead} />, sockets.factory));
    await wait(LIVE_WAIT_MS + 50);
    expect(reads).toBe(1);
    act(() => sockets.opened[0]?.open());
    await waitFor(() => expect(reads).toBe(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
  });

  test("without a socket a first read through fresh goes at once", async () => {
    setup();
    let reads = 0;
    const onRead = async () => void reads++;
    render(wrap(<FreshView onRead={onRead} />));
    await waitFor(() => expect(reads).toBe(1));
  });

  test("the echo of the tab's own write is dropped only once a reread started after that write's answer", async () => {
    // NOTE: #102: completing a task reread every view through `invalidate`, then again on the event
    // the same write had published. #103 r3: a reread that is merely recent proves nothing, it may
    // have started before the write committed.
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    render(
      wrap(
        <View
          onRead={async () => void reads++}
          onApi={(api) => {
            holder.live = api;
          }}
        />,
        sockets.factory,
        // NOTE: eight full rereads in about eight seconds, past the default pace's ceiling, which
        // `TasksLiveBurst.test.tsx` covers (fazer-ai/projects#288); here only the echoes count.
        { ...LIVE_PACE, burst: 100 },
      ),
    );
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    await wait(LIVE_DEBOUNCE_MS + 50);
    expect(reads).toBe(1);
    const echo = (origin: string) =>
      act(() =>
        sockets.opened[0]?.message({
          type: "tasks.changed",
          taskId: "7",
          projectId: "1",
          action: "updated",
          origin,
        }),
      );
    const answer = (origin: string) =>
      act(async () => {
        await liveFetch("/api/v1/tasks/7", {
          method: "PATCH",
          headers: { "X-Live-Origin": origin },
        });
      });
    const invalidate = () =>
      act(async () => {
        await holder.live?.invalidate();
      });

    // NOTE: the echo before the write's answer, then the write's reread; and one just after it.
    const first = nextLiveOrigin();
    await echo(first);
    await answer(first);
    await invalidate();
    const second = nextLiveOrigin();
    await answer(second);
    await invalidate();
    await echo(second);
    await wait(OWN_ECHO_WAIT_MS + LIVE_DEBOUNCE_MS + 100);
    expect(reads).toBe(3);

    // NOTE: a reread that started before the write's answer does not cover its echo, however
    // close; nor does anything when the write never rereads: the echo rereads, late.
    await invalidate();
    const third = nextLiveOrigin();
    await answer(third);
    await echo(third);
    await wait(LIVE_DEBOUNCE_MS + 100);
    expect(reads).toBe(4);
    await waitFor(() => expect(reads).toBe(5), {
      timeout: OWN_ECHO_WAIT_MS + LIVE_DEBOUNCE_MS * 2,
    });

    // NOTE: nor does one that starts while the write is still on its way, echo already in.
    const fourth = nextLiveOrigin();
    await echo(fourth);
    await invalidate();
    await answer(fourth);
    expect(reads).toBe(6);
    await waitFor(() => expect(reads).toBe(7), {
      timeout: OWN_ECHO_WAIT_MS + LIVE_DEBOUNCE_MS * 2,
    });

    // NOTE: anyone else's change, another tab's included, is read at the usual pace.
    await echo("another-tab-1");
    await waitFor(() => expect(reads).toBe(8), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
  }, 20_000);

  // NOTE: fazer-ai/projects#59. The sidebar's tree is one of the registered reads, as is the project
  // page's detail: a project write from another tab or another person reaches them this way.
  test("a projects.changed from anyone else rereads every view and the counters, once per burst", async () => {
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    render(wrap(<View onRead={async () => void reads++} />, sockets.factory));
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    await wait(LIVE_DEBOUNCE_MS + 50);
    expect(reads).toBe(1);
    const before = counted;

    act(() => {
      for (const action of ["created", "moved", "merged"]) {
        sockets.opened[0]?.message({
          type: "projects.changed",
          projectId: "4",
          action,
          origin: "another-tab-3",
        });
      }
    });
    await waitFor(() => expect(reads).toBe(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    expect(counted).toBe(before + 1);
    await wait(LIVE_DEBOUNCE_MS + 50);
    expect(reads).toBe(2);
  });

  // NOTE: Codex r2 on #140. A rename that committed and was answered with a 502 skips its own
  // reread, and a read of the tree alone (a toggle of "show archived") covers neither the project
  // page nor the task views that carry the title. The echo of the tab's own project write always
  // rereads every view.
  test("the echo of the tab's own project write rereads every view, whatever its answer and whatever was read since", async () => {
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    render(wrap(<View onRead={async () => void reads++} />, sockets.factory));
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    await wait(LIVE_DEBOUNCE_MS + 50);
    expect(reads).toBe(1);
    const write = (status: number) =>
      act(async () => {
        const origin = nextLiveOrigin();
        const faked = globalThis.fetch;
        globalThis.fetch = (async () =>
          new Response("{}", { status })) as unknown as typeof fetch;
        try {
          await liveFetch("/api/v1/projects/4", {
            method: "PATCH",
            headers: { "X-Live-Origin": origin },
          });
          await liveFetch("/api/v1/projects/tree?includeArchived=true");
        } finally {
          globalThis.fetch = faked;
        }
        sockets.opened[0]?.message({
          type: "projects.changed",
          projectId: "4",
          action: "updated",
          origin,
        });
      });

    await write(502);
    await waitFor(() => expect(reads).toBe(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    await write(200);
    await waitFor(() => expect(reads).toBe(3), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
  });

  test("the echo of a write that failed in transit always rereads, even after a reread that followed the failure", async () => {
    // NOTE: #103 r4. A request the network dropped may still commit on the server; the reread its
    // failure path runs may come before that commit, so it covers nothing.
    setup();
    const sockets = fakeSockets();
    let reads = 0;
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    render(
      wrap(
        <View
          onRead={async () => void reads++}
          onApi={(api) => {
            holder.live = api;
          }}
        />,
        sockets.factory,
      ),
    );
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    await wait(LIVE_DEBOUNCE_MS + 50);
    expect(reads).toBe(1);
    const origin = nextLiveOrigin();
    const faked = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    try {
      await act(async () => {
        await liveFetch("/api/v1/tasks", {
          method: "POST",
          headers: { "X-Live-Origin": origin },
        }).catch(() => undefined);
      });
    } finally {
      globalThis.fetch = faked;
    }
    await act(async () => {
      await holder.live?.invalidate();
    });
    expect(reads).toBe(2);
    act(() =>
      sockets.opened[0]?.message({
        type: "tasks.changed",
        taskId: "9",
        projectId: "1",
        action: "created",
        origin,
      }),
    );
    await waitFor(() => expect(reads).toBe(3), {
      timeout: OWN_ECHO_WAIT_MS + LIVE_DEBOUNCE_MS * 2,
    });
  }, 10_000);

  test("a reread of the counters renders the counters, not every view that only reads or invalidates", async () => {
    // NOTE: #102. Every row of a list reaches the provider through its actions (`invalidate`); with
    // the counters in the same value, each reread of them rendered every mounted row again.
    setup();
    let renders = 0;
    let seen: number | undefined;
    const Row = memo(function Row() {
      useTasksLive();
      renders += 1;
      return null;
    });
    render(
      wrap(
        <>
          <Row />
          <Counts
            seen={(n) => {
              seen = n;
            }}
          />
        </>,
      ),
    );
    await waitFor(() => expect(seen).toBe(1));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(seen).toBe(2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    expect(renders).toBe(1);
  });

  // NOTE: Codex r9 on #437. Requests getting through again after failing reconnect a socket that is
  // not up, and with it up, reread every view: what is on screen may be the offline copy.
  // NOTE: fazer-ai/projects#610. Failed handshakes no longer park the socket: past three it retries
  // every maxDelayMs (30 s) by itself, so the connection coming back rereads and leaves that retry
  // alone; a socket that really gave up (its attempts ran out) is reconnected by it, which
  // TasksLiveKeepAlive.test.tsx covers. The 30 s retry is captured and run here, never waited for.
  test("the connection coming back rereads, and leaves a socket slowed by failed handshakes to its retry", async () => {
    setup();
    const sockets = fakeSockets();
    // NOTE: the hook's backoff timers (450 ms up to its 30 s maxDelayMs) are captured and run by
    // hand, so no retry waits on the clock; the reads' debounce, the first read's wait (LIVE_WAIT_MS)
    // and the provider's longer timers keep the real one, like the rest of this file.
    const backoff: { callback: () => void; ms: number }[] = [];
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((callback: () => void, ms?: number) => {
      if (
        ms !== undefined &&
        ms >= 450 &&
        ms <= 30_000 &&
        ms !== LIVE_WAIT_MS
      ) {
        backoff.push({ callback, ms });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(callback, ms);
    }) as typeof setTimeout;
    try {
      let reads = 0;
      render(wrap(<View onRead={async () => void reads++} />, sockets.factory));
      await act(async () => {});
      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(sockets.opened).toHaveLength(attempt);
        act(() => sockets.opened[attempt - 1]?.drop());
        await act(async () => {});
        expect(backoff).toHaveLength(attempt);
        if (attempt < 3) {
          expect(backoff[attempt - 1]?.ms).toBeLessThan(30_000);
          act(() => backoff[attempt - 1]?.callback());
        }
      }
      // NOTE: three failed handshakes slow the retry down to maxDelayMs instead of parking.
      expect(backoff[2]?.ms).toBe(30_000);
      const slow = [backoff[2]?.callback];
      act(() => {
        reportNetworkFailure();
        reportResponse();
      });
      await act(async () => {});
      expect(sockets.opened).toHaveLength(3);
      expect(backoff).toHaveLength(3);
      // NOTE: the reread does not wait for the socket to open (Codex r10 on #437).
      await waitFor(() => expect(reads).toBe(1), {
        timeout: LIVE_DEBOUNCE_MS * 4,
      });
      act(() => slow[0]?.());
      expect(sockets.opened).toHaveLength(4);
      act(() => sockets.opened[3]?.open());
      await waitFor(() => expect(reads).toBe(2), {
        timeout: LIVE_DEBOUNCE_MS * 4,
      });
      act(() => {
        reportNetworkFailure();
        reportResponse();
      });
      await waitFor(() => expect(reads).toBe(3), {
        timeout: LIVE_DEBOUNCE_MS * 4,
      });
      expect(sockets.opened).toHaveLength(4);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  // NOTE: Codex r23 on #437.
  test("the connection coming back leaves a socket the server refused for good alone", async () => {
    setup();
    const sockets = fakeSockets();
    render(wrap(<View onRead={async () => {}} />, sockets.factory));
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    act(() => sockets.opened[0]?.drop(1008));
    await act(async () => {});
    act(() => {
      reportNetworkFailure();
      reportResponse();
    });
    await act(async () => {});
    expect(sockets.opened).toHaveLength(1);
  });

  // NOTE: Codex r21 on #437.
  test("the connection coming back leaves a socket still connecting to its attempt", async () => {
    setup();
    const sockets = fakeSockets();
    render(wrap(<View onRead={async () => {}} />, sockets.factory));
    await act(async () => {});
    expect(sockets.opened).toHaveLength(1);
    act(() => {
      reportNetworkFailure();
      reportResponse();
    });
    await act(async () => {});
    expect(sockets.opened).toHaveLength(1);
  });
});
