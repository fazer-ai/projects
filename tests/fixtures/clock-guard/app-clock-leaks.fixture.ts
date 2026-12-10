import { test } from "bun:test";
import { clock } from "@/api/lib/clock";

// NOTE: Run by tests/utils/clock-guard.test.ts: the API clock pinned in a test and never put back
// (fazer-ai/projects#187).
test("the API clock pinned and left", () => {
  const pinned = Temporal.Instant.from("2020-01-01T12:00:00Z");
  clock.now = () => pinned;
  (globalThis as { appClockFixtureRan?: boolean }).appClockFixtureRan = true;
});
