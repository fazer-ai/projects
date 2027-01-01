import { pendingBackground, track } from "@/api/lib/background";
import logger from "@/api/lib/logger";
import { outOfRequest } from "@/api/lib/request-scope";

// NOTE: graceful shutdown for a rolling update (docs/self-hosting.md). The platform starts the new version,
// waits for it to be ready, then stops this one with SIGTERM and kills it after its stop timeout.
// Without a handler, Bun running as PID 1 in the container ignores SIGTERM (the kernel delivers no
// default action to PID 1), so the old container kept serving until the platform's SIGKILL cut every
// request in flight (measured: exit 137 after the full 30 s, requests failing at the kill).
//
// On SIGTERM or SIGINT, in order:
// 1. Draining starts: the readiness probe answers 503 and the process keeps serving everything,
//    for `drainMs`. A proxy that routes on health (Traefik on the container's health, a load
//    balancer polling readiness) takes the container out of rotation in that window, so no new
//    request is sent to a listener that is about to close.
// 2. The listener closes, idle keep-alive connections with it, and requests already in flight run to
//    completion, along with the work they started in the background (`background`), for at most
//    `timeoutMs`.
// 3. Whatever is still open (websockets, a connection stalled mid-request) is closed, websockets with
//    code 1001, the database pool and the error reporter are released (for at most RELEASE_TIMEOUT_MS)
//    and the process exits
//    0, well before the SIGKILL.

let draining = false;

/** How long releasing the database pool and flushing error reports may take before the process exits anyway. */
export const RELEASE_TIMEOUT_MS = 2000;

/** Whether a stop signal arrived: the readiness probe answers 503 from then on. */
export const isDraining = () => draining;

// NOTE: work a request starts without awaiting it (an email, a last-login stamp), so the response does
// not wait on it or say anything by its timing. It joins the set `src/api/lib/background.ts` keeps,
// which shutdown waits for like a request in flight; without this the process exited under an email
// the response had already reported as sent. Its failure is the caller's to handle.
/**
 * Runs `work` without awaiting it, and makes a graceful shutdown wait for it to settle. Given a function, it
 * also runs out of the request that started it, so an error it reports names no route.
 */
export function background(work: Promise<unknown> | (() => Promise<unknown>)) {
  track(typeof work === "function" ? outOfRequest(work) : work);
}

export { pendingBackground };

/** Starts (or, in a test, ends) draining; `shutdown` calls it with true. */
export const setDraining = (value: boolean) => {
  draining = value;
};

type Stoppable = {
  stop(closeActiveConnections?: boolean): Promise<void>;
  readonly pendingRequests: number;
};

export type Clock = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export type ShutdownOptions = {
  drainMs: number;
  timeoutMs: number;
  server: () => Stoppable | undefined;
  // NOTE: stops what the process starts on its own (the job loop's next claim), called when draining
  // starts: a job claimed during the drain would be cut by the exit and wait out its claim TTL.
  stopWork?: () => void;
  release: () => Promise<void>;
  exit: (code: number) => void;
  clock?: Clock;
};

export async function shutdown(signal: string, options: ShutdownOptions) {
  const clock = options.clock ?? realClock;
  const startedAt = clock.now();
  setDraining(true);
  options.stopWork?.();
  logger.info(
    { signal, drainMs: options.drainMs, timeoutMs: options.timeoutMs },
    "Stop signal received: draining before closing the listener",
  );
  await clock.sleep(options.drainMs);

  const server = options.server();
  if (server) {
    const closed = server.stop(false);
    const deadline = clock.now() + options.timeoutMs;
    // NOTE: `stop(false)` resolves only once every connection is gone, and a websocket never goes on
    // its own, so the wait is on the requests in flight; whatever remains at the deadline is cut.
    const busy = () => server.pendingRequests > 0 || pendingBackground() > 0;
    while (busy() && clock.now() < deadline) await clock.sleep(25);
    if (busy())
      logger.warn(
        { pending: server.pendingRequests, background: pendingBackground() },
        "Shutdown timeout reached with work still in flight",
      );
    await server.stop(true);
    await closed.catch(() => {});
  }

  // NOTE: the pool waits for every checked-out client, and a query stuck on a database that stopped
  // answering never returns its client (a probe's deadline stops waiting, not the query), so the
  // release gets RELEASE_TIMEOUT_MS and the exit runs either way.
  const released = await Promise.race([
    options.release().then(
      () => true,
      (error) => {
        logger.warn(
          { error },
          "Failed to release the database pool or the error reporter on shutdown",
        );
        return true;
      },
    ),
    clock.sleep(RELEASE_TIMEOUT_MS).then(() => false),
  ]);
  if (!released)
    logger.warn(
      { ms: RELEASE_TIMEOUT_MS },
      "The database pool did not close in time; exiting anyway",
    );
  logger.info({ ms: clock.now() - startedAt }, "Shutdown complete");
  options.exit(0);
}

/**
 * Runs every release at once and settles when all have: one that fails (a pool already gone) does not
 * skip the others (the error reports still queued), and the first failure is rethrown for the log.
 */
export async function releaseAll(
  ...releases: (() => Promise<unknown>)[]
): Promise<void> {
  const results = await Promise.allSettled(
    releases.map((release) => release()),
  );
  const failed = results.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

export function installGracefulShutdown(options: ShutdownOptions) {
  let started = false;
  const onSignal = (signal: string) => {
    if (started) return;
    started = true;
    void shutdown(signal, options);
  };
  // NOTE: bun-types declares only Bun's own `memoryPressure` event on `process`, without
  // @types/node's signal overloads; the runtime emits the signals all the same.
  const signals = process as unknown as {
    on(event: "SIGTERM" | "SIGINT", listener: () => void): unknown;
  };
  signals.on("SIGTERM", () => onSignal("SIGTERM"));
  signals.on("SIGINT", () => onSignal("SIGINT"));
}
