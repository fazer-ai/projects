import { expect, test } from "bun:test";
import { isNetworkFailing } from "@/client/lib/connectivity";

// NOTE: Run by tests/client/lib/connectivity.test.ts, after 1-fails.fixture.ts in the same process.
test("a later file starts with the connection working", () => {
  expect((globalThis as { failsFixtureRan?: boolean }).failsFixtureRan).toBe(
    true,
  );
  expect(isNetworkFailing()).toBe(false);
});
