import { BUILD_ID_MESSAGE, SKIP_WAITING_MESSAGE } from "@/client/sw/navigation";

// NOTE: Decides when this page runs code older than the service worker, on the native API rather
// than workbox-window. Workbox drops its `updatefound` listener once it classifies an update as
// external (another tab's, or one found after its first minute), so a page open for hours stopped
// hearing about later deploys; and after another tab activated an update, the same page had no
// waiting worker left to message, so its Reload did nothing. The two facts it tracks instead:
// - a worker is waiting while this page is controlled: a deploy this page has not loaded;
// - a worker took control of this page that was already controlled, without this page asking:
//   another tab accepted an update (or the kill switch took over). The page still runs the old
//   bundle, so it is just as stale.
// A page that was not controlled before the first claim loaded the current build itself, so that
// claim is not an update. Every worker the registration holds is observed, the one already
// installing when this page registered included (one already installed is the waiting worker,
// which the check at registration covers). The user's consent to a
// takeover covers one attempt: if the leave prompt keeps the page, a later takeover is announced
// again instead of reloading on that old consent.
// One waiting worker is not an update (fazer-ai/projects#554): a reload after a deploy loads the new document and
// bundles from the network, while the old worker keeps the tab (a reload never leaves it without a
// client), so the new worker waits behind a page that already runs its code. When the worker says
// it holds the build stamped in this document, the page lets it take over and stays as it is.
// tests/client/lib/serviceWorkerUpdates.test.ts drives each case.

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface ServiceWorkerContainerLike {
  controller: WorkerLike | null;
  register(url: string): Promise<ServiceWorkerRegistrationLike>;
  addEventListener(type: "controllerchange", listener: () => void): void;
}

export interface ServiceWorkerRegistrationLike {
  waiting: WorkerLike | null;
  installing: {
    state: string;
    addEventListener(type: "statechange", listener: () => void): void;
  } | null;
  addEventListener(type: "updatefound", listener: () => void): void;
  update(): Promise<unknown>;
}

export interface UpdateWatcher {
  // NOTE: Resolves once registration settled; a failed registration only logs, the app runs on.
  ready: Promise<void>;
  checkForUpdate(): void;
  applyUpdate(): void;
}

// NOTE: Long enough for a stopped worker to boot and answer; a worker that never answers (one
// built before the build id existed, the kill switch's passthrough) is announced as before.
const BUILD_ID_TIMEOUT_MS = 2000;

export function askBuildId(
  worker: WorkerLike,
  {
    setTimer = (callback) => setTimeout(callback, BUILD_ID_TIMEOUT_MS),
  }: { setTimer?: (callback: () => void) => void } = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const settle = (id: string | null) => {
      channel.port1.close();
      resolve(id);
    };
    channel.port1.onmessage = (event) => {
      if (typeof event.data === "string") settle(event.data);
    };
    setTimer(() => settle(null));
    worker.postMessage({ type: BUILD_ID_MESSAGE }, [channel.port2]);
  });
}

export function watchServiceWorkerUpdates({
  container,
  scriptUrl,
  onUpdateReady,
  reload,
  pageBuildId = null,
  askBuildId: ask = askBuildId,
}: {
  container: ServiceWorkerContainerLike;
  scriptUrl: string;
  onUpdateReady: () => void;
  reload: () => void;
  pageBuildId?: string | null;
  askBuildId?: (worker: WorkerLike) => Promise<string | null>;
}): UpdateWatcher {
  let registration: ServiceWorkerRegistrationLike | null = null;
  let requestedTakeover = false;
  let controlled = container.controller != null;

  container.addEventListener("controllerchange", () => {
    const wasControlled = controlled;
    controlled = container.controller != null;
    if (requestedTakeover) {
      requestedTakeover = false;
      reload();
      return;
    }
    if (!wasControlled) return;
    const controller = container.controller;
    if (!pageBuildId || !controller) {
      onUpdateReady();
      return;
    }
    // NOTE: a worker that took over this page holding the build it runs (this page adopted it,
    // or another tab on the same build did) is not an update.
    void ask(controller).then((workerBuildId) => {
      if (workerBuildId !== pageBuildId) onUpdateReady();
    });
  });

  const checkWaiting = () => {
    const waiting = registration?.waiting;
    if (!waiting || container.controller == null) return;
    if (!pageBuildId) {
      onUpdateReady();
      return;
    }
    void ask(waiting).then((workerBuildId) => {
      if (registration?.waiting !== waiting) return;
      if (workerBuildId !== pageBuildId) {
        onUpdateReady();
        return;
      }
      waiting.postMessage({ type: SKIP_WAITING_MESSAGE });
    });
  };

  const observe = (worker: ServiceWorkerRegistrationLike["installing"]) => {
    if (!worker) return;
    worker.addEventListener("statechange", () => {
      if (worker.state === "installed") checkWaiting();
    });
  };

  const ready = container
    .register(scriptUrl)
    .then((reg) => {
      registration = reg;
      checkWaiting();
      observe(reg.installing);
      // NOTE: the native listener lives as long as the registration, so every later deploy
      // found by checkForUpdate is heard, not just the first.
      reg.addEventListener("updatefound", () => observe(reg.installing));
    })
    .catch((error: unknown) => {
      console.warn("Service worker registration failed", error);
    });

  return {
    ready,
    checkForUpdate() {
      void registration?.update().catch(() => undefined);
    },
    applyUpdate() {
      const waiting = registration?.waiting;
      // NOTE: nothing waiting means the new worker is already in control (another tab accepted
      // it), so the only thing left to do is load the code it serves.
      if (!waiting) {
        reload();
        return;
      }
      requestedTakeover = true;
      waiting.postMessage({ type: SKIP_WAITING_MESSAGE });
    },
  };
}

// NOTE: fazer-ai/projects#607, from fazer-ai/bunfire#485. When the page looks for a new worker. A browser looks only on a
// navigation, which a single-page app hardly ever does, so the page also looks when the window
// comes back: `visibilitychange` to visible (a tab switch, a minimized window restored) and
// `focus` (switching back to the app, which on macOS leaves a window that stayed on screen
// visible the whole time, so it never fired `visibilitychange` and waited for the timer). A
// return closer than `minGapMs` to the last check does not check again, since `focus` fires on
// every click back into the window; the timer checks every `intervalMs` regardless.
export const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
export const UPDATE_CHECK_MIN_GAP_MS = 60 * 1000;

interface EventSourceLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export function scheduleUpdateChecks({
  check,
  window: win,
  document: doc,
  now = () => Date.now(),
  setTimer = (callback, ms) => setInterval(callback, ms),
  clearTimer = (id) => clearInterval(id as ReturnType<typeof setInterval>),
  intervalMs = UPDATE_CHECK_INTERVAL_MS,
  minGapMs = UPDATE_CHECK_MIN_GAP_MS,
}: {
  check: () => void;
  window: EventSourceLike;
  document: EventSourceLike & { visibilityState: string };
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  intervalMs?: number;
  minGapMs?: number;
}): () => void {
  let lastCheck = now();
  const run = () => {
    lastCheck = now();
    check();
  };
  const onReturn = () => {
    if (doc.visibilityState !== "visible") return;
    if (now() - lastCheck < minGapMs) return;
    run();
  };
  doc.addEventListener("visibilitychange", onReturn);
  win.addEventListener("focus", onReturn);
  const timer = setTimer(run, intervalMs);
  return () => {
    doc.removeEventListener("visibilitychange", onReturn);
    win.removeEventListener("focus", onReturn);
    clearTimer(timer);
  };
}
