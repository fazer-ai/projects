import { useCallback, useEffect, useRef, useState } from "react";

export type ConnectionStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "disconnected"
  | "reconnecting"
  | "error";

// NOTE: Duck-typed shape that matches `EdenWS<Schema>` from
// `@elysiajs/eden`. We do not import `EdenWS` directly because it isn't part
// of the top-level package export; relying on the public surface (send, on,
// close, ws) keeps us robust against internal restructuring of the eden
// package while preserving end-to-end inference at the call site (the
// consumer's factory closes over `api.<route>.subscribe`).
export interface EdenLikeSocket<TIn, TOut> {
  ws: WebSocket;
  send(data: TIn): unknown;
  on(type: "open", listener: (event: Event) => void): unknown;
  on(type: "close", listener: (event: CloseEvent) => void): unknown;
  on(type: "error", listener: (event: Event) => void): unknown;
  on(type: "message", listener: (event: { data: TOut }) => void): unknown;
  close(): unknown;
}

export interface UseWebSocketOptions<TOut> {
  enabled?: boolean;
  autoReconnect?: boolean;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  pauseWhenHidden?: boolean;
  onOpen?: () => void;
  onMessage?: (data: TOut) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (event: Event) => void;
}

export interface UseWebSocketResult<TIn, TOut> {
  status: ConnectionStatus;
  lastMessage: TOut | null;
  // NOTE: `send` returns `true` on success, `false` when the socket is
  // not open or the underlying `.send()` throws. Callers that need
  // delivery guarantees should buffer when `false` is returned and
  // retry on the next `connected` transition.
  send: (data: TIn) => boolean;
  close: (code?: number, reason?: string) => void;
  reconnect: () => void;
  // NOTE: the server refused this session for good (a terminal close code, or the session lost):
  // retrying would meet the same refusal, so nothing outside the hook should restart it (Codex r23
  // on #437).
  refused?: boolean;
}

const AUTH_LOST_CLOSE_CODES = new Set([4401, 4402]);
// NOTE: Codes the server uses to signal "do not retry": 1008 is sent on
// policy violations (per-user connection cap, invalid message). Reconnecting
// from these would dogpile the same rejection the server just made — surface
// it as an error instead and let the user act (refresh, log out, reduce
// tabs) rather than burning the retry budget on a permanent reject.
const TERMINAL_CLOSE_CODES = new Set([1008]);
// NOTE: fazer-ai/projects#649. The session stands but this page's organization is no longer the
// person's: the app drops that organization's copy and reloads, it does not sign the person out.
const ORGANIZATION_LOST_CLOSE_CODE = 4403;
// NOTE: fazer-ai/projects#887. The instance operator suspended the socket's organization.
const ORGANIZATION_SUSPENDED_CLOSE_CODE = 4423;
// NOTE: fazer-ai/projects#851. The page's slug names another organization by now: the app reloads at
// it, keeping every organization's offline copy.
const ORGANIZATION_MOVED_CLOSE_CODE = 4409;
// NOTE: Close-before-open events in a row after which the hook stops its
// fast backoff and retries only every `maxDelayMs`, until `maxAttempts` runs
// out. A failed handshake is often permanent (auth lost, origin blocked), but
// it is also what a server restarting for a deploy answers for a few seconds,
// so it slows the hook down instead of parking it (fazer-ai/projects#610,
// from fazer-ai/bunfire#490).
const MAX_HANDSHAKE_FAILURES = 3;

const DEFAULTS = {
  enabled: true,
  autoReconnect: true,
  maxAttempts: 10,
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  // NOTE: fazer-ai/projects#610. Off by default: the socket that is open stays open while the tab
  // is hidden anyway, so pausing only decides whether a DROPPED one comes back, and a window behind
  // others (or minimized) then heard nothing until it was shown. The server caps sockets per user,
  // so a background tab reconnecting costs one connection it was already allowed.
  pauseWhenHidden: false,
};

function backoffDelay(attempt: number, baseMs: number, maxMs: number): number {
  const exponential = Math.min(maxMs, baseMs * 2 ** attempt);
  // NOTE: 50–100% jitter window avoids the thundering-herd when many
  // clients reconnect at once (e.g. after a server restart).
  return exponential * (0.5 + Math.random() * 0.5);
}

// NOTE: React hook around Eden Treaty's `subscribe()` factory with
// reconnection, status reporting, and Page Visibility-aware backoff.
// The `subscribe` argument is a thunk that returns a fresh socket each
// time it is invoked. It must be stable across renders (define outside
// the component or wrap in `useCallback`); the hook does not re-subscribe
// when the factory identity changes — call `reconnect()` to apply new
// args. Typical usage:
//   const subscribe = useCallback(() => api.api.realtime.echo.subscribe(), []);
//   const { status, lastMessage, send } = useWebSocket<TIn, TOut>(subscribe);
export function useWebSocket<TIn, TOut>(
  subscribe: () => EdenLikeSocket<TIn, TOut>,
  options: UseWebSocketOptions<TOut> = {},
): UseWebSocketResult<TIn, TOut> {
  const opts = { ...DEFAULTS, ...options };
  // NOTE: Only the two flags that gate effect setup are destructured here;
  // the rest are read through `optsRef.current` inside the close handler so
  // they stay live across re-renders without re-running the effect.
  const { enabled, pauseWhenHidden } = opts;

  const [status, setStatus] = useState<ConnectionStatus>(
    enabled ? "connecting" : "idle",
  );
  const [lastMessage, setLastMessage] = useState<TOut | null>(null);
  const [refused, setRefused] = useState(false);

  const socketRef = useRef<EdenLikeSocket<TIn, TOut> | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);
  const handshakeFailuresRef = useRef(0);
  const intentionallyClosedRef = useRef(false);
  const pageHiddenRef = useRef(false);
  const subscribeRef = useRef(subscribe);
  const enabledRef = useRef(enabled);
  // NOTE: Keep latest callbacks in refs so we don't re-open the socket
  // on each render that produces fresh function identities.
  const optsRef = useRef(opts);
  optsRef.current = opts;
  subscribeRef.current = subscribe;
  enabledRef.current = enabled;

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const connect = useCallback(() => {
    intentionallyClosedRef.current = false;
    setRefused(false);
    setStatus(attemptRef.current === 0 ? "connecting" : "reconnecting");

    let socket: EdenLikeSocket<TIn, TOut>;
    try {
      socket = subscribeRef.current();
    } catch (err) {
      setStatus("error");
      optsRef.current.onError?.(new ErrorEvent("error", { error: err }));
      return;
    }
    socketRef.current = socket;
    // NOTE: Closure-captured per-socket flag: lets the close handler
    // tell apart "we never finished the handshake" (auth/network/origin
    // /etc.) from "we were connected and then dropped" (server restart,
    // idle timeout, user navigated). The two paths cap retries
    // differently.
    let opened = false;

    // NOTE: Each socket's listeners capture `socket` in closure and guard
    // against `socketRef.current` pointing at a *different* socket. This
    // matters during `reconnect()`: closing the old socket runs its close
    // handler one tick later, by which time `socketRef.current` is already
    // the new socket. Without this guard, the old handler would schedule a
    // duplicate reconnect timer and a third socket would be opened. When
    // `socketRef.current === null` (manual close / unmount), the handler
    // does proceed, because the `intentionallyClosedRef` branch below is
    // what drives the final status transition.
    const isCurrent = () =>
      socketRef.current === null || socketRef.current === socket;

    socket.on("open", () => {
      if (!isCurrent()) return;
      opened = true;
      attemptRef.current = 0;
      handshakeFailuresRef.current = 0;
      setStatus("connected");
      optsRef.current.onOpen?.();
    });

    socket.on("message", (event) => {
      if (!isCurrent()) return;
      setLastMessage(event.data);
      optsRef.current.onMessage?.(event.data);
    });

    socket.on("error", (event) => {
      if (!isCurrent()) return;
      optsRef.current.onError?.(event);
    });

    socket.on("close", (event) => {
      if (!isCurrent()) return;
      optsRef.current.onClose?.(event.code, event.reason);

      if (AUTH_LOST_CLOSE_CODES.has(event.code)) {
        // NOTE: Server signaled the session is no longer valid; mirror
        // the HTTP 401 channel so AuthContext clears the user and the
        // app navigates to the login screen.
        intentionallyClosedRef.current = true;
        setRefused(true);
        setStatus("disconnected");
        window.dispatchEvent(
          new CustomEvent("auth:unauthorized", { detail: { from: "socket" } }),
        );
        return;
      }

      if (event.code === ORGANIZATION_MOVED_CLOSE_CODE) {
        intentionallyClosedRef.current = true;
        setRefused(true);
        setStatus("disconnected");
        window.dispatchEvent(new CustomEvent("organization:moved"));
        return;
      }

      if (event.code === ORGANIZATION_SUSPENDED_CLOSE_CODE) {
        intentionallyClosedRef.current = true;
        setRefused(true);
        setStatus("disconnected");
        window.dispatchEvent(new CustomEvent("organization:suspended"));
        return;
      }

      if (event.code === ORGANIZATION_LOST_CLOSE_CODE) {
        intentionallyClosedRef.current = true;
        setRefused(true);
        setStatus("disconnected");
        window.dispatchEvent(new CustomEvent("organization:lost"));
        return;
      }

      if (TERMINAL_CLOSE_CODES.has(event.code)) {
        // NOTE: Server explicitly rejected this session (cap hit,
        // invalid message, etc.). Reconnecting would just trigger the
        // same rejection: park at "error" so the user notices and the
        // loop stops instead of grinding through the full retry budget.
        intentionallyClosedRef.current = true;
        setRefused(true);
        setStatus("error");
        return;
      }

      if (intentionallyClosedRef.current) {
        // NOTE: When the close is intentional, the resulting status
        // depends on *why* it happened: `enabled` flipping false parks
        // at "idle"; explicit close() / unmount / auth-lost parks at
        // "disconnected". We read `enabledRef` because the close event
        // dispatches one microtask after the parent effect already
        // wrote its own status.
        setStatus(enabledRef.current ? "disconnected" : "idle");
        return;
      }

      if (!optsRef.current.autoReconnect) {
        setStatus("disconnected");
        return;
      }

      // NOTE: A close that fires before the socket ever opened means
      // the upgrade itself failed. Browsers surface this as 1006 (or
      // 1002 on some) regardless of the underlying HTTP status. We
      // can't tell auth-lost from server-down from origin-blocked at
      // the protocol level, so past a few of these in a row the hook
      // slows down to `maxDelayMs` (#610: it used to park at "error", and a
      // server restarting for a deploy refuses upgrades for a few seconds,
      // which left every open tab without a socket, visible ones included).
      // `maxAttempts` still bounds the whole run. Once an open succeeds, the
      // counter is reset and the fast backoff is back.
      if (!opened) handshakeFailuresRef.current += 1;
      const slowDown = handshakeFailuresRef.current >= MAX_HANDSHAKE_FAILURES;

      const limit = optsRef.current.maxAttempts;
      if (limit !== 0 && attemptRef.current >= limit) {
        setStatus("error");
        return;
      }

      // NOTE: Page Visibility: defer the next attempt until the tab is
      // visible again. The visibilitychange listener installed below
      // will trigger an immediate reconnect when the tab regains focus.
      if (optsRef.current.pauseWhenHidden && document.hidden) {
        setStatus("reconnecting");
        return;
      }

      const delay = slowDown
        ? optsRef.current.maxDelayMs
        : backoffDelay(
            attemptRef.current,
            optsRef.current.baseDelayMs,
            optsRef.current.maxDelayMs,
          );
      attemptRef.current += 1;
      setStatus("reconnecting");
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        connect();
      }, delay);
    });
  }, []);

  const closeSocket = useCallback(
    (code: number = 1000, reason: string = "client-close") => {
      intentionallyClosedRef.current = true;
      clearReconnectTimer();
      const socket = socketRef.current;
      if (socket && socket.ws.readyState <= WebSocket.OPEN) {
        // NOTE: Eden's `.close()` accepts no args; the raw `.ws.close()` does.
        socket.ws.close(code, reason);
      }
      socketRef.current = null;
    },
    [clearReconnectTimer],
  );

  const reconnect = useCallback(() => {
    closeSocket(1000, "manual-reconnect");
    attemptRef.current = 0;
    handshakeFailuresRef.current = 0;
    // NOTE: Respect `enabled`. Calling `reconnect()` while the hook is
    // disabled (teardown, auth-loss, deliberate pause) would otherwise
    // reopen a socket the caller does not want, fighting the disclosure
    // contract of the `enabled` flag.
    if (enabledRef.current) connect();
  }, [closeSocket, connect]);

  useEffect(() => {
    if (!enabled) {
      setStatus("idle");
      return;
    }
    attemptRef.current = 0;
    handshakeFailuresRef.current = 0;
    connect();
    return () => {
      closeSocket(1000, "unmount");
    };
  }, [enabled, connect, closeSocket]);

  // NOTE: Page Visibility: with `pauseWhenHidden`, pause reconnection timers
  // in background tabs. On becoming visible again, a closed socket tries once
  // immediately instead of waiting out the backoff, a parked one included,
  // with a fresh budget (#610): the person coming back to the tab is its one
  // chance to recover without a reload. A hook closed on purpose (explicit
  // close, unmount, auth lost, refused by the server) or with
  // `autoReconnect: false` stays as it is.
  const resumeIfParked = useCallback(
    ({ freshBudget }: { freshBudget: boolean }) => {
      const socket = socketRef.current;
      const isClosed =
        !socket ||
        socket.ws.readyState === WebSocket.CLOSED ||
        socket.ws.readyState === WebSocket.CLOSING;
      if (!isClosed || intentionallyClosedRef.current) return;
      if (!optsRef.current.autoReconnect) return;
      if (freshBudget) {
        attemptRef.current = 0;
        handshakeFailuresRef.current = 0;
      } else {
        const limit = optsRef.current.maxAttempts;
        if (limit !== 0 && attemptRef.current >= limit) return;
      }
      clearReconnectTimer();
      connect();
    },
    [connect, clearReconnectTimer],
  );

  //
  // NOTE: Coming back to the front resumes a parked socket even when `pauseWhenHidden` is off: a hook
  // that keeps retrying in the background can still park at `error` after an outage, and the person
  // returning to the tab is its one chance to recover without a reload (fazer-ai/projects#186, Codex
  // r5 on #189). Only the pause on hiding depends on the option.
  useEffect(() => {
    if (!enabled) return;
    const onVisibility = () => {
      if (document.hidden) {
        if (optsRef.current.pauseWhenHidden) clearReconnectTimer();
        return;
      }
      resumeIfParked({ freshBudget: true });
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [enabled, clearReconnectTimer, resumeIfParked]);

  // NOTE: Turning `pauseWhenHidden` off while a hidden tab sits parked (closed, no timer, waiting for
  // the visibility it no longer listens to) resumes it now; otherwise the tab would stay offline
  // until a reload (fazer-ai/projects#186, Codex r4 on #189). A reconnect already scheduled is left
  // to its timer. Only the switch itself does it: with the option off from the start (the default
  // since #610) there is nothing parked by it, and resuming on mount would retry a socket whose
  // factory just threw.
  const pausedBeforeRef = useRef(pauseWhenHidden);
  useEffect(() => {
    const wasPaused = pausedBeforeRef.current;
    pausedBeforeRef.current = pauseWhenHidden;
    if (!enabled || pauseWhenHidden || !wasPaused) return;
    if (reconnectTimerRef.current !== null) return;
    resumeIfParked({ freshBudget: false });
  }, [enabled, pauseWhenHidden, resumeIfParked]);

  // NOTE: Listen for the app-wide `auth:unauthorized` event (also
  // dispatched by any HTTP 401 from `src/client/lib/api.ts`). Treat it
  // like an in-band 4401: stop reconnecting and let the auth context
  // handle the logout.
  useEffect(() => {
    if (!enabled) return;
    const onUnauthorized = () => {
      closeSocket(1000, "auth-lost");
      setStatus("disconnected");
    };
    window.addEventListener("auth:unauthorized", onUnauthorized);
    return () =>
      window.removeEventListener("auth:unauthorized", onUnauthorized);
  }, [enabled, closeSocket]);

  // NOTE: Page lifecycle: close the socket synchronously on `pagehide`
  // so the server's close handler fires immediately (frees the
  // connection slot and broadcasts presence to peers) instead of
  // waiting on TCP/idle timeouts. On `pageshow` from bfcache, reopen so
  // the user resumes seamlessly when they navigate back.
  useEffect(() => {
    if (!enabled) return;
    const onPageHide = () => {
      pageHiddenRef.current = true;
      closeSocket(1000, "page-hide");
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !pageHiddenRef.current) return;
      if (!enabledRef.current) return;
      pageHiddenRef.current = false;
      attemptRef.current = 0;
      handshakeFailuresRef.current = 0;
      connect();
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [enabled, closeSocket, connect]);

  const send = useCallback((data: TIn): boolean => {
    const socket = socketRef.current;
    if (!socket || socket.ws.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(data);
      return true;
    } catch (err) {
      // NOTE: The socket could have closed between the readyState
      // check and the send call (race with the close event). Surface
      // this to the caller so they can buffer or display feedback
      // rather than dropping data.
      optsRef.current.onError?.(new ErrorEvent("error", { error: err }));
      return false;
    }
  }, []);

  return {
    status,
    lastMessage,
    send,
    close: closeSocket,
    reconnect,
    refused,
  };
}
