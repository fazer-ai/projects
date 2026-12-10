import { useSyncExternalStore } from "react";

// NOTE: Whether the app can reach its server, judged by what requests actually did rather than by
// `navigator.onLine`. That flag stays true in an installed iOS app with the network off and on a
// Wi-Fi with no internet (reported on a real iPhone: "Can't reach the server" with the network
// off), so it can only add an "offline" verdict, never clear one. The rule:
// - a request that never got a response (fetch rejected) means no connection;
// - any response at all, an error status included, means the connection works and the server
//   answered, so "the server is down" is said only from a status, never from a network error;
// - while failing, /api/health is probed so the state clears on its own once requests work again,
//   since an app sitting on an error screen may send nothing else.
// src/client/lib/api.ts reports every request here through Eden's `fetcher`. See docs/pwa.md.

const PROBE_URL = "/api/health";
export const PROBE_INTERVAL_MS = 10_000;

let failing = false;
// NOTE: fazer-ai/projects#606. Bumped by `resetConnectivityForTests` only, so in the app it never
// moves. A request (or probe) started before a reset belongs to a test that is over: its late
// failure or answer would make the next test fail its connection, or reconnect it, from nothing
// that test did.
let generation = 0;
let probeTimer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

async function probe() {
  const started = generation;
  try {
    await fetch(PROBE_URL, { cache: "no-store" });
    if (started === generation) reportResponse();
  } catch {
    // NOTE: still failing; the next tick or browser event tries again.
  }
}

const onWake = () => {
  if (document.visibilityState === "visible") void probe();
};

function startProbing() {
  if (probeTimer) return;
  probeTimer = setInterval(() => void probe(), PROBE_INTERVAL_MS);
  window.addEventListener("online", onWake);
  document.addEventListener("visibilitychange", onWake);
}

function stopProbing() {
  if (probeTimer) clearInterval(probeTimer);
  probeTimer = null;
  window.removeEventListener("online", onWake);
  document.removeEventListener("visibilitychange", onWake);
}

export function reportNetworkFailure() {
  if (failing) return;
  failing = true;
  startProbing();
  emit();
}

// NOTE: told once each time requests get through again after failing: the live views reconnect
// their socket and reread (Codex r9 on #437), and the offline write queue (fazer-ai/projects#434)
// replays from here.
const reconnectListeners = new Set<() => void>();

export function onReconnect(listener: () => void): () => void {
  reconnectListeners.add(listener);
  return () => reconnectListeners.delete(listener);
}

// NOTE: a reread on reconnect at most once per `minMs`: a read that keeps failing beside one that
// answers turns failing and back over and over, and each turn would reread again (Codex r16 on
// #437).
export function onReconnectPaced(
  listener: () => void,
  minMs: number = PROBE_INTERVAL_MS,
): () => void {
  let last = Number.NEGATIVE_INFINITY;
  let trailing: ReturnType<typeof setTimeout> | null = null;
  const run = () => {
    last = Date.now();
    listener();
  };
  const stop = onReconnect(() => {
    const wait = last + minMs - Date.now();
    if (wait <= 0) return run();
    // NOTE: one held inside the interval runs once it ends, so the recovery it carried is not lost
    // with no probe left to report it again (Codex r18 on #437).
    trailing ??= setTimeout(() => {
      trailing = null;
      run();
    }, wait);
  });
  return () => {
    if (trailing !== null) clearTimeout(trailing);
    trailing = null;
    stop();
  };
}

export function reportResponse() {
  if (!failing) return;
  failing = false;
  stopProbing();
  emit();
  for (const listener of reconnectListeners) listener();
}

export function isNetworkFailing(): boolean {
  return failing;
}

// NOTE: for tests only (`tests/setup.ts`, after every test): whether requests fail is this module's,
// for the whole process, so a test whose last request got no answer would hand the next one a
// failing connection, whose first answer then tells every reconnect listener (fazer-ai/projects#548).
// Nothing reconnected, so the listeners are not told.
export function resetConnectivityForTests() {
  generation += 1;
  if (!failing) return;
  failing = false;
  stopProbing();
  emit();
}

// NOTE: Wraps the `fetcher` handed to Eden: the same request, reporting how it ended. `inner` is
// the fetch it wraps (the live-origin one in api.ts), so the two compose instead of one replacing
// the other.
export function reporting(inner: typeof fetch): typeof fetch {
  return Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const started = generation;
      try {
        const response = await inner(...args);
        if (started === generation) reportResponse();
        return response;
      } catch (error) {
        // NOTE: an aborted request says nothing about the network.
        if (
          started === generation &&
          !(error instanceof DOMException && error.name === "AbortError")
        ) {
          reportNetworkFailure();
        }
        throw error;
      }
    },
    { preconnect: fetch.preconnect },
  );
}

export const reportingFetch = reporting(((...args: Parameters<typeof fetch>) =>
  fetch(...args)) as typeof fetch);

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

// NOTE: true when a request failed for lack of a connection, or when the browser itself says it is
// offline (that direction of `navigator.onLine` is reliable).
export function useOffline(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => failing || !navigator.onLine,
    () => false,
  );
}
