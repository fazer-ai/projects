import { expect, test } from "bun:test";
import { getPwaState } from "@/client/lib/pwa";

// NOTE: Run by tests/client/lib/pwa.test.ts, after 1-announces.fixture.ts in the same process.
test("a later file starts with no update announced", () => {
  expect(
    (globalThis as { announcesFixtureRan?: boolean }).announcesFixtureRan,
  ).toBe(true);
  expect(getPwaState().updateGeneration).toBe(0);
});
