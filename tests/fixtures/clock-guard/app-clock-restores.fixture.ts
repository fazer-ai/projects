import { afterEach, beforeEach, expect, test } from "bun:test";
import { clock } from "@/api/lib/clock";

// NOTE: Run by tests/utils/clock-guard.test.ts: the API clock pinned for each test and put back when
// it ends, in an afterEach or in a finally.
const realNow = clock.now;

beforeEach(() => {
  const pinned = Temporal.Instant.from("2020-01-01T12:00:00Z");
  clock.now = () => pinned;
});

afterEach(() => {
  clock.now = realNow;
});

test("the API clock pinned for the test", () => {
  expect(clock.now().toString()).toBe("2020-01-01T12:00:00Z");
});

test("the API clock pinned again and put back in a finally", () => {
  const pinned = Temporal.Instant.from("2021-06-01T00:00:00Z");
  clock.now = () => pinned;
  try {
    expect(clock.now().toString()).toBe("2021-06-01T00:00:00Z");
  } finally {
    clock.now = realNow;
  }
});
