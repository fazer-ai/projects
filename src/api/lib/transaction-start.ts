// NOTE: fazer-ai/projects#742. A burst of creates in one organization serializes on its number
// counter (docs/organizations.md, section 4.1), and an interactive transaction waiting for the pool
// behind it can pass Prisma's start timeout (`maxWait`, 2 s by default) and fail with P2028 before
// running a single statement: measured, 6 of a burst of 100 creates answered 503. One that never
// entered its callback did nothing, so it is tried again, `START_ATTEMPTS` times in all, each with the
// caller's own `maxWait`; past that the P2028 is the answer, a 503 as before. A P2028 raised after the
// callback was entered (the transaction's own `timeout`) is never retried: the work may have run.
export const START_ATTEMPTS = 4;

export async function startingAgain<T>(
  open: (enter: () => void) => Promise<T>,
  pause: () => Promise<unknown> = () => Bun.sleep(25 + Math.random() * 75),
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let entered = false;
    try {
      return await open(() => {
        entered = true;
      });
    } catch (error) {
      const couldNotStart =
        !entered && (error as { code?: unknown } | null)?.code === "P2028";
      if (!couldNotStart || attempt >= START_ATTEMPTS) throw error;
      await pause();
    }
  }
}

// NOTE: fazer-ai/projects#769. Prisma's default `timeout` of an interactive transaction, the budget a
// caller that names none gets.
const DEFAULT_TRANSACTION_TIMEOUT_MS = 5_000;

// NOTE: fazer-ai/projects#985. A page read in one snapshot (`RepeatableRead`), several statements in one
// interactive transaction: long enough for a loaded machine, unlike Prisma's interactive defaults (2 s
// to get a connection, 5 s to finish), which the lone reads these replaced never had (Codex r10 on
// #996). A statement still ends when PostgreSQL ends it.
export const SNAPSHOT_READ_LIMITS = { maxWait: 10_000, timeout: 30_000 };

// NOTE: fazer-ai/projects#769. How long a statement of an interactive transaction waits for a row or
// an advisory lock, 80% of the transaction's own `timeout`. A create waits on its organization's
// number counter (docs/organizations.md, section 4.1), and with that row held by another session past
// the budget it used to wait until the session let go and then fail on its expired transaction, a 500
// however long the hold. A wait cut below the budget fails instead with SQLSTATE 55P03 while the
// transaction is still alive, which is the 503 of a database briefly unavailable
// (`isTransientDatabaseError`), and it rolls back like any failure, so nothing is written or
// numbered. The fifth left over is for the statements after the wait; a wait longer than the whole
// budget would have expired the transaction anyway.
export function lockTimeoutFor(timeoutMs: number | undefined): number {
  return Math.max(
    1,
    Math.floor((timeoutMs ?? DEFAULT_TRANSACTION_TIMEOUT_MS) * 0.8),
  );
}
