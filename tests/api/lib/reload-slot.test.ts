import { expect, test } from "bun:test";
import { reloadSlot } from "@/api/lib/reload-slot";

// NOTE: fazer-ai/projects#1254 (fullstack-master#769). Each test uses its own key: the slots live on globalThis for the whole process.
let n = 0;
const key = () => `reload-slot-test-${++n}`;

test("a new evaluation of the owner releases what the previous one held", () => {
  const k = key();
  const released: string[] = [];
  reloadSlot<string>(k, (v) => released.push(v)).hold("pool-1");
  expect(released).toEqual([]);
  reloadSlot<string>(k, (v) => released.push(v));
  expect(released).toEqual(["pool-1"]);
});

test("holding a new value releases the one held before, and the same value is kept", () => {
  const released: string[] = [];
  const slot = reloadSlot<string>(key(), (v) => released.push(v));
  slot.hold("t1");
  slot.hold("t1");
  expect(released).toEqual([]);
  slot.hold("t2");
  expect(released).toEqual(["t1"]);
});

test("a hold from an evaluation already replaced releases its own value and leaves the current one", () => {
  const k = key();
  const released: string[] = [];
  const stale = reloadSlot<string>(k, (v) => released.push(`old:${v}`));
  const current = reloadSlot<string>(k, (v) => released.push(`new:${v}`));
  current.hold("fresh");
  stale.hold("late");
  expect(released).toEqual(["old:late"]);
  expect(stale.release()).toBeUndefined();
  current.release();
  expect(released).toEqual(["old:late", "new:fresh"]);
});

test("release frees the value once and hands back what the release returned", async () => {
  let closed = 0;
  const slot = reloadSlot<object>(key(), async () => {
    closed++;
    return "closed";
  });
  slot.hold({});
  expect(await slot.release()).toBe("closed");
  expect(slot.release()).toBeUndefined();
  expect(closed).toBe(1);
});

test("a release that throws or rejects does not stop the next evaluation from taking the slot", async () => {
  const k = key();
  reloadSlot<string>(k, () => {
    throw new Error("already closed");
  }).hold("a");
  const failing = reloadSlot<string>(k, () =>
    Promise.reject(new Error("gone")),
  );
  failing.hold("b");
  const kept: string[] = [];
  reloadSlot<string>(k, (v) => kept.push(v)).hold("c");
  expect(kept).toEqual([]);
  await expect(Promise.resolve(failing.release())).resolves.toBeUndefined();
});
