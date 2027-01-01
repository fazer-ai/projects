/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  mergeTaskInto,
  patchFields,
  previewTaskMerge,
  resetTaskMutationsForTests,
} from "@/client/lib/taskMutations";
import { isMergeRefusal, MergeNotSentError } from "@/client/lib/tasks";
import { deferred, installFakeApi } from "../utils/fakeApi";
import {
  answerIfConnected,
  dismissRefused,
  editOffline,
  installMemoryQueue,
  QUEUED_PATCH,
  reconnectRefused,
} from "../utils/memoryQueue";
import { makeTask } from "../utils/taskFixture";

// NOTE: fazer-ai/projects#1341. The merge as a write of both tasks, below the screens that hold its
// button: whatever was drawn when it was pressed, it copies nothing older than what the person sees.
installMemoryQueue();

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  resetTaskMutationsForTests();
});

function server(patched: () => Promise<void> = async () => {}) {
  const order: string[] = [];
  const api = installFakeApi({
    "PATCH /api/v1/tasks/:id": async () => {
      await patched();
      const answer = answerIfConnected(makeTask({ id: "12" }));
      order.push("edit");
      return answer;
    },
    [QUEUED_PATCH]: () => answerIfConnected(makeTask({ id: "12" })),
    "POST /api/v1/tasks/:id/merge": (call) => {
      order.push((call.body as { dryRun?: true }).dryRun ? "check" : "merge");
      return { task: makeTask({ id: "70" }), moved: {}, ends: {} };
    },
  });
  restore = api.restore;
  return order;
}
const mine = () => {};
const stopOf = (error: unknown) =>
  error instanceof MergeNotSentError ? error.stop : error;

describe("a merge goes behind the writes of both tasks", () => {
  test.each(["12", "70"])(
    "an edit of #%s waiting on this device refuses the merge and its check, and nothing is sent",
    async (id) => {
      const order = server();
      await editOffline(id, "Contrato");
      const merged = mergeTaskInto("12", "70", { stillMadeBy: mine });
      const error = await merged.catch((e: unknown) => e);
      expect(stopOf(error)).toEqual({ why: "waiting", taskId: id });
      expect(isMergeRefusal(error)).toBe(true);
      expect(
        stopOf(await previewTaskMerge("12", "70").catch((e) => e)),
      ).toEqual({ why: "waiting", taskId: id });
      expect(order).toEqual([]);
    },
  );

  test.each(["12", "70"])(
    "an edit of #%s the server refused holds the merge until the person decides on it (bug: the passage they deleted copied all the same)",
    async (id) => {
      const order = server();
      await editOffline(id, "Contrato");
      await reconnectRefused(id);
      order.length = 0;
      const merge = () => mergeTaskInto("12", "70", { stillMadeBy: mine });
      const error = await merge().catch((e: unknown) => e);
      expect(stopOf(error)).toEqual({ why: "refused", taskId: id });
      expect(isMergeRefusal(error)).toBe(true);
      expect(order).toEqual([]);
      await dismissRefused(id);
      await merge();
      expect(order).toEqual(["merge"]);
    },
  );

  test("an edit still on its way reaches the server first", async () => {
    const saved = deferred<void>();
    const order = server(() => saved.promise);
    const edit = patchFields("12", { priority: 2 });
    const merged = mergeTaskInto("12", "70", { stillMadeBy: mine });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(order).toEqual([]);
    saved.resolve();
    await Promise.all([edit, merged]);
    expect(order).toEqual(["edit", "merge"]);
  });

  // NOTE: fazer-ai/projects#1677.
  test.each(["12", "70"])(
    "an edit of #%s on its way that fails stops the merge and its check, and asking again sends it (bug: the text from before the edit copied)",
    async (id) => {
      const answer = deferred<void>();
      const order = server(async () => {
        await answer.promise;
        throw new Error("500");
      });
      const edit = patchFields(id, { priority: 2 }).catch(() => {});
      const later = patchFields(id, { priority: 3 }).catch(() => {});
      const merged = mergeTaskInto("12", "70", { stillMadeBy: mine });
      const checked = previewTaskMerge("12", "70");
      const stops = Promise.all(
        [merged, checked].map((p) => p.then(() => "sent", stopOf)),
      );
      answer.resolve();
      await Promise.all([edit, later]);
      const stop = { why: "editFailed", taskId: id };
      expect(await stops).toEqual([stop, stop]);
      expect(isMergeRefusal(await merged.catch((e: unknown) => e))).toBe(true);
      expect(order).toEqual([]);
      await mergeTaskInto("12", "70", { stillMadeBy: mine });
      expect(order).toEqual(["merge"]);
    },
  );

  test("an edit that failed is known even when a later one went through", async () => {
    let first = true;
    const order = server(async () => {
      if (!first) return;
      first = false;
      throw new Error("500");
    });
    const edits = [2, 3].map((priority) =>
      patchFields("12", { priority }).catch(() => {}),
    );
    const merged = mergeTaskInto("12", "70", { stillMadeBy: mine });
    expect(stopOf(await merged.catch((e: unknown) => e))).toEqual({
      why: "editFailed",
      taskId: "12",
    });
    await Promise.all(edits);
    expect(order).toEqual(["edit"]);
  });

  test("someone else signed in by the end of the wait: nothing is sent", async () => {
    const order = server();
    const merged = mergeTaskInto("12", "70", {
      stillMadeBy: () => {
        throw new Error("someone else signed in");
      },
    });
    const error = await merged.catch((e: unknown) => e);
    expect(stopOf(error)).toEqual({ why: "otherPerson" });
    expect(isMergeRefusal(error)).toBe(true);
    expect(order).toEqual([]);
  });
});
