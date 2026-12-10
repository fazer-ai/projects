import { afterAll, beforeAll, expect, test } from "bun:test";
import { clock } from "@/api/lib/clock";

// NOTE: Run by tests/utils/clock-guard.test.ts: the API clock pinned for the whole file in a
// beforeAll and put back in its afterAll, which is legitimate and must pass.
const realNow = clock.now;

beforeAll(() => {
  const pinned = Temporal.Instant.from("2020-01-01T12:00:00Z");
  clock.now = () => pinned;
});

afterAll(() => {
  clock.now = realNow;
});

test("the file's API clock is pinned in its first test", () => {
  expect(clock.now().toString()).toBe("2020-01-01T12:00:00Z");
});

test("and still in its second", () => {
  expect(clock.now().toString()).toBe("2020-01-01T12:00:00Z");
});
