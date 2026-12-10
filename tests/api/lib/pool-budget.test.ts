import { expect, test } from "bun:test";
import { splitPoolBudget } from "@/api/lib/pool-budget";

// NOTE: the two pools of a process never open more than DATABASE_POOL_MAX together, the bug of
// adding the system client's on top of a budget sized for one pool (Codex r3 on #747).
test("the app's pool and the system client's share DATABASE_POOL_MAX, one each at least", () => {
  expect(splitPoolBudget(10)).toEqual({ app: 7, system: 3 });
  expect(splitPoolBudget(2)).toEqual({ app: 1, system: 1 });
  expect(splitPoolBudget(1)).toEqual({ app: 1, system: 1 });
  for (let max = 2; max <= 200; max++) {
    const { app, system } = splitPoolBudget(max);
    expect([app + system, app >= 1, system >= 1]).toEqual([max, true, true]);
  }
});
