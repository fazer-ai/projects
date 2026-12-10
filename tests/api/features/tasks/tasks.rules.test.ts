import { describe, expect, test } from "bun:test";
import {
  IdSetConflictError,
  planReorder,
  resolveIdSet,
  TASK_SORT_ORDER_MAX,
  TASK_SORT_STEP,
} from "@/api/features/tasks/tasks/tasks.rules";

describe("resolveIdSet", () => {
  test("omitted means untouched", () => {
    expect(resolveIdSet({ current: [2n, 1n] })).toEqual({
      next: [1n, 2n],
      added: [],
      removed: [],
    });
  });

  test("a replacement keeps only what it lists", () => {
    expect(resolveIdSet({ current: [1n, 2n], replace: [3n, 2n] })).toEqual({
      next: [2n, 3n],
      added: [3n],
      removed: [1n],
    });
    expect(resolveIdSet({ current: [1n], replace: [] })).toEqual({
      next: [],
      added: [],
      removed: [1n],
    });
  });

  test("add and remove are additive and can come together", () => {
    expect(
      resolveIdSet({ current: [1n, 2n], add: [3n, 1n], remove: [2n, 9n] }),
    ).toEqual({ next: [1n, 3n], added: [3n], removed: [2n] });
  });

  test("the two styles in one body are refused, and so is adding and removing the same id", () => {
    expect(() =>
      resolveIdSet({ current: [], replace: [1n], add: [2n] }),
    ).toThrow(IdSetConflictError);
    expect(() =>
      resolveIdSet({ current: [], replace: [1n], remove: [] }),
    ).toThrow(IdSetConflictError);
    expect(() =>
      resolveIdSet({ current: [], add: [1n], remove: [1n] }),
    ).toThrow(IdSetConflictError);
  });

  test("duplicates in the input count once", () => {
    expect(resolveIdSet({ current: [], replace: [4n, 4n] })).toEqual({
      next: [4n],
      added: [4n],
      removed: [],
    });
  });
});

const rows = (pairs: Array<[bigint, number]>) =>
  pairs.map(([id, sortOrder]) => ({ id, sortOrder }));

const apply = (
  current: Array<{ id: bigint; sortOrder: number }>,
  writes: Array<{ id: bigint; sortOrder: number }>,
) => {
  const next = new Map(current.map((r) => [r.id, r.sortOrder]));
  for (const w of writes) next.set(w.id, w.sortOrder);
  return [...next.entries()]
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1))
    .map(([id]) => id);
};

describe("planReorder", () => {
  test("the listed tasks take the requested order where the first of them was", () => {
    const current = rows([
      [1n, 1024],
      [2n, 2048],
      [3n, 3072],
    ]);
    const plan = planReorder(current, [3n, 1n, 2n]);
    expect(plan.order).toEqual([3n, 1n, 2n]);
    expect(apply(current, plan.writes)).toEqual([3n, 1n, 2n]);
  });

  test("only the listed tasks move when their neighbours leave room", () => {
    const current = rows([
      [1n, 1024],
      [2n, 2048],
      [3n, 3072],
      [4n, 4096],
    ]);
    const plan = planReorder(current, [3n, 2n]);
    expect(plan.order).toEqual([1n, 3n, 2n, 4n]);
    expect(plan.reindexed).toBe(false);
    expect(plan.writes.map((w) => w.id).sort()).toEqual([2n, 3n]);
    for (const w of plan.writes) {
      expect(w.sortOrder).toBeGreaterThan(1024);
      expect(w.sortOrder).toBeLessThan(4096);
    }
    expect(apply(current, plan.writes)).toEqual([1n, 3n, 2n, 4n]);
  });

  test("when the gap between the neighbours runs out the whole project is reindexed", () => {
    const current = rows([
      [1n, 1],
      [2n, 2],
      [3n, 3],
      [4n, 4],
    ]);
    const plan = planReorder(current, [3n, 2n]);
    expect(plan.reindexed).toBe(true);
    expect(plan.order).toEqual([1n, 3n, 2n, 4n]);
    expect(apply(current, plan.writes)).toEqual([1n, 3n, 2n, 4n]);
    const final = new Map(current.map((r) => [r.id, r.sortOrder]));
    for (const w of plan.writes) final.set(w.id, w.sortOrder);
    expect([...final.values()].sort((a, b) => a - b)).toEqual([
      1024, 2048, 3072, 4096,
    ]);
  });

  test("a gap of exactly the room the block needs is still used without a reindex", () => {
    const current = rows([
      [1n, 0],
      [2n, 3],
      [3n, 4],
      [4n, 6],
    ]);
    // NOTE: moving 3 before 2 places two tasks between 0 and 6: 2 and 4, spaced by 2.
    const plan = planReorder(current, [3n, 2n]);
    expect(plan.reindexed).toBe(false);
    expect(plan.writes).toEqual([
      { id: 3n, sortOrder: 2 },
      { id: 2n, sortOrder: 4 },
    ]);
    expect(apply(current, plan.writes)).toEqual([1n, 3n, 2n, 4n]);
  });

  test("a tight block at the top with a task after it reindexes and keeps the requested order", () => {
    const current = rows([
      [1n, 1],
      [2n, 2],
      [3n, 3],
      [9n, 4],
    ]);
    const plan = planReorder(current, [3n, 1n, 2n]);
    expect(plan.reindexed).toBe(true);
    expect(apply(current, plan.writes)).toEqual([3n, 1n, 2n, 9n]);
  });

  test("a block at the very top fits between zero and the first task after it", () => {
    const current = rows([
      [1n, 1024],
      [2n, 2048],
      [3n, 3072],
    ]);
    expect(planReorder(current, [1n]).writes).toEqual([]);
    const moved = planReorder(current, [3n, 1n]);
    expect(moved.order).toEqual([3n, 1n, 2n]);
    expect(moved.reindexed).toBe(false);
    expect(moved.writes).toEqual([
      { id: 3n, sortOrder: 682 },
      { id: 1n, sortOrder: 1364 },
    ]);
    expect(apply(current, moved.writes)).toEqual([3n, 1n, 2n]);
  });

  test("an order that is already the requested one writes nothing", () => {
    const current = rows([
      [1n, 1],
      [2n, 2],
      [3n, 3],
    ]);
    expect(planReorder(current, [1n, 2n, 3n])).toEqual({
      order: [1n, 2n, 3n],
      writes: [],
      reindexed: false,
    });
  });

  test("a block that would land past the 32-bit ceiling reindexes the project instead", () => {
    expect(TASK_SORT_STEP).toBe(1024);
    const current = rows([
      [1n, TASK_SORT_ORDER_MAX - 1500],
      [2n, TASK_SORT_ORDER_MAX - 1000],
      [3n, TASK_SORT_ORDER_MAX - 500],
    ]);
    const plan = planReorder(current, [3n, 2n]);
    expect(plan.reindexed).toBe(true);
    expect(apply(current, plan.writes)).toEqual([1n, 3n, 2n]);
    const final = new Map(current.map((r) => [r.id, r.sortOrder]));
    for (const w of plan.writes) final.set(w.id, w.sortOrder);
    expect(Math.max(...final.values())).toBe(3072);
  });

  test("ties in sortOrder are broken by id, the same way the list orders them", () => {
    const current = rows([
      [2n, 5],
      [1n, 5],
    ]);
    expect(planReorder(current, [1n, 2n]).writes).toEqual([]);
  });
});
