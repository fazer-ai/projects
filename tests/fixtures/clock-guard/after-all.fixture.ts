import { afterAll, expect, setSystemTime, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts, alone: a leak from the last file's own afterAll,
// after its last test, which only the check at the end of the process sees.
afterAll(() => {
  setSystemTime(new Date("2020-01-01T12:00:00Z"));
});

test("a test that passes", () => {
  expect(true).toBe(true);
});
