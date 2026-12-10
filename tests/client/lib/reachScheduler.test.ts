import { afterEach, describe, expect, jest, test } from "bun:test";
import { createReachScheduler } from "@/client/lib/reachScheduler";

// NOTE: Codex r9 on fazer-ai/projects#277. One timer for the next instant of everything watched,
// and one `onReach` for all that come at it. The clock is the test's.
afterEach(() => {
  jest.useRealTimers();
});

const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

describe("createReachScheduler", () => {
  test("watchers of one instant are each told, and it reads again once", () => {
    jest.useFakeTimers();
    let reads = 0;
    const told: string[] = [];
    const scheduler = createReachScheduler(() => reads++);
    const at = inMs(60_000);
    for (const name of ["a", "b", "c"])
      scheduler.watch(at, () => told.push(name));
    jest.advanceTimersByTime(59_999);
    expect([told, reads]).toEqual([[], 0]);
    jest.advanceTimersByTime(1);
    expect([told.sort(), reads]).toEqual([["a", "b", "c"], 1]);
  });

  test("instants apart read again once each, in their order, and one no longer watched not at all", () => {
    jest.useFakeTimers();
    let reads = 0;
    const told: string[] = [];
    const scheduler = createReachScheduler(() => reads++);
    scheduler.watch(inMs(30_000), () => told.push("late"));
    scheduler.watch(inMs(10_000), () => told.push("early"));
    const stop = scheduler.watch(inMs(20_000), () => told.push("gone"));
    stop();
    jest.advanceTimersByTime(10_000);
    expect([told, reads]).toEqual([["early"], 1]);
    jest.advanceTimersByTime(20_000);
    expect([told, reads]).toEqual([["early", "late"], 2]);
  });

  test("an instant past the longest timer is still reached, and an unreadable one never", () => {
    jest.useFakeTimers();
    let reads = 0;
    const scheduler = createReachScheduler(() => reads++);
    const cap = 2 ** 31 - 1;
    let reached = false;
    scheduler.watch(inMs(cap * 2), () => {
      reached = true;
    });
    scheduler.watch("not a date", () => reads++);
    jest.advanceTimersByTime(cap);
    expect(reached).toBe(false);
    jest.advanceTimersByTime(cap);
    expect([reached, reads]).toEqual([true, 1]);
  });
});
