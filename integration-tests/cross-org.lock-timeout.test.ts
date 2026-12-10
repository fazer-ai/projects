import { expect, test } from "bun:test";
import { instanceTransaction } from "@/api/lib/cross-org";
import { isTransientDatabaseError } from "@/api/lib/errors";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";

// NOTE: fazer-ai/projects#865. `instanceTransaction` runs on the system client, whose `lock_timeout`
// is the connection's, longer than an interactive transaction lives: a row or an advisory lock held
// elsewhere past the budget expired the transaction (P2028, a 500) instead of cutting the wait. It
// bounds its waits like the app client's (`lockTimeoutFor`, #769), so the wait fails as 55P03, the
// 503 of `isTransientDatabaseError`, while the transaction is still alive.
const LOCK_KEY = 865_001n;

describeIntegration("a lock wait inside an instance transaction", () => {
  test("gives up below the transaction's lifetime with a transient error, not an expired transaction", async () => {
    let locked: () => void = () => {};
    const taken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
        locked();
        await tx.$executeRaw`SELECT pg_sleep(7)`;
      },
      { timeout: 60_000 },
    );
    await taken;
    const failure = await instanceTransaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
    }).then(
      () => null,
      (error: unknown) => error,
    );
    await holder;
    expect(failure).not.toBeNull();
    expect((failure as { code?: string }).code).not.toBe("P2028");
    expect(isTransientDatabaseError(failure)).toBe(true);
  }, 60_000);

  // NOTE: fazer-ai/projects#985. A snapshot read with a budget of its own (`SNAPSHOT_READ_LIMITS`)
  // waits on a lock as long as that budget allows, and a write keeps the default wait whatever its
  // `timeout` (Codex r11 on #996).
  test("waits as long as its own budget only when it asks to", async () => {
    const show = (options: Parameters<typeof instanceTransaction>[1]) =>
      instanceTransaction(async (tx) => {
        const [row] = await tx.$queryRaw<
          { lock_timeout: string }[]
        >`SHOW lock_timeout`;
        return row?.lock_timeout;
      }, options);
    expect(await show({ timeout: 30_000, lockWaitsFromTimeout: true })).toBe(
      "24s",
    );
    expect(await show({ timeout: 30_000 })).toBe("4s");
  });
});
