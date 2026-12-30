import { expect, test } from "bun:test";
import {
  describeIntegration,
  prisma,
  resetUsers,
  resetUsersBesideServer,
} from "@/tests/utils/integration-db";
import { waitForLockWaiters } from "./helpers/collaboration";
import { createHuman } from "./helpers/principals";

// NOTE: fazer-ai/projects#1645. What a server in another process does to the reset between two
// layout tests: a write that already holds the tasks reads the people, which the reset locked first.
// The reset waited first, so it is the one Postgres ends.
async function crossedWith(reset: () => Promise<void>) {
  await createHuman({ email: "ana@example.com", handle: "ana", name: "Ana" });
  let outcome: Promise<unknown> = Promise.resolve();
  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`LOCK TABLE tasks IN ROW EXCLUSIVE MODE`;
      outcome = reset().then(
        () => null,
        (error: unknown) => error,
      );
      await waitForLockWaiters(1);
      await tx.$executeRaw`UPDATE users SET name = 'Late' WHERE handle = 'ana'`;
    },
    { timeout: 20_000 },
  );
  return outcome;
}

describeIntegration("the reset beside a server that is still writing", () => {
  test("runs again when Postgres ends it as the deadlock, and leaves nothing behind", async () => {
    expect(await crossedWith(resetUsersBesideServer)).toBeNull();
    expect(await prisma.user.count()).toBe(0);
  });

  test("the integration suite's own reset still fails on the same crossing", async () => {
    expect(String(await crossedWith(resetUsers))).toContain("40P01");
  });
});
