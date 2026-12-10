import { expect, jest, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts, after a fixture that left the clock fake.
test("a later file runs on real timers and the real clock", async () => {
  expect(jest.isFakeTimers()).toBe(false);
  expect(new Date().getUTCFullYear()).toBeGreaterThan(2020);
  await new Promise((resolve) => setTimeout(resolve, 1));
});
