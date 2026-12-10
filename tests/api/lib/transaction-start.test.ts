import { describe, expect, test } from "bun:test";
import {
  lockTimeoutFor,
  START_ATTEMPTS,
  startingAgain,
} from "@/api/lib/transaction-start";

const noPause = async () => {};

function failing(code: string, enterFirst = false) {
  let calls = 0;
  const open = async (enter: () => void) => {
    calls += 1;
    if (enterFirst) enter();
    throw Object.assign(new Error(code), { code });
  };
  return { open, calls: () => calls };
}

// NOTE: fazer-ai/projects#742. Only a transaction that could not start (P2028 before its callback ran)
// is tried again; the integration test (integration-tests/prisma.transaction-start.test.ts) proves the
// same against a real pool.
describe("startingAgain", () => {
  test("a connection refused before the callback is not a start timeout and is answered at once", async () => {
    const refused = failing("P1001");
    await expect(startingAgain(refused.open, noPause)).rejects.toMatchObject({
      code: "P1001",
    });
    expect(refused.calls()).toBe(1);
  });

  test("a start timeout is tried START_ATTEMPTS times in all, then answered", async () => {
    const timedOut = failing("P2028");
    await expect(startingAgain(timedOut.open, noPause)).rejects.toMatchObject({
      code: "P2028",
    });
    expect(timedOut.calls()).toBe(START_ATTEMPTS);
  });
});

// NOTE: fazer-ai/projects#769. A lock wait is cut while the transaction is still alive, so the
// refusal is a 503 and not the 500 of an expired transaction; integration-tests/tasks.counter-lock.test.ts
// holds the counter row for real.
describe("lockTimeoutFor", () => {
  test("cuts a lock wait below the caller's own timeout", () => {
    expect(lockTimeoutFor(500)).toBe(400);
    expect(lockTimeoutFor(120_000)).toBe(96_000);
  });

  test("a caller that names no timeout is bounded by Prisma's default of 5 s", () => {
    expect(lockTimeoutFor(undefined)).toBe(4_000);
  });

  test("never answers 0, which PostgreSQL reads as waiting forever", () => {
    expect(lockTimeoutFor(1)).toBe(1);
    expect(lockTimeoutFor(0)).toBe(1);
  });
});
