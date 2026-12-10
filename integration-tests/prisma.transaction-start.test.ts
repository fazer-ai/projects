import { expect, test } from "bun:test";
import { describeIntegration } from "@/tests/utils/integration-db";

// NOTE: fazer-ai/projects#742. A burst of creates in one organization serializes on its number
// counter, and the transactions waiting for the pool behind it could pass Prisma's start timeout and
// answer 503 (P2028) before running a single statement. A transaction that could not start is tried
// again, a bounded number of times, and the P2028 is still the answer once those run out. Run for
// real, in a process of its own whose app client has one connection, held by another transaction.
function behindAHeldConnection(
  holdSeconds: number,
  inner: Record<string, string> = {},
) {
  const result = Bun.spawnSync(
    ["bun", "integration-tests/helpers/transaction-start-one-connection.ts"],
    {
      cwd: `${import.meta.dir}/..`,
      env: {
        ...process.env,
        DATABASE_URL: process.env.DATABASE_URL as string,
        DATABASE_POOL_MAX: "2",
        HOLD_SECONDS: String(holdSeconds),
        JOBS_ENABLED: "false",
        ...inner,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90_000,
    },
  );
  expect(
    `${result.exitCode}: ${result.stderr.toString().slice(-400)}`,
  ).toStartWith("0:");
  return JSON.parse(
    result.stdout.toString().trim().split("\n").at(-1) as string,
  ) as { ok: boolean; code?: string | null; entered: number; ms: number };
}

describeIntegration(
  "an interactive transaction that could not start in time",
  () => {
    test("waits past Prisma's start timeout for a connection held a few seconds, and its callback runs once", () => {
      const run = behindAHeldConnection(3.5);
      expect(run).toMatchObject({ ok: true, entered: 1 });
    }, 60_000);

    test("still answers P2028 once the retries run out, with its callback never entered", () => {
      const run = behindAHeldConnection(14);
      expect(run).toMatchObject({ ok: false, code: "P2028", entered: 0 });
    }, 60_000);

    test("is not tried again when its own timeout ends it after the callback ran", () => {
      const run = behindAHeldConnection(0, {
        INNER_SLEEP_SECONDS: "1.5",
        INNER_TIMEOUT_MS: "500",
      });
      expect(run).toMatchObject({ ok: false, entered: 1 });
    }, 60_000);
  },
);
