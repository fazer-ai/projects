import type { PrismaClient } from "@/../generated/prisma/client";

// NOTE: How many backends are parked behind `pid`, DIRECTLY or through another waiter. The chain is
// the point: once the writers under test queue on the same lock, Postgres reports the second one as
// blocked by the first WRITER and not by the holder, so a count of direct waiters sees one forever
// and the test dies by timeout looking like the fix broke something. Ported from fazer-ai/agents
// (tests/utils/pg-waits.ts).
export async function blockedByChain(
  db: PrismaClient,
  pid: number,
): Promise<number> {
  const [row] = await db.$queryRaw<Array<{ n: bigint }>>`
    WITH RECURSIVE waiting AS (
      SELECT a.pid, unnest(pg_blocking_pids(a.pid)) AS blocker
        FROM pg_stat_activity a
       WHERE a.datname = current_database() AND cardinality(pg_blocking_pids(a.pid)) > 0
    ),
    chain AS (
      SELECT pid FROM waiting WHERE blocker = ${pid}
      UNION
      SELECT w.pid FROM waiting w JOIN chain c ON w.blocker = c.pid
    )
    SELECT count(*)::bigint AS n FROM chain`;
  return Number(row?.n ?? 0n);
}

// NOTE: Waits until at least `n` backends are parked behind `pid`, and answers with the iteration it
// happened on, never a bare boolean, so a caller asserts the rendezvous FIRED instead of falling
// through its own timeout and measuring whatever order the delay produced. -1 means it never did.
// The poll's own pause is short on purpose: it is a cadence, not a deadline; `iterations` bounds it.
export async function waitUntilBlocked(
  db: PrismaClient,
  pid: number,
  n: number,
  iterations = 300,
): Promise<number> {
  for (let i = 0; i < iterations; i += 1) {
    if ((await blockedByChain(db, pid)) >= n) return i;
    await Bun.sleep(20);
  }
  return -1;
}
