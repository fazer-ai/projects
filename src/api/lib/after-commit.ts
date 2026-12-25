import {
  isTransientDatabaseError,
  ServiceUnavailableError,
} from "@/api/lib/errors";

// NOTE: fazer-ai/projects#770. A write commits in the ledger's transaction and then rereads what it
// wrote for the credential asking (a REST route's `reauthorize`, an MCP tool's `present`). On a busy
// pool that reread can fail to start, and answering it as a 503 or `unavailable` tells the client to
// try again a write that already happened: without an Idempotency-Key the retry creates it twice
// (measured: 11 of 55 503s of a burst had their task committed). A reread changes nothing, so a
// transient failure of it is tried again. On the request that did the work it keeps trying for
// `FRESH_REREAD_ATTEMPTS`: waiting is the honest answer for a write that happened. Each attempt waits
// up to Prisma's 2 s for a connection, so nine come to about 20 s with the pauses. A socket closed on
// a committed write would be the same ambiguity this exists to remove (Codex r4 on #774): the server's
// 30 s idle timeout does not reach a request that brought a body, and one with no body has longer
// (`src/api/middlewares/socket-timeout.ts`). The recorded body is never
// answered instead: it was built before the commit and is not reauthorized (a project made private
// between the write's lock and its final read, Codex r3 on #774). A replay tries
// `REPLAY_REREAD_ATTEMPTS` times and then answers 503: it wrote nothing, and its key makes the retry
// safe.
// A reread can itself wait longer than 2 s for a connection (a lone operation's own `maxWait` is 60 s),
// so every attempt also races what is left of `REREAD_BUDGET_MS`, counted from the first: past it the
// answer is a 503 even while a query is still waiting (its result, a read, is dropped), and no attempt
// starts (Codex r5 and r6 on #774).
export const FRESH_REREAD_ATTEMPTS = 9;
export const REPLAY_REREAD_ATTEMPTS = 3;
export const REREAD_BUDGET_MS = 20_000;

export async function presentCommitted<T>(params: {
  replayed: boolean;
  reread: () => Promise<T>;
  pause?: () => Promise<unknown>;
  now?: () => number;
  timer?: (ms: number) => Promise<unknown>;
}): Promise<T> {
  const attempts = params.replayed
    ? REPLAY_REREAD_ATTEMPTS
    : FRESH_REREAD_ATTEMPTS;
  const pause = params.pause ?? (() => Bun.sleep(100 + Math.random() * 200));
  const now = params.now ?? Date.now;
  const deadline = now() + REREAD_BUDGET_MS;
  for (let attempt = 1; ; attempt++) {
    const own = params.timer ? null : cancellableTimer();
    const timer =
      params.timer ?? (own as ReturnType<typeof cancellableTimer>).timer;
    try {
      return await withinBudget(params.reread(), deadline - now(), timer);
    } catch (error) {
      if (!isTransientDatabaseError(error) || attempt >= attempts) throw error;
      await pause();
      if (now() >= deadline) throw error;
    } finally {
      own?.cancel();
    }
  }
}

async function withinBudget<T>(
  work: Promise<T>,
  remainingMs: number,
  timer: (ms: number) => Promise<unknown>,
): Promise<T> {
  work.catch(() => undefined);
  const outOfTime = timer(Math.max(0, remainingMs)).then(() => {
    throw new ServiceUnavailableError(
      "the reread after the commit ran out of time",
    );
  });
  outOfTime.catch(() => undefined);
  return Promise.race([work, outOfTime]);
}

// NOTE: the default timer, cleared as soon as the attempt settles so a write that reread at once
// leaves no 20 s timer behind.
function cancellableTimer() {
  let handle: ReturnType<typeof setTimeout> | undefined;
  return {
    timer: (ms: number) =>
      new Promise<void>((resolve) => {
        handle = setTimeout(resolve, ms);
      }),
    cancel: () => clearTimeout(handle),
  };
}
