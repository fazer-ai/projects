import { expect, test } from "bun:test";
import { announceUpdate, getPwaState } from "@/client/lib/pwa";

// NOTE: Run by tests/client/lib/pwa.test.ts, before 2-reads.fixture.ts in the same process.
test("a test that announces an update", () => {
  announceUpdate();
  expect(getPwaState().updateGeneration).toBe(1);
  (globalThis as { announcesFixtureRan?: boolean }).announcesFixtureRan = true;
});
