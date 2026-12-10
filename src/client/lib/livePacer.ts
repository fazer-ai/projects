// NOTE: fazer-ai/projects#288. How often the tab may reread every view. A full reread is about a
// dozen requests (the panel, the lists, the counters, the tree), and the API meters a signed-in
// person at `USER_RATE_LIMIT_PER_MIN` (720) a minute across all their tabs (fazer-ai/projects#300;
// it was 300 per client IP, shared by everyone behind it): a batch of 27 uploads, each followed by a
// full reread, came to about 380 requests in a minute and 67 reads answered 429. So:
// - at most one full reread is in flight, and whatever asks for one meanwhile shares ONE trailing
//   reread that starts once it settled (and so after every request that asked);
// - starts are drawn from a bucket of `burst`, refilled one every `refillMs`: a person's ordinary
//   pace (a write, a focus) never waits, a burst of events or writes costs at most
//   `burst + 60000 / refillMs` full rereads a minute, however many it holds;
// - a 429 anywhere holds every reread until the limiter's window resets (`hold`), and what asked
//   meanwhile is one reread after it.
export interface LivePace {
  burst: number;
  refillMs: number;
  // NOTE: how long a 429 holds the rereads when its answer does not say when the window resets.
  rateLimitedMs: number;
}

// NOTE: the ceiling is set against the per-person budget of 720 a minute (fazer-ai/projects#300),
// for the fastest person the verifier measured (s6 on #293): 30 edits in a minute in their own tab,
// opening and closing a panel for each. Their navigation alone is about 150 requests (five reads a
// panel), their writes 30, and a full round about 11 on that screen (the list, its statuses, two
// review queues, the counters, the tree, the open panel's four reads and the Inbox count); every
// other tab of theirs rereads too, about 7 a round on Today (measured on #300). 4 at once and one
// every 5 s is 16 rounds a minute: 150 + 30 + 16 x 11 = 356 in the busy tab, 112 in a second one,
// 468 for the person; half again on top is 702, which the budget rounds up to 720, and three tabs
// (580) still fit.
// The rest of the screen catches up with a person's own edits within about 5 s (the edited task
// shows its answer at once), and four writes in a row show everywhere at once. Before #300 the
// budget was 300 per client IP and the pace was 2 and one every 7.5 s (10 rounds, 290 for that
// minute); the burst counts in full against the minute that follows any pause.
export const LIVE_PACE: LivePace = {
  burst: 4,
  refillMs: 5000,
  rateLimitedMs: 10_000,
};

// NOTE: the limiter's window is a minute; a reset the server reports past that is not believed.
export const LIVE_MAX_HOLD_MS = 60_000;

export interface Pacer {
  // NOTE: resolves once a run that STARTED after this call has settled.
  request: () => Promise<void>;
  // NOTE: no run starts for this long (a 429 came back), a run in flight is left to finish.
  hold: (ms: number) => void;
  // NOTE: true while a run is asked for and has not started yet.
  pending: () => boolean;
  // NOTE: drops the wait and settles what was asked for. Not final: React runs an effect's cleanup
  // and the effect again on a remount (StrictMode), and the pacer lives across both.
  dispose: () => void;
}

export function createPacer(
  run: () => Promise<unknown>,
  pace: LivePace,
  now: () => number = () => performance.now(),
): Pacer {
  let tokens = pace.burst;
  let refilledAt = now();
  let heldUntil = Number.NEGATIVE_INFINITY;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let queued: { promise: Promise<void>; resolve: () => void } | null = null;

  const refill = () => {
    const at = now();
    tokens = Math.min(pace.burst, tokens + (at - refilledAt) / pace.refillMs);
    refilledAt = at;
  };

  const arm = (ms: number) => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      pump();
    }, ms);
  };

  const pump = () => {
    if (running || queued === null) return;
    refill();
    const wait = Math.max(
      heldUntil - now(),
      tokens >= 1 ? 0 : (1 - tokens) * pace.refillMs,
    );
    if (wait > 0) {
      arm(wait);
      return;
    }
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    tokens -= 1;
    const batch = queued;
    queued = null;
    running = true;
    void Promise.resolve()
      .then(run)
      .catch(() => undefined)
      .then(() => {
        running = false;
        batch.resolve();
        pump();
      });
  };

  return {
    request: () => {
      if (queued === null) {
        let resolve = () => {};
        const promise = new Promise<void>((done) => {
          resolve = done;
        });
        queued = { promise, resolve };
        const mine = queued.promise;
        pump();
        return mine;
      }
      return queued.promise;
    },
    hold: (ms) => {
      heldUntil = Math.max(heldUntil, now() + ms);
      if (queued !== null && !running) arm(heldUntil - now());
    },
    pending: () => queued !== null,
    dispose: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      queued?.resolve();
      queued = null;
    },
  };
}

// NOTE: when the limiter's window resets, from the 429 itself (`RateLimit-Reset`, or `Retry-After`,
// in seconds), bounded by the window; null when the answer says nothing. Zero is a reset named, the
// window ending as the limiter answered (Codex r1 on #1006), never the same as none.
export function rateLimitResetMs(headers: Headers | undefined): number | null {
  const raw =
    headers?.get("RateLimit-Reset") ?? headers?.get("Retry-After") ?? null;
  const seconds = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(seconds * 1000, LIVE_MAX_HOLD_MS);
}

// NOTE: how long the provider holds every reread: the reset, zero included (nothing held), or the
// pace's fallback when the answer names none (Codex r2 on #1006).
export function rateLimitedHoldMs(
  headers: Headers | undefined,
  fallback: number,
): number {
  return rateLimitResetMs(headers) ?? fallback;
}
