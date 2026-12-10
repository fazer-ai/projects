import { expect, test } from "bun:test";

// NOTE: Run by tests/utils/dom-guard.test.ts, after 1-leaks.fixture.ts in the same process.
test("a later file reads happy-dom's own widths", () => {
  expect((globalThis as { leaksFixtureRan?: boolean }).leaksFixtureRan).toBe(
    true,
  );
  expect(document.createElement("div").clientWidth).toBe(0);
});
