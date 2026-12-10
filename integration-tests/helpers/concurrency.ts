import { prisma } from "@/tests/utils/integration-db";

// NOTE: Concurrency tests order their steps by signals and by observed lock waits, never by a fixed
// sleep: a sleep is a guess about how fast the runner is, and one that passed locally failed on CI
// on 23/set.

export interface Signal<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

export function signal<T = void>(): Signal<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function lockWaiters(): Promise<number> {
  const [row] = await prisma.$queryRaw<Array<{ waiting: number }>>`
    SELECT count(*)::int AS waiting FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'
  `;
  return row?.waiting ?? 0;
}

// NOTE: Polls until some backend of this database is blocked on a lock.
export async function waitForLockWaiter(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await lockWaiters()) > 0) return;
    await Bun.sleep(20);
  }
  throw new Error("no backend blocked on a lock within the timeout");
}

// NOTE: The mirror image: resolves with the work's result, and fails the moment any backend of this
// database is seen waiting on a lock before the work settles. For a statement that must NOT wait
// (`SKIP LOCKED`, `pg_try_advisory_xact_lock`), this turns "it blocked" into a named failure instead
// of a timeout.
export async function settlesWithoutWaitingOnALock<T>(
  work: Promise<T>,
): Promise<T> {
  let settled = false;
  const tracked = work.finally(() => {
    settled = true;
  });
  tracked.catch(() => undefined);
  while (!settled) {
    if ((await lockWaiters()) > 0) {
      throw new Error("the work blocked on a lock instead of skipping it");
    }
    await Bun.sleep(5);
  }
  return tracked;
}
