import { expect, test } from "bun:test";
import {
  isNetworkFailing,
  onReconnect,
  reportNetworkFailure,
} from "@/client/lib/connectivity";

// NOTE: Run by tests/client/lib/connectivity.test.ts, before 2-reads.fixture.ts in the same
// process. A request nobody answered, and no answer after it before the test ends.
test("a request nobody answered leaves the connection failing", () => {
  onReconnect(() => console.log("RECONNECTED_BY_THE_RESET"));
  reportNetworkFailure();
  expect(isNetworkFailing()).toBe(true);
  (globalThis as { failsFixtureRan?: boolean }).failsFixtureRan = true;
});
