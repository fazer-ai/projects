import { afterEach, describe, expect, test } from "bun:test";
import {
  currentGeneration,
  enqueueForTask,
  enqueueForTasks,
  fuse,
  resetTaskWriteQueueForTests,
} from "@/client/lib/taskWriteQueue";
import { deferred } from "../utils/fakeApi";

afterEach(() => {
  resetTaskWriteQueueForTests();
});

// NOTE: round 38 review, team decision item 4: wherever a write-generation is read to decide
// whether a later call is "the same attempt, retried" or "a genuinely new one", it must be captured
// AT `enqueueForTask`'s own synchronous bump, never after the async action settles -- round 37's own
// bug in `patchFields` (deleted along with the rest of the retained-key mechanism, see decisions[])
// was exactly this: a `.finally()` on the response read the counter too late, after an intervening
// write's own bump could already have moved it. `fuse` is the one place left reading this counter
// (to decide whether an identical in-flight intent may still be joined), and it already gets this
// right; this pins that it keeps doing so.
describe("round 38 review, team decision item 4: a write's generation is the value AT its own enqueue, not after it settles", () => {
  test("enqueueForTask bumps the generation synchronously, before the action's own async work resolves", () => {
    const before = currentGeneration("t1");
    const gate = deferred<void>();
    const result = enqueueForTask("t1", () => gate.promise);
    // NOTE: no `await` here -- the bump must already be visible synchronously, right after
    // `enqueueForTask` returns, not only once the queued action finishes.
    expect(currentGeneration("t1")).toBe(before + 1);
    gate.resolve();
    return result;
  });

  test("fuse stamps an in-flight entry with the generation its OWN enqueue left the counter at, not a later one", async () => {
    const gate = deferred<string>();
    const first = fuse("t2", "same-key", () =>
      enqueueForTask("t2", () => gate.promise),
    );
    const generationAtFuse = currentGeneration("t2");
    // A DIFFERENT write for the same task is DISPATCHED while the first is still in flight: its own
    // `enqueueForTask` bumps the counter synchronously, even though (one queue per task) its action
    // does not actually RUN until the first one's own gate resolves.
    const other = enqueueForTask("t2", async () => "other");
    expect(currentGeneration("t2")).toBeGreaterThan(generationAtFuse);
    // The first `fuse` call's own in-flight entry must still be keyed on the generation from ITS
    // enqueue, not the one the intervening write left behind -- so a THIRD call with the same key,
    // issued now, does NOT join the (correctly stale) first entry.
    const third = fuse("t2", "same-key", () =>
      enqueueForTask("t2", async () => "third"),
    );
    expect(third).not.toBe(first);
    gate.resolve("first");
    expect(await first).toBe("first");
    expect(await other).toBe("other");
    expect(await third).toBe("third");
  });
});

// NOTE: fazer-ai/projects#1341. A merge is one write over two tasks.
describe("a write over several tasks", () => {
  test("goes behind the writes of each one, failed ones too, and the next write of each goes behind it", async () => {
    const order: string[] = [];
    const first = deferred<void>();
    const second = deferred<void>();
    const a = enqueueForTask("a", async () => {
      await first.promise;
      order.push("a");
      throw new Error("refused");
    });
    a.catch(() => {});
    const b = enqueueForTask("b", async () => {
      await second.promise;
      order.push("b");
    });
    const both = enqueueForTasks(["a", "b"], async () => {
      order.push("both");
    });
    const after = Promise.all(
      ["a", "b"].map((id) =>
        enqueueForTask(id, async () => {
          order.push(`after ${id}`);
        }),
      ),
    );
    second.resolve();
    await b;
    expect(order).toEqual(["b"]);
    first.resolve();
    await both;
    await after;
    expect(order).toEqual(["b", "a", "both", "after a", "after b"]);
  });

  test("two over the same tasks in opposite order both go (bug: each waiting for the other)", async () => {
    const order: string[] = [];
    await Promise.all([
      enqueueForTasks(["a", "b"], async () => order.push("ab")),
      enqueueForTasks(["b", "a"], async () => order.push("ba")),
    ]);
    expect(order).toEqual(["ab", "ba"]);
  });
});
