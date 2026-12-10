import { jest, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts, alone: the last file of its process.
test("fake timers turned on and left", () => {
  jest.useFakeTimers();
});
