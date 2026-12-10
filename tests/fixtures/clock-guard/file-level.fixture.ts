import { afterAll, beforeAll, expect, setSystemTime, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts: a clock fixed for the whole file in a beforeAll and
// put back in its afterAll, which is legitimate and must pass, after any file (Codex r2 on #157).
beforeAll(() => {
  setSystemTime(new Date("2020-01-01T12:00:00Z"));
});

afterAll(() => {
  setSystemTime();
});

test("the file's clock is fixed in its first test", () => {
  expect(new Date().getUTCFullYear()).toBe(2020);
});

test("and still in its second", () => {
  expect(new Date().getUTCFullYear()).toBe(2020);
});
