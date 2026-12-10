import { afterAll, expect, jest, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts: fake timers left on by a file's own afterAll, after
// its last test, which only the next file's first test or the end of the process sees.
afterAll(() => {
  jest.useFakeTimers();
});

test("a test that passes", () => {
  expect(true).toBe(true);
});
