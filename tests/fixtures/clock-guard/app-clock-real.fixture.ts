import { expect, test } from "bun:test";
import { clock } from "@/api/lib/clock";

// NOTE: Run by tests/utils/clock-guard.test.ts after a file that left the API clock pinned: it reads
// the real clock from its first test.
test("the API clock is the real one", () => {
  expect(Math.abs(clock.now().epochMilliseconds - Date.now())).toBeLessThan(
    60_000,
  );
});
