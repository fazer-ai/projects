import { expect, test } from "bun:test";
import { getTaskSnapshot, patchFields } from "@/client/lib/taskMutations";
import { installFakeApi } from "../../client/utils/fakeApi";
import { makeTask } from "../../client/utils/taskFixture";

// NOTE: Run by tests/utils/task-snapshot-reset.test.ts, before 2-reads.fixture.ts in the same process.
// A write whose answer lands in the snapshot cache, by a test that never resets the module, as the
// Postpone case of MyTasksPage.test.tsx does.
test("a test that saves a task and leaves its snapshot behind", async () => {
  const task = makeTask({ id: "1", title: "Começou ontem" });
  const api = installFakeApi({ "PATCH /api/v1/tasks/:id": () => task });
  try {
    await patchFields("1", { title: task.title });
  } finally {
    api.restore();
  }
  expect(getTaskSnapshot("1")?.title).toBe("Começou ontem");
});
