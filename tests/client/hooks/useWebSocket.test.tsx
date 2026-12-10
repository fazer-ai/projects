/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { type EdenLikeSocket, useWebSocket } from "@/client/hooks/useWebSocket";

type Listener = (event: unknown) => void;

interface FakeSocket extends EdenLikeSocket<unknown, unknown> {
  fireOpen(): void;
  fireMessage(data: unknown): void;
  fireError(): void;
  fireClose(code: number, reason?: string): void;
  readyState(): number;
  sentMessages: unknown[];
  closedWith: { code: number; reason: string } | null;
}

let sockets: FakeSocket[] = [];

function makeFake(): FakeSocket {
  const listeners: Record<string, Listener[]> = {
    open: [],
    message: [],
    error: [],
    close: [],
  };
  let state: number = WebSocket.CONNECTING;
  const sent: unknown[] = [];
  let closed: { code: number; reason: string } | null = null;

  const ws = {
    get readyState() {
      return state;
    },
    // NOTE: Mirrors the real WebSocket: `close()` flips state to CLOSING
    // synchronously and dispatches the `close` event asynchronously on the
    // next microtask. The async dispatch is what lets the `reconnect()`
    // race regression test reproduce the scenario where the old socket's
    // close handler runs after the new socket has already been wired in.
    close(code?: number, reason?: string) {
      if (state === WebSocket.CLOSED || state === WebSocket.CLOSING) return;
      state = WebSocket.CLOSING;
      const ev = { code: code ?? 1000, reason: reason ?? "" };
      queueMicrotask(() => {
        state = WebSocket.CLOSED;
        closed = ev;
        for (const l of listeners.close ?? []) l(ev);
      });
    },
  } as unknown as WebSocket;

  const fake: FakeSocket = {
    ws,
    sentMessages: sent,
    get closedWith() {
      return closed;
    },
    send(data) {
      sent.push(data);
      return undefined;
    },
    on(type: string, listener: Listener) {
      const bucket = listeners[type] ?? [];
      bucket.push(listener);
      listeners[type] = bucket;
      return fake;
    },
    close() {
      ws.close();
      return undefined;
    },
    fireOpen() {
      state = WebSocket.OPEN;
      for (const l of listeners.open ?? []) l(new Event("open"));
    },
    fireMessage(data: unknown) {
      for (const l of listeners.message ?? []) l({ data });
    },
    fireError() {
      for (const l of listeners.error ?? []) l(new Event("error"));
    },
    fireClose(code: number, reason = "") {
      if (state === WebSocket.CLOSED) return;
      state = WebSocket.CLOSED;
      const ev = { code, reason };
      closed = ev;
      for (const l of listeners.close ?? []) l(ev);
    },
    readyState() {
      return state;
    },
  } as FakeSocket;

  sockets.push(fake);
  return fake;
}

function makeFactory() {
  return mock(() => makeFake());
}

// NOTE: happy-dom does not own `document.hidden` as a regular property, so
// tests that override it via `Object.defineProperty` must restore the
// original descriptor (or delete the override when none existed) to avoid
// leaking visibility state into later tests, which would silently flip
// pauseWhenHidden assertions in unrelated specs.
// NOTE: captures the hook's backoff timers (any delay of at least `minMs`) so a test reads each
// delay and runs the retry itself, with no clock involved.
function captureTimers(minMs: number) {
  const timers = new Map<number, { callback: () => void; ms: number }>();
  const delays: number[] = [];
  let nextId = 1;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    if (ms !== undefined && ms >= minMs) {
      const id = nextId++;
      timers.set(id, { callback, ms });
      delays.push(ms);
      return id as unknown as ReturnType<typeof setTimeout>;
    }
    return realSetTimeout(callback, ms);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (!timers.delete(id as unknown as number)) realClearTimeout(id);
  }) as typeof clearTimeout;
  return {
    delays,
    pending: () => timers.size,
    runAll() {
      const due = [...timers.values()];
      timers.clear();
      for (const timer of due) timer.callback();
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

function withDocumentHidden() {
  const original = Object.getOwnPropertyDescriptor(document, "hidden");
  return {
    set(hidden: boolean) {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      });
    },
    restore() {
      if (original) {
        Object.defineProperty(document, "hidden", original);
      } else {
        delete (document as { hidden?: boolean }).hidden;
      }
    },
  };
}

describe("useWebSocket", () => {
  beforeEach(() => {
    sockets = [];
  });

  afterEach(() => {
    cleanup();
  });

  test("starts in 'connecting' and moves to 'connected' on open", async () => {
    const factory = makeFactory();
    const { result } = renderHook(() => useWebSocket(factory));
    expect(result.current.status).toBe("connecting");
    act(() => sockets[0]?.fireOpen());
    await waitFor(() => {
      expect(result.current.status).toBe("connected");
    });
  });

  test("status stays 'idle' and no socket opens when enabled=false", () => {
    const factory = makeFactory();
    const { result } = renderHook(() =>
      useWebSocket(factory, { enabled: false }),
    );
    expect(result.current.status).toBe("idle");
    expect(factory).not.toHaveBeenCalled();
  });

  test("invokes onMessage and updates lastMessage", async () => {
    const onMessage = mock<(data: unknown) => void>();
    const factory = makeFactory();
    const { result } = renderHook(() => useWebSocket(factory, { onMessage }));
    act(() => sockets[0]?.fireOpen());
    act(() => sockets[0]?.fireMessage({ type: "echo", payload: "hi" }));
    await waitFor(() => {
      expect(result.current.lastMessage).toEqual({
        type: "echo",
        payload: "hi",
      });
    });
    expect(onMessage).toHaveBeenCalledWith({ type: "echo", payload: "hi" });
  });

  test("send returns false until OPEN, true after, and queues nothing", () => {
    const factory = makeFactory();
    const { result } = renderHook(() => useWebSocket(factory));
    let sentBeforeOpen = true;
    act(() => {
      sentBeforeOpen = result.current.send({ type: "ping" });
    });
    expect(sentBeforeOpen).toBe(false);
    expect(sockets[0]?.sentMessages).toEqual([]);
    act(() => sockets[0]?.fireOpen());
    let sentAfterOpen = false;
    act(() => {
      sentAfterOpen = result.current.send({ type: "ping" });
    });
    expect(sentAfterOpen).toBe(true);
    expect(sockets[0]?.sentMessages).toEqual([{ type: "ping" }]);
  });

  test("send returns false and calls onError when the underlying send throws", () => {
    const onError = mock<(event: Event) => void>();
    const factory = makeFactory();
    const { result } = renderHook(() => useWebSocket(factory, { onError }));
    act(() => sockets[0]?.fireOpen());
    // Override send to simulate a race where the socket closed between
    // our readyState check and `socket.send()`.
    const socket = sockets[0];
    if (!socket) throw new Error("expected socket");
    socket.send = () => {
      throw new Error("socket closed mid-send");
    };
    let sent = true;
    act(() => {
      sent = result.current.send({ type: "ping" });
    });
    expect(sent).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("reconnect() is a no-op when the hook is disabled", async () => {
    const factory = makeFactory();
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useWebSocket(factory, { enabled }),
      { initialProps: { enabled: true } },
    );
    act(() => sockets[0]?.fireOpen());
    expect(factory).toHaveBeenCalledTimes(1);
    rerender({ enabled: false });
    await waitFor(() => {
      expect(result.current.status).toBe("idle");
    });
    act(() => result.current.reconnect());
    // `reconnect()` while disabled must not reopen a socket — the caller
    // is in teardown / auth-loss / paused state.
    expect(factory).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe("idle");
  });

  test("unmount closes the socket with code 1000", async () => {
    const factory = makeFactory();
    const { unmount } = renderHook(() => useWebSocket(factory));
    act(() => sockets[0]?.fireOpen());
    unmount();
    await waitFor(() => {
      expect(sockets[0]?.closedWith?.code).toBe(1000);
    });
  });

  test("abnormal close transitions to 'reconnecting' and re-opens", async () => {
    const factory = makeFactory();
    const { result } = renderHook(() =>
      useWebSocket(factory, { baseDelayMs: 1, maxDelayMs: 5 }),
    );
    act(() => sockets[0]?.fireOpen());
    await waitFor(() => {
      expect(result.current.status).toBe("connected");
    });
    act(() => sockets[0]?.fireClose(1006, "network"));
    await waitFor(() => {
      expect(factory).toHaveBeenCalledTimes(2);
    });
    expect(sockets[1]).toBeDefined();
    act(() => sockets[1]?.fireOpen());
    await waitFor(() => {
      expect(result.current.status).toBe("connected");
    });
  });

  test("close code 4401 dispatches auth:unauthorized and stops reconnecting", () => {
    const handler = mock<() => void>();
    window.addEventListener("auth:unauthorized", handler);
    // NOTE: the backoff timer is captured, so "no retry" reads as nothing scheduled, with no clock.
    const timers = captureTimers(50);
    try {
      const factory = makeFactory();
      const { result } = renderHook(() => useWebSocket(factory));
      act(() => sockets[0]?.fireOpen());
      act(() => sockets[0]?.fireClose(4401, "unauthorized"));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(result.current.status).toBe("disconnected");
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      timers.restore();
      // Always tear down the global listener so a failing assertion above
      // can't leak it into later tests in the suite.
      window.removeEventListener("auth:unauthorized", handler);
    }
  });

  // NOTE: fazer-ai/projects#649. Removed from the page's organization is not a lost session: the
  // app hears organization:lost, never auth:unauthorized (which signs out and drops every copy).
  test("close code 4403 dispatches organization:lost, not auth:unauthorized, and stops reconnecting", () => {
    const lost = mock<() => void>();
    const unauthorized = mock<() => void>();
    window.addEventListener("organization:lost", lost);
    window.addEventListener("auth:unauthorized", unauthorized);
    const timers = captureTimers(50);
    try {
      const factory = makeFactory();
      const { result } = renderHook(() => useWebSocket(factory));
      act(() => sockets[0]?.fireOpen());
      act(() => sockets[0]?.fireClose(4403, "removed from this organization"));
      expect(lost).toHaveBeenCalledTimes(1);
      expect(unauthorized).not.toHaveBeenCalled();
      expect(result.current.status).toBe("disconnected");
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      timers.restore();
      window.removeEventListener("organization:lost", lost);
      window.removeEventListener("auth:unauthorized", unauthorized);
    }
  });

  // NOTE: fazer-ai/projects#851. The page's slug names another organization by now: the app hears
  // organization:moved, never organization:lost (which drops that organization's offline copy).
  test("close code 4409 dispatches organization:moved, not organization:lost, and stops reconnecting", () => {
    const moved = mock<() => void>();
    const lost = mock<() => void>();
    window.addEventListener("organization:moved", moved);
    window.addEventListener("organization:lost", lost);
    const timers = captureTimers(50);
    try {
      const factory = makeFactory();
      const { result } = renderHook(() => useWebSocket(factory));
      act(() => sockets[0]?.fireOpen());
      act(() =>
        sockets[0]?.fireClose(4409, "this address names another organization"),
      );
      expect(moved).toHaveBeenCalledTimes(1);
      expect(lost).not.toHaveBeenCalled();
      expect(result.current.status).toBe("disconnected");
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      timers.restore();
      window.removeEventListener("organization:moved", moved);
      window.removeEventListener("organization:lost", lost);
    }
  });

  // NOTE: fazer-ai/projects#887. The instance operator suspended the socket's organization: the app
  // hears organization:suspended, never organization:lost (which would say the person left it) nor
  // auth:unauthorized, and the socket stops retrying.
  test("close code 4423 dispatches organization:suspended, not organization:lost, and stops reconnecting", () => {
    const suspended = mock<() => void>();
    const lost = mock<() => void>();
    const unauthorized = mock<() => void>();
    window.addEventListener("organization:suspended", suspended);
    window.addEventListener("organization:lost", lost);
    window.addEventListener("auth:unauthorized", unauthorized);
    const timers = captureTimers(50);
    try {
      const factory = makeFactory();
      const { result } = renderHook(() => useWebSocket(factory));
      act(() => sockets[0]?.fireOpen());
      act(() => sockets[0]?.fireClose(4423, "organization suspended"));
      expect(suspended).toHaveBeenCalledTimes(1);
      expect(lost).not.toHaveBeenCalled();
      expect(unauthorized).not.toHaveBeenCalled();
      expect(result.current.status).toBe("disconnected");
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      timers.restore();
      window.removeEventListener("organization:suspended", suspended);
      window.removeEventListener("organization:lost", lost);
      window.removeEventListener("auth:unauthorized", unauthorized);
    }
  });

  test("reconnect() resets attempts and reopens", async () => {
    const factory = makeFactory();
    const { result } = renderHook(() => useWebSocket(factory));
    act(() => sockets[0]?.fireOpen());
    act(() => result.current.reconnect());
    await waitFor(() => {
      expect(factory).toHaveBeenCalledTimes(2);
      expect(sockets[0]?.closedWith?.code).toBe(1000);
    });
  });

  test("autoReconnect=false leaves status 'disconnected' on close", async () => {
    const factory = makeFactory();
    const { result } = renderHook(() =>
      useWebSocket(factory, { autoReconnect: false }),
    );
    act(() => sockets[0]?.fireOpen());
    act(() => sockets[0]?.fireClose(1006));
    await waitFor(() => {
      expect(result.current.status).toBe("disconnected");
    });
    expect(factory).toHaveBeenCalledTimes(1);
  });

  test("status moves to 'error' after maxAttempts failed reconnects", () => {
    // NOTE: We close *without* opening, so `attemptRef` is never reset.
    // With maxAttempts=2, the 3rd close in sequence trips the limit branch.
    const factory = makeFactory();
    const timers = captureTimers(50);
    try {
      const { result } = renderHook(() =>
        useWebSocket(factory, { maxAttempts: 2 }),
      );
      for (let i = 0; i < 2; i++) {
        act(() => sockets[i]?.fireClose(1006));
        expect(timers.pending()).toBe(1);
        act(() => timers.runAll());
        expect(factory).toHaveBeenCalledTimes(i + 2);
      }
      act(() => sockets[2]?.fireClose(1006));
      expect(result.current.status).toBe("error");
      // No 4th socket: the limit gated the reconnect.
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(3);
    } finally {
      timers.restore();
    }
  });

  test("close code 1008 is terminal: status 'error' with no reconnect", () => {
    // Server-side policy violation (cap hit, schema reject). Reconnecting
    // would dogpile the same rejection, so the hook parks immediately
    // instead of going through the retry budget.
    const factory = makeFactory();
    const timers = captureTimers(50);
    try {
      const { result } = renderHook(() =>
        useWebSocket(factory, { maxAttempts: 5 }),
      );
      act(() => sockets[0]?.fireOpen());
      act(() => sockets[0]?.fireClose(1008, "policy"));
      expect(result.current.status).toBe("error");
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      timers.restore();
    }
  });

  test("after 3 close-before-open events the hook retries every maxDelayMs instead of parking (#610)", async () => {
    // NOTE: a server restarting for a deploy refuses upgrades for a few seconds; three quick
    // refusals used to park the hook at "error" for good. Past the cap it slows down instead,
    // still bounded by maxAttempts.
    const factory = makeFactory();
    const timers = captureTimers(50);
    try {
      const { result } = renderHook(() =>
        useWebSocket(factory, {
          maxAttempts: 50,
          baseDelayMs: 100,
          maxDelayMs: 5_000,
        }),
      );
      for (let i = 0; i < 3; i++) {
        act(() => sockets[i]?.fireClose(1006));
        expect(timers.pending()).toBe(1);
        act(() => timers.runAll());
        expect(factory).toHaveBeenCalledTimes(i + 2);
      }
      expect(timers.delays.slice(0, 2).every((ms) => ms < 5_000)).toBe(true);
      expect(timers.delays[2]).toBe(5_000);
      expect(result.current.status).toBe("reconnecting");
      act(() => sockets[3]?.fireOpen());
      expect(result.current.status).toBe("connected");
    } finally {
      timers.restore();
    }
  });

  test("a successful open resets the handshake-failure counter", () => {
    // After opening once, the hook should be willing to ride out long
    // bursts of in-flight disconnects without the handshake cap kicking
    // in: that cap is for sessions that never connect at all.
    const factory = makeFactory();
    const timers = captureTimers(50);
    try {
      const { result } = renderHook(() =>
        useWebSocket(factory, {
          maxAttempts: 10,
          baseDelayMs: 100,
          maxDelayMs: 5_000,
        }),
      );
      act(() => sockets[0]?.fireOpen());
      expect(result.current.status).toBe("connected");
      // Fail three times in a row, the last two without opening: the cap would slow the retry
      // down to maxDelayMs if the counter had not been cleared by the prior successful open.
      for (let i = 0; i < 3; i++) {
        act(() => sockets[i]?.fireClose(1006));
        expect(timers.pending()).toBe(1);
        act(() => timers.runAll());
        expect(factory).toHaveBeenCalledTimes(i + 2);
      }
      expect(timers.delays.every((ms) => ms < 5_000)).toBe(true);
      // Still reconnecting, not parked at error.
      expect(result.current.status).toBe("reconnecting");
    } finally {
      timers.restore();
    }
  });

  test("onError fires when the subscribe factory throws", () => {
    const onError = mock<(event: Event) => void>();
    const factory = mock(() => {
      throw new Error("boom");
    });
    const { result } = renderHook(() => useWebSocket(factory, { onError }));
    expect(result.current.status).toBe("error");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("onError fires on socket error events", () => {
    const onError = mock<(event: Event) => void>();
    const factory = makeFactory();
    renderHook(() => useWebSocket(factory, { onError }));
    act(() => sockets[0]?.fireError());
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test("toggling enabled false closes the socket and parks status at 'idle'", async () => {
    const factory = makeFactory();
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useWebSocket(factory, { enabled }),
      { initialProps: { enabled: true } },
    );
    act(() => sockets[0]?.fireOpen());
    expect(result.current.status).toBe("connected");
    rerender({ enabled: false });
    await waitFor(() => {
      expect(sockets[0]?.closedWith?.code).toBe(1000);
      expect(result.current.status).toBe("idle");
    });
  });

  test("reconnect() does not double-schedule when the old socket closes late", async () => {
    // Regression: in production the old socket's `close` event lands one
    // microtask AFTER reconnect() has created and wired up the new socket.
    // Without the `socketRef.current !== socket` guard, the old handler
    // would call `setTimeout(connect, …)` and a third socket would be
    // opened. The fake's `ws.close()` mirrors that async dispatch via
    // `queueMicrotask`, so this test exercises the exact race.
    const factory = makeFactory();
    const timers = captureTimers(50);
    try {
      const { result } = renderHook(() => useWebSocket(factory));
      act(() => sockets[0]?.fireOpen());
      expect(factory).toHaveBeenCalledTimes(1);

      act(() => result.current.reconnect());
      // At this point: factory called twice (old + new); old socket is
      // CLOSING with its close dispatch queued on the microtask queue.
      expect(factory).toHaveBeenCalledTimes(2);

      // Drain the queued microtask (old socket close): the buggy code would schedule a retry here.
      await act(async () => {});
      expect(sockets[0]?.closedWith?.code).toBe(1000);
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(sockets.length).toBe(2);
    } finally {
      timers.restore();
    }
  });

  test("visibility resume does not revive a hook parked by autoReconnect=false", () => {
    const factory = makeFactory();
    const timers = captureTimers(50);
    const visibility = withDocumentHidden();
    try {
      const { result } = renderHook(() =>
        useWebSocket(factory, { autoReconnect: false, pauseWhenHidden: true }),
      );
      act(() => sockets[0]?.fireOpen());
      act(() => sockets[0]?.fireClose(1006));
      expect(result.current.status).toBe("disconnected");
      // NOTE: Simulate a hidden then visible cycle. The hook is parked at
      // "disconnected" with autoReconnect=false; visibility must not
      // resurrect it.
      visibility.set(true);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      visibility.set(false);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(result.current.status).toBe("disconnected");
    } finally {
      visibility.restore();
      timers.restore();
    }
  });

  test("pagehide closes the socket synchronously", async () => {
    const factory = makeFactory();
    renderHook(() => useWebSocket(factory));
    act(() => sockets[0]?.fireOpen());
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await waitFor(() => {
      expect(sockets[0]?.closedWith?.code).toBe(1000);
    });
  });

  test("pageshow with persisted=true reopens after pagehide", async () => {
    const factory = makeFactory();
    renderHook(() => useWebSocket(factory));
    act(() => sockets[0]?.fireOpen());
    expect(factory).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await waitFor(() => {
      expect(sockets[0]?.closedWith?.code).toBe(1000);
    });

    // bfcache restore: page comes back without a full reload.
    act(() => {
      const event = new Event("pageshow") as Event & { persisted: boolean };
      Object.defineProperty(event, "persisted", {
        configurable: true,
        get: () => true,
      });
      window.dispatchEvent(event);
    });
    await waitFor(() => {
      expect(factory).toHaveBeenCalledTimes(2);
    });
  });

  test("pageshow without persisted does not reopen", async () => {
    const factory = makeFactory();
    const timers = captureTimers(50);
    try {
      renderHook(() => useWebSocket(factory));
      act(() => sockets[0]?.fireOpen());
      act(() => {
        window.dispatchEvent(new Event("pagehide"));
      });
      await act(async () => {});
      expect(sockets[0]?.closedWith?.code).toBe(1000);
      // Regular pageshow after a real reload would have persisted=false; in
      // that case the bfcache restoration path should NOT fire.
      act(() => {
        const event = new Event("pageshow") as Event & { persisted: boolean };
        Object.defineProperty(event, "persisted", {
          configurable: true,
          get: () => false,
        });
        window.dispatchEvent(event);
      });
      expect(timers.pending()).toBe(0);
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      timers.restore();
    }
  });

  test("becoming visible revives a hook parked at maxAttempts, with a fresh budget (#610)", () => {
    const factory = makeFactory();
    const timers = captureTimers(50);
    const visibility = withDocumentHidden();
    try {
      const { result } = renderHook(() =>
        useWebSocket(factory, { maxAttempts: 1, pauseWhenHidden: true }),
      );
      // First close drives attemptRef from 0 to 1 (== limit), scheduling
      // one reconnect attempt; second close hits the cap and parks "error".
      act(() => sockets[0]?.fireClose(1006));
      expect(timers.pending()).toBe(1);
      act(() => timers.runAll());
      expect(factory).toHaveBeenCalledTimes(2);
      act(() => sockets[1]?.fireClose(1006));
      expect(result.current.status).toBe("error");
      expect(timers.pending()).toBe(0);
      visibility.set(true);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      visibility.set(false);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(factory).toHaveBeenCalledTimes(3);
      // NOTE: the budget is fresh: the revived attempt failing still retries instead of parking
      // again, and the retry opens.
      act(() => sockets[2]?.fireClose(1006));
      expect(timers.pending()).toBe(1);
      act(() => timers.runAll());
      expect(factory).toHaveBeenCalledTimes(4);
      act(() => sockets[3]?.fireOpen());
      expect(result.current.status).toBe("connected");
    } finally {
      visibility.restore();
      timers.restore();
    }
  });
  // NOTE: fazer-ai/projects#610 (from fazer-ai/bunfire#490). A socket dropped while the tab is hidden comes back on its backoff,
  // without waiting for the tab to show, and gets what is sent after it reopens.
  test("by default, a socket dropped while hidden reconnects without the tab showing", () => {
    const factory = makeFactory();
    const received: unknown[] = [];
    const timers = captureTimers(50);
    const visibility = withDocumentHidden();
    try {
      renderHook(() =>
        useWebSocket(factory, {
          onMessage: (data) => received.push(data),
        }),
      );
      act(() => sockets[0]?.fireOpen());
      visibility.set(true);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => sockets[0]?.fireClose(1006));
      expect(timers.pending()).toBe(1);
      act(() => timers.runAll());
      expect(factory).toHaveBeenCalledTimes(2);
      expect(document.hidden).toBe(true);
      act(() => sockets[1]?.fireOpen());
      act(() => sockets[1]?.fireMessage({ type: "after-reopen" }));
      expect(received).toEqual([{ type: "after-reopen" }]);
    } finally {
      visibility.restore();
      timers.restore();
    }
  });

  test("with pauseWhenHidden, a socket dropped while hidden waits for the tab to show, then tries once", () => {
    const factory = makeFactory();
    const timers = captureTimers(50);
    const visibility = withDocumentHidden();
    try {
      renderHook(() => useWebSocket(factory, { pauseWhenHidden: true }));
      act(() => sockets[0]?.fireOpen());
      visibility.set(true);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => sockets[0]?.fireClose(1006));
      // NOTE: whatever the hook scheduled runs now; a paused hook must not open a socket from it.
      act(() => timers.runAll());
      expect(factory).toHaveBeenCalledTimes(1);
      visibility.set(false);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(factory).toHaveBeenCalledTimes(2);
    } finally {
      visibility.restore();
      timers.restore();
    }
  });

  test("a retry already scheduled when the tab hides still runs, by default", async () => {
    const factory = makeFactory();
    const timers = new Map<number, () => void>();
    let nextTimer = 1;
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    renderHook(() =>
      useWebSocket(factory, { baseDelayMs: 1_000, maxDelayMs: 1_000 }),
    );
    act(() => sockets[0]?.fireOpen());
    const visibility = withDocumentHidden();
    // NOTE: the backoff timer is captured instead of waited for, so the test reads no clock.
    globalThis.setTimeout = ((callback: () => void, ms?: number) => {
      if (ms && ms >= 500) {
        const id = nextTimer++;
        timers.set(id, callback);
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      return realSetTimeout(callback, ms);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (!timers.delete(id as unknown as number)) realClearTimeout(id);
    }) as typeof clearTimeout;
    try {
      act(() => sockets[0]?.fireClose(1006));
      expect(timers.size).toBe(1);
      visibility.set(true);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(timers.size).toBe(1);
      act(() => {
        for (const callback of timers.values()) callback();
      });
      expect(factory).toHaveBeenCalledTimes(2);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      visibility.restore();
    }
  });

  test("becoming visible revives a hook that gave up while hidden, with a fresh handshake budget", async () => {
    const factory = makeFactory();
    const timers = captureTimers(50);
    const visibility = withDocumentHidden();
    try {
      const { result } = renderHook(() =>
        useWebSocket(factory, {
          maxAttempts: 4,
          baseDelayMs: 100,
          maxDelayMs: 5_000,
        }),
      );
      visibility.set(true);
      document.dispatchEvent(new Event("visibilitychange"));
      for (let i = 0; i < 4; i++) {
        act(() => sockets[i]?.fireClose(1006));
        act(() => timers.runAll());
      }
      act(() => sockets[4]?.fireClose(1006));
      expect(result.current.status).toBe("error");
      expect(factory).toHaveBeenCalledTimes(5);
      visibility.set(false);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(factory).toHaveBeenCalledTimes(6);
      // NOTE: fresh budget: the revived attempt failing retries on the fast backoff again.
      timers.delays.length = 0;
      act(() => sockets[5]?.fireClose(1006));
      expect(timers.delays).toHaveLength(1);
      expect(timers.delays[0]).toBeLessThan(5_000);
    } finally {
      visibility.restore();
      timers.restore();
    }
  });
  // NOTE: fazer-ai/projects#186 (Codex r4 on #189), kept by #610: a caller that turns the pause off
  // while its hidden tab sits parked gets the socket back at once; one with the pause off from the
  // start never retries on mount a socket whose factory threw.
  test("turning pauseWhenHidden off while a hidden tab sits parked reconnects it now", () => {
    const factory = makeFactory();
    const timers = captureTimers(50);
    const visibility = withDocumentHidden();
    try {
      const { rerender } = renderHook(
        ({ pause }: { pause: boolean }) =>
          useWebSocket(factory, { pauseWhenHidden: pause }),
        { initialProps: { pause: true } },
      );
      act(() => sockets[0]?.fireOpen());
      visibility.set(true);
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      act(() => sockets[0]?.fireClose(1006));
      act(() => timers.runAll());
      expect(factory).toHaveBeenCalledTimes(1);
      rerender({ pause: false });
      expect(factory).toHaveBeenCalledTimes(2);
    } finally {
      visibility.restore();
      timers.restore();
    }
  });
});
