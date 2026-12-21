import { expect, test } from "bun:test";
import { getTaskSnapshot } from "@/client/lib/taskMutations";

// NOTE: Run by tests/utils/task-snapshot-reset.test.ts, after 1-writes.fixture.ts in the same process.
test("the next file starts with no snapshot of the task the last one saved", () => {
  expect(getTaskSnapshot("1")).toBeUndefined();
});
