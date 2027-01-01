import { expect } from "bun:test";
import pg from "pg";
import { prisma } from "@/tests/utils/integration-db";
import { until } from "@/tests/utils/poll";

// NOTE: a write another request has not committed yet: `whileWriting` starts the request under test, waits until it
// is stopped by the write (or answered, which is the defect), and commits.
export async function whileWriting<T>(
  sql: string,
  values: unknown[],
  start: () => Promise<T>,
  // NOTE: what the same writer does once the request waits, before it commits.
  then?: string,
): Promise<{ answer: T; waited: boolean }> {
  const writer = new pg.Client({
    connectionString: process.env.MIGRATION_DATABASE_URL,
  });
  await writer.connect();
  try {
    await writer.query("BEGIN");
    const { rowCount } = await writer.query(sql, values);
    expect(rowCount).toBe(1);
    const { rows } = await writer.query("SELECT pg_backend_pid() AS pid");
    let done = false;
    const running = start().finally(() => {
      done = true;
    });
    running.catch(() => {});
    let waited = false;
    await until("the request to wait or answer", async () => {
      const { rows: blocked } = await prisma
        .$queryRawUnsafe<{ n: bigint }[]>(
          `SELECT count(*) AS n FROM pg_stat_activity WHERE ${Number(rows[0].pid)} = ANY(pg_blocking_pids(pid))`,
        )
        .then((result) => ({ rows: result }));
      waited = (blocked[0]?.n ?? 0n) > 0n;
      return waited || done || undefined;
    });
    if (then) await writer.query(then);
    await writer.query("COMMIT");
    return { answer: await running, waited };
  } finally {
    await writer.end();
  }
}
