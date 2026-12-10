import { setSystemTime, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts: a system time faked and never put back.
test("a system time faked and left", () => {
  setSystemTime(new Date("2020-01-01T12:00:00Z"));
  (globalThis as { fakesTimeFixtureRan?: boolean }).fakesTimeFixtureRan = true;
});
