import { afterAll, beforeAll, expect, jest, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts: fake timers for the whole file, turned on in a
// beforeAll and off in its afterAll, which is legitimate and must pass.
beforeAll(() => {
  jest.useFakeTimers();
});

afterAll(() => {
  jest.useRealTimers();
});

test("the file's timers are fake in its first test", () => {
  expect(jest.isFakeTimers()).toBe(true);
});

test("and still in its second", () => {
  expect(jest.isFakeTimers()).toBe(true);
});
