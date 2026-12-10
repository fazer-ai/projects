import { expect, test } from "bun:test";
import { clock } from "@/api/lib/clock";

// NOTE: Run by tests/utils/clock-guard.test.ts, after a fixture that left the API clock pinned.
test("a later file reads the real API clock", () => {
  expect(
    (globalThis as { appClockFixtureRan?: boolean }).appClockFixtureRan,
  ).toBe(true);
  expect(Math.abs(clock.now().epochMilliseconds - Date.now())).toBeLessThan(
    60_000,
  );
});
