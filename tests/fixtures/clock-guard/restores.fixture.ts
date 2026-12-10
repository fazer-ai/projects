import {
  afterEach,
  beforeEach,
  expect,
  jest,
  setSystemTime,
  test,
} from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts: a faked clock put back when each test ends.
beforeEach(() => {
  setSystemTime(new Date("2020-01-01T12:00:00Z"));
});

afterEach(() => {
  setSystemTime();
});

test("a system time faked for the test", () => {
  expect(new Date().getUTCFullYear()).toBe(2020);
});

test("fake timers turned off in a finally", () => {
  jest.useFakeTimers();
  try {
    expect(jest.isFakeTimers()).toBe(true);
  } finally {
    jest.useRealTimers();
  }
});
