/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MeContext } from "@/client/contexts/MeContext";
import {
  LIVE_DEBOUNCE_MS,
  OWN_ECHO_WAIT_MS,
  TasksLiveProvider,
  type TasksSocket,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { liveFetch, nextLiveOrigin } from "@/client/lib/liveOrigin";
import type { LivePace } from "@/client/lib/livePacer";
import { deferred, installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { holdMidday } from "../utils/middayClock";

// NOTE: fazer-ai/projects#288. A batch of 27 uploads to one task cost a full reread of every view
// per file (about a dozen requests each), 380 requests in a minute against a limit of 300 per
// client IP, and 67 reads answered 429. Here: a change to a task's attachments rereads only that
// task's files and activity, a burst of events or of the tab's own writes costs a bounded number
// of full rereads with at most one in flight, and a 429 holds every reread until the window resets.

holdMidday();

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  restore?.();
  restore = null;
});

// NOTE: a pace with no ceiling worth the name, for the tests about everything else.
const LOOSE: LivePace = { burst: 1000, refillMs: 1, rateLimitedMs: 1000 };

let counted = 0;
let countsAnswer: () => unknown = () => ({
  overdue: 0,
  today: 0,
  todayTotal: 0,
  inProgress: 0,
  upcoming: 0,
});
function setup() {
  counted = 0;
  countsAnswer = () => ({
    overdue: 0,
    today: counted,
    todayTotal: counted,
    inProgress: 0,
    upcoming: 0,
  });
  const api = installFakeApi({
    "GET /api/v1/views/counts": () => {
      counted += 1;
      return countsAnswer();
    },
  });
  restore = api.restore;
}

function View({
  onRead,
  attachmentsOf,
  onApi,
}: {
  onRead: () => Promise<void>;
  attachmentsOf?: string;
  onApi?: (api: ReturnType<typeof useTasksLive>) => void;
}) {
  const live = useTasksLive(onRead, { attachmentsOf });
  useEffect(() => onApi?.(live), [live, onApi]);
  return null;
}

const wrap = (
  ui: React.ReactNode,
  socket: TasksSocket | null,
  pace: LivePace,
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

const wait = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

const changed = (taskId: string, action: string, origin?: string) => ({
  type: "tasks.changed",
  taskId,
  projectId: "1",
  action,
  ...(origin ? { origin } : {}),
});

async function opened(ui: React.ReactNode, pace: LivePace) {
  const sockets = fakeSockets();
  render(wrap(ui, sockets.factory, pace));
  await act(async () => {});
  act(() => sockets.opened[0]?.open());
  await wait(LIVE_DEBOUNCE_MS + 50);
  const send = (event: unknown) => act(() => sockets.opened[0]?.message(event));
  return { send };
}

describe("TasksLiveProvider under a burst (fazer-ai/projects#288)", () => {
  test("a change to a task's attachments rereads only the reads of that task's attachments, a burst of them once", async () => {
    setup();
    const reads = { list: 0, files7: 0, files8: 0 };
    const { send } = await opened(
      <>
        <View onRead={async () => void reads.list++} />
        <View onRead={async () => void reads.files7++} attachmentsOf="7" />
        <View onRead={async () => void reads.files8++} attachmentsOf="8" />
      </>,
      LOOSE,
    );
    const before = { ...reads, counted };

    act(() => {
      for (let i = 0; i < 5; i++) send(changed("7", "attachments"));
    });
    await wait(LIVE_DEBOUNCE_MS + 100);
    expect(reads.files7 - before.files7).toBe(1);
    expect(reads.list).toBe(before.list);
    expect(reads.files8).toBe(before.files8);
    expect(counted).toBe(before.counted);

    // NOTE: uploads that finish a few seconds apart, the case the debounce never folded, and the
    // echo of this tab's own upload: each a reread of the task's files, never of every view.
    for (let i = 0; i < 3; i++) {
      send(changed("7", "attachments", `other-tab-${i}`));
      await wait(LIVE_DEBOUNCE_MS + 50);
    }
    expect(reads.files7 - before.files7).toBe(4);
    expect(reads.list).toBe(before.list);
    expect(counted).toBe(before.counted);

    // NOTE: anything else about the task still rereads every view, the attachments' reads included.
    send(changed("7", "updated"));
    await waitFor(() => expect(reads.list).toBe(before.list + 1), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    expect(reads.files7 - before.files7).toBe(5);
    expect(counted).toBe(before.counted + 1);
  });

  test("this tab's own attachment change rereads the task's attachments, not every view", async () => {
    setup();
    const reads = { list: 0, files: 0 };
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    await opened(
      <>
        <View onRead={async () => void reads.list++} />
        <View
          onRead={async () => void reads.files++}
          attachmentsOf="7"
          onApi={(api) => {
            holder.live = api;
          }}
        />
      </>,
      LOOSE,
    );
    const before = { ...reads, counted };
    act(() => {
      for (let i = 0; i < 3; i++) holder.live?.invalidateAttachments("7");
    });
    await wait(LIVE_DEBOUNCE_MS + 100);
    expect(reads.files - before.files).toBe(1);
    expect(reads.list).toBe(before.list);
    expect(counted).toBe(before.counted);
  });

  test("events that keep coming while a full reread is in flight start one trailing reread after it, not one each", async () => {
    setup();
    let started = 0;
    let gate = deferred();
    const { send } = await opened(
      <View
        onRead={() => {
          started += 1;
          return gate.promise;
        }}
      />,
      LOOSE,
    );
    gate.resolve();
    const base = started;
    gate = deferred();

    send(changed("7", "updated", "other-tab-a"));
    await waitFor(() => expect(started).toBe(base + 1), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    for (let i = 0; i < 4; i++) {
      send(changed(String(10 + i), "updated", "other-tab-b"));
      await wait(LIVE_DEBOUNCE_MS + 50);
    }
    expect(started).toBe(base + 1);

    const first = gate;
    gate = deferred();
    await act(async () => first.resolve());
    await waitFor(() => expect(started).toBe(base + 2), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    await act(async () => gate.resolve());
    await wait(LIVE_DEBOUNCE_MS + 50);
    expect(started).toBe(base + 2);
  });

  test("many writes of this tab rereading at once share one reread in flight and one after it, and each settles", async () => {
    setup();
    let started = 0;
    let gate = deferred();
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    await opened(
      <View
        onRead={() => {
          started += 1;
          return gate.promise;
        }}
        onApi={(api) => {
          holder.live = api;
        }}
      />,
      LOOSE,
    );
    gate.resolve();
    await act(async () => {});
    const base = started;
    gate = deferred();
    const first = gate;

    let settled = 0;
    act(() => {
      for (let i = 0; i < 10; i++)
        void holder.live?.invalidate().then(() => void settled++);
    });
    await act(async () => {});
    expect(started).toBe(base + 1);
    gate = deferred();
    await act(async () => first.resolve());
    await waitFor(() => expect(started).toBe(base + 2));
    expect(settled).toBe(1);
    await act(async () => gate.resolve());
    await waitFor(() => expect(settled).toBe(10));
    expect(started).toBe(base + 2);
  });

  // NOTE: verifier s6 on #293. A write of this tab costs the reread its own invalidate runs, paced;
  // its echo, whether it arrives before the answer or after, and however long the pace holds that
  // reread back, adds none.
  test("the echo of this tab's own write adds no reread to the one the write runs, even while the pace holds it", async () => {
    setup();
    let reads = 0;
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    const { send } = await opened(
      <View
        onRead={async () => void reads++}
        onApi={(api) => {
          holder.live = api;
        }}
      />,
      { burst: 1, refillMs: 3000, rateLimitedMs: 1000 },
    );
    await wait(3000);
    const base = reads;
    const write = async (echoFirst: boolean) => {
      const origin = nextLiveOrigin();
      if (echoFirst) send(changed("7", "updated", origin));
      await act(async () => {
        await liveFetch("/api/v1/tasks/7", {
          method: "PATCH",
          headers: { "X-Live-Origin": origin },
        });
      });
      act(() => void holder.live?.invalidate());
      if (!echoFirst) send(changed("7", "updated", origin));
    };
    await write(false);
    await wait(200);
    await write(true);
    await wait(200);
    await write(false);
    await wait(OWN_ECHO_WAIT_MS + 3000 + LIVE_DEBOUNCE_MS + 200);
    expect(reads - base).toBe(2);
  }, 20_000);

  // NOTE: Codex r5 on #293. With the bucket empty, the echo's wait ran out, its debounce started,
  // and a token came free in between: the write's own reread started, covering the echo, and the
  // debounce then asked for one more full round anyway.
  test("an echo whose wait ran out does not ask for a round when the write's own reread started meanwhile", async () => {
    setup();
    let reads = 0;
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    const { send } = await opened(
      <View
        onRead={async () => void reads++}
        onApi={(api) => {
          holder.live = api;
        }}
      />,
      { burst: 1, refillMs: 2500, rateLimitedMs: 1000 },
    );
    await wait(2600);
    await act(async () => {
      await holder.live?.invalidate();
    });
    const base = reads;
    await wait(400);
    const origin = nextLiveOrigin();
    await act(async () => {
      await liveFetch("/api/v1/tasks/7", {
        method: "PATCH",
        headers: { "X-Live-Origin": origin },
      });
    });
    act(() => void holder.live?.invalidate());
    send(changed("7", "updated", origin));
    await wait(OWN_ECHO_WAIT_MS + 2500 * 2 + LIVE_DEBOUNCE_MS + 300);
    expect(reads - base).toBe(1);
  }, 20_000);

  // NOTE: the same rule for anyone's event: a round that started after it arrived, before its
  // debounce fired, already read what it announced.
  test("an event whose debounce finds a round started after it asks for no other", async () => {
    setup();
    let reads = 0;
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    const { send } = await opened(
      <View
        onRead={async () => void reads++}
        onApi={(api) => {
          holder.live = api;
        }}
      />,
      LOOSE,
    );
    const base = reads;
    send(changed("8", "updated", "other-tab-f"));
    await wait(50);
    await act(async () => {
      await holder.live?.invalidate();
    });
    await wait(LIVE_DEBOUNCE_MS + 150);
    expect(reads - base).toBe(1);
  });

  test("a change to a task's attachments whose debounce finds a full round started after it reads nothing more", async () => {
    setup();
    let files = 0;
    const holder: { live: ReturnType<typeof useTasksLive> | null } = {
      live: null,
    };
    const { send } = await opened(
      <View
        onRead={async () => void files++}
        attachmentsOf="7"
        onApi={(api) => {
          holder.live = api;
        }}
      />,
      LOOSE,
    );
    const base = files;
    send(changed("7", "attachments", "other-tab-g"));
    await wait(50);
    await act(async () => {
      await holder.live?.invalidate();
    });
    await wait(LIVE_DEBOUNCE_MS + 150);
    expect(files - base).toBe(1);
  });

  test("a steady stream of events costs at most the pace's ceiling of full rereads, and the last one still lands", async () => {
    setup();
    const pace: LivePace = { burst: 2, refillMs: 1500, rateLimitedMs: 1000 };
    let version = 0;
    const seen: number[] = [];
    const { send } = await opened(
      <View
        onRead={async () => {
          seen.push(version);
        }}
      />,
      pace,
    );
    const base = seen.length;
    const events = 12;
    for (let i = 0; i < events; i++) {
      version += 1;
      send(changed(String(i), "updated", "other-tab-c"));
      await wait(LIVE_DEBOUNCE_MS + 50);
    }
    // NOTE: 12 events over about 4.2 s: 2 from the bucket and one per 1.5 s refilled, so 5 at
    // most, and the trailing one, which may wait for its token, reads the last event.
    await waitFor(() => expect(seen.at(-1)).toBe(events), {
      timeout: pace.refillMs * 2,
    });
    const full = seen.length - base;
    expect(full).toBeLessThanOrEqual(
      pace.burst +
        Math.ceil(((LIVE_DEBOUNCE_MS + 50) * events) / pace.refillMs),
    );
    expect(full).toBeLessThan(events);
  }, 20_000);

  test("a 429 holds the reads of a task's attachments too, when nothing else asks for a reread", async () => {
    setup();
    let files = 0;
    const { send } = await opened(
      <View onRead={async () => void files++} attachmentsOf="7" />,
      LOOSE,
    );
    const base = files;
    act(() => {
      window.dispatchEvent(
        new CustomEvent("api:rate-limited", {
          detail: { headers: new Headers({ "RateLimit-Reset": "2" }) },
        }),
      );
    });
    for (let i = 0; i < 3; i++) {
      send(changed("7", "attachments", "other-tab-e"));
      await wait(LIVE_DEBOUNCE_MS + 50);
    }
    expect(files).toBe(base);
    await waitFor(() => expect(files).toBe(base + 1), { timeout: 3000 });
  }, 10_000);

  // NOTE: Codex r1 on #293. A socket that comes back during a hold read what it found reading at
  // once, while the limiter still refused it, and nothing read it again after the hold.
  test("a socket that comes back during a 429 hold catches up once the hold is over, not before", async () => {
    setup();
    let reads = 0;
    const sockets = fakeSockets();
    render(
      wrap(<View onRead={async () => void reads++} />, sockets.factory, LOOSE),
    );
    await act(async () => {});
    act(() => sockets.opened[0]?.open());
    await wait(LIVE_DEBOUNCE_MS + 50);
    const base = reads;
    act(() => {
      window.dispatchEvent(
        new CustomEvent("api:rate-limited", {
          detail: { headers: new Headers({ "RateLimit-Reset": "3" }) },
        }),
      );
    });
    act(() => sockets.opened[0]?.drop());
    await waitFor(() => expect(sockets.opened).toHaveLength(2), {
      timeout: 2000,
    });
    act(() => sockets.opened[1]?.open());
    await wait(LIVE_DEBOUNCE_MS + 100);
    expect(reads).toBe(base);
    await waitFor(() => expect(reads).toBe(base + 1), { timeout: 4000 });
    await wait(LIVE_DEBOUNCE_MS + 50);
    expect(reads).toBe(base + 1);
  }, 15_000);

  test("a 429 on a live reread holds every reread until the window resets, then reads once", async () => {
    setup();
    let reads = 0;
    let files = 0;
    const { send } = await opened(
      <>
        <View onRead={async () => void reads++} />
        <View onRead={async () => void files++} attachmentsOf="7" />
      </>,
      LOOSE,
    );
    const base = { reads, files };
    countsAnswer = () =>
      new Response(JSON.stringify({ error: "Too many requests" }), {
        status: 429,
        headers: { "content-type": "application/json", "RateLimit-Reset": "2" },
      });

    send(changed("7", "updated", "other-tab-d"));
    await waitFor(() => expect(reads).toBe(base.reads + 1), {
      timeout: LIVE_DEBOUNCE_MS * 4,
    });
    const limited = counted;
    countsAnswer = () => ({
      overdue: 0,
      today: 0,
      todayTotal: 0,
      inProgress: 0,
      upcoming: 0,
    });

    // NOTE: the window resets in 2 s; nothing rereads before that, whatever arrives.
    for (let i = 0; i < 3; i++) {
      send(changed(String(20 + i), "updated", "other-tab-d"));
      send(changed("7", "attachments", "other-tab-d"));
      await wait(LIVE_DEBOUNCE_MS + 50);
    }
    expect(reads).toBe(base.reads + 1);
    expect(files).toBe(base.files + 1);
    expect(counted).toBe(limited);

    await waitFor(() => expect(reads).toBe(base.reads + 2), {
      timeout: 3000,
    });
    await wait(LIVE_DEBOUNCE_MS + 100);
    expect(reads).toBe(base.reads + 2);
    expect(counted).toBe(limited + 1);
  }, 10_000);
});
