import { afterAll, expect, test } from "bun:test";
import { clock } from "@/api/lib/clock";

// NOTE: Run by tests/utils/clock-guard.test.ts: the API clock pinned by a file's own afterAll, after
// its last test, which only the check at the next file's load or the end of the process sees.
afterAll(() => {
  const pinned = Temporal.Instant.from("2020-01-01T12:00:00Z");
  clock.now = () => pinned;
});

test("a test that passes", () => {
  expect(true).toBe(true);
});
