import { beforeAll, expect, jest, test } from "bun:test";

// NOTE: Run by tests/utils/clock-guard.test.ts, after a fixture whose afterAll left the clock fake:
// setup that waits on a real timer and captures the date runs before this file's first test (Codex
// r3 on #157), so the leak has to be put back before it.
let year = 0;

beforeAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 1));
  year = new Date().getUTCFullYear();
});

test("the file's setup ran on the real clock", () => {
  expect(jest.isFakeTimers()).toBe(false);
  expect(year).toBeGreaterThan(2020);
});
