/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { MeContext } from "@/client/contexts/MeContext";
import { TasksLiveProvider } from "@/client/contexts/TasksLiveContext";
import {
  reportNetworkFailure,
  reportResponse,
} from "@/client/lib/connectivity";
import { installFakeApi } from "../utils/fakeApi";
import { fakeSockets } from "../utils/fakeSockets";

// NOTE: fazer-ai/projects#610. The app's socket reconnects while the tab is hidden, whether browser
// notifications are on or not: a window behind others heard nothing after a deploy until it was
// clicked. The reconnect timers are captured and run by the test, so no test waits for real time.

let hidden = false;
let restoreApi: (() => void) | null = null;
let restoreTimers: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restoreApi?.();
  restoreApi = null;
  restoreTimers?.();
  restoreTimers = null;
  hidden = false;
  delete (document as { hidden?: unknown }).hidden;
  delete (document as { visibilityState?: unknown }).visibilityState;
});

// NOTE: the hook's backoff is 0.5 to 30 s; the provider's own debounces are shorter and run for real.
function captureBackoff() {
  const timers = new Map<number, () => void>();
  let nextId = 1;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    if (ms !== undefined && ms >= 450) {
      const id = nextId++;
      timers.set(id, callback);
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(callback, ms);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (!timers.delete(id as unknown as number)) realClearTimeout(id);
  }) as typeof clearTimeout;
  restoreTimers = () => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  };
  return {
    runAll() {
      const due = [...timers.values()];
      timers.clear();
      act(() => {
        for (const callback of due) callback();
      });
    },
  };
}

function mount() {
  restoreApi = installFakeApi({}).restore;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  });
  const sockets = fakeSockets();
  const timers = captureBackoff();
  render(
    <MeContext.Provider
      value={{ me: undefined, timezone: "UTC", refresh: async () => {} }}
    >
      <TasksLiveProvider enabled socket={sockets.factory}>
        <span />
      </TasksLiveProvider>
    </MeContext.Provider>,
  );
  return { sockets, timers };
}

function setHidden(value: boolean) {
  hidden = value;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

// NOTE: the default budget is 10 attempts; a socket that never opens again spends them all.
function giveUp(
  sockets: ReturnType<typeof fakeSockets>,
  timers: ReturnType<typeof captureBackoff>,
) {
  for (let i = 0; i <= 10; i++) {
    act(() => sockets.opened[sockets.opened.length - 1]?.drop());
    timers.runAll();
  }
}

describe("TasksLiveProvider while the tab is hidden", () => {
  test("a socket that drops reconnects without the tab coming back", () => {
    const { sockets, timers } = mount();
    act(() => sockets.opened[0]?.open());
    setHidden(true);
    act(() => sockets.opened[0]?.drop());
    timers.runAll();
    expect(sockets.opened.length).toBe(2);
  });

  test("a reconnect scheduled while visible still runs when the tab hides", () => {
    const { sockets, timers } = mount();
    act(() => sockets.opened[0]?.open());
    act(() => sockets.opened[0]?.drop());
    setHidden(true);
    timers.runAll();
    expect(sockets.opened.length).toBe(2);
  });

  test("an outage that fails the handshake again and again keeps retrying, it does not give up after three", () => {
    const { sockets, timers } = mount();
    act(() => sockets.opened[0]?.open());
    setHidden(true);
    for (let i = 0; i < 5; i++) {
      act(() => sockets.opened[sockets.opened.length - 1]?.drop());
      timers.runAll();
    }
    expect(sockets.opened.length).toBe(6);
    act(() => sockets.opened[5]?.open());
  });

  test("a socket that gave up while hidden comes back when the tab shows", () => {
    const { sockets, timers } = mount();
    act(() => sockets.opened[0]?.open());
    setHidden(true);
    giveUp(sockets, timers);
    const before = sockets.opened.length;
    // NOTE: given up for real: nothing left to run opens another socket while the tab stays hidden.
    timers.runAll();
    expect(sockets.opened.length).toBe(before);
    setHidden(false);
    expect(sockets.opened.length).toBe(before + 1);
  });

  test("the connection coming back reconnects a hidden tab's socket that gave up", () => {
    const { sockets, timers } = mount();
    act(() => sockets.opened[0]?.open());
    setHidden(true);
    giveUp(sockets, timers);
    const before = sockets.opened.length;
    act(() => {
      reportNetworkFailure();
      reportResponse();
    });
    expect(sockets.opened.length).toBe(before + 1);
  });

  test("a socket the server refused stays closed, hidden or shown", () => {
    const { sockets, timers } = mount();
    act(() => sockets.opened[0]?.open());
    setHidden(true);
    act(() => sockets.opened[0]?.drop(1008));
    timers.runAll();
    setHidden(false);
    act(() => {
      reportNetworkFailure();
      reportResponse();
    });
    timers.runAll();
    expect(sockets.opened.length).toBe(1);
  });
});
