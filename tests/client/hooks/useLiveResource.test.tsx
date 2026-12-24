/// <reference lib="dom" />

import { afterEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { useEffect, useState } from "react";
import { MeContext } from "@/client/contexts/MeContext";
import {
  LIVE_DEBOUNCE_MS,
  TasksLiveProvider,
} from "@/client/contexts/TasksLiveContext";
import { useLiveResource } from "@/client/hooks/useLiveResource";
import { installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";
import { fakeTimersAtMidday } from "../utils/middayClock";

let restore: (() => void) | null = null;
afterEach(() => {
  cleanup();
  jest.useRealTimers();
  restore?.();
  restore = null;
});

// NOTE: one live read of a view with several (the board's tasks, statuses, labels, people). `start`
// makes it read again, as a change of its deps does; `loads` counts every read it made.
function Resource({
  loads,
  expose,
}: {
  loads: { count: number };
  expose: (start: () => void) => void;
}) {
  const [dep, setDep] = useState(0);
  useLiveResource(async () => {
    loads.count += 1;
    return dep;
  }, [dep]);
  useEffect(() => expose(() => setDep((n) => n + 1)), [expose]);
  return null;
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
      (rest) => [item, ...rest],
    ),
  );
}

// NOTE: the clock is the test's (fake timers): the open's debounce and the socket's reconnect
// backoff pass at once, and the reads' promises settle inside the same `act`.
const tick = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
// NOTE: past the reconnect backoff's longest first delay (a second, jittered down to half).
const RECONNECT_MS = 1_000;

describe("useLiveResource", () => {
  test("for any order of the reads starting and the socket opening again, each read that started before the open is reread exactly once, and none that started after", async () => {
    // NOTE: Codex r6 on #103: the property the board's reads rely on, over every order of three
    // reads and one reconnect.
    fakeTimersAtMidday();
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 0,
        today: 0,
        inProgress: 0,
        upcoming: 0,
      }),
    });
    restore = api.restore;
    const sockets = fakeSockets();
    const loads = [{ count: 0 }, { count: 0 }, { count: 0 }];
    const starts: Array<() => void> = [];
    render(
      <MeContext.Provider
        value={{
          me: undefined,
          timezone: "America/Sao_Paulo",
          refresh: async () => {},
        }}
      >
        <TasksLiveProvider enabled socket={sockets.factory}>
          {loads.map((counter, index) => (
            <Resource
              // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of three
              key={index}
              loads={counter}
              expose={(start) => {
                starts[index] = start;
              }}
            />
          ))}
        </TasksLiveProvider>
      </MeContext.Provider>,
    );
    await tick(0);
    expect(sockets.opened).toHaveLength(1);
    act(() => sockets.opened[0]?.open());
    await tick(0);
    expect(loads.map((l) => l.count)).toEqual([1, 1, 1]);
    await tick(LIVE_DEBOUNCE_MS);
    expect(loads.map((l) => l.count)).toEqual([1, 1, 1]);

    const orders = permutations(["open", 0, 1, 2] as const);
    for (const order of orders) {
      act(() => sockets.opened.at(-1)?.drop());
      const next = sockets.opened.length + 1;
      await tick(RECONNECT_MS);
      expect(sockets.opened).toHaveLength(next);
      const before = loads.map((l) => l.count);
      const startedBeforeOpen = new Set<number>();
      let opened = false;
      for (const step of order) {
        if (step === "open") {
          act(() => sockets.opened.at(-1)?.open());
          opened = true;
        } else {
          if (!opened) startedBeforeOpen.add(step);
          act(() => starts[step]?.());
          await tick(0);
        }
      }
      await tick(LIVE_DEBOUNCE_MS);
      const rereads = loads.map(
        (l, index) => l.count - (before[index] ?? 0) - 1,
      );
      expect({ order, rereads }).toEqual({
        order,
        rereads: [0, 1, 2].map((index) =>
          startedBeforeOpen.has(index) ? 1 : 0,
        ),
      });
    }
  });
});
