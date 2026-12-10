import { expect, jest, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts, after a fixture that left the clock fake.
test("a later file reads the real clock", () => {
  expect(
    (globalThis as { fakesTimeFixtureRan?: boolean }).fakesTimeFixtureRan,
  ).toBe(true);
  expect(new Date().getUTCFullYear()).toBeGreaterThan(2020);
  expect(jest.isFakeTimers()).toBe(false);
});
