import { afterEach, describe, expect, jest, test } from "bun:test";
import { renderHook } from "@testing-library/react";
import {
  clearNudgeHolds,
  holdNudge,
  useNudgeHeldUntil,
} from "@/client/lib/nudgeHolds";

// NOTE: Codex r10 on fazer-ai/projects#277. A request held until the instant the server named:
// only a later instant moves it, a past one never holds, and the instant passing lets it go.
afterEach(() => {
  clearNudgeHolds();
  jest.useRealTimers();
});

const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const heldNow = (reviewId: string) =>
  renderHook(() => useNudgeHeldUntil(reviewId)).result.current;

describe("nudgeHolds", () => {
  test("a hold moves only later, never earlier", () => {
    const later = inMs(120_000);
    holdNudge("50", later);
    holdNudge("50", inMs(60_000));
    expect(heldNow("50")).toBe(later);
    const latest = inMs(180_000);
    holdNudge("50", latest);
    expect(heldNow("50")).toBe(latest);
    expect(heldNow("51")).toBeNull();
  });

  test("an instant already past, or none, holds nothing", () => {
    holdNudge("50", inMs(-1));
    expect(heldNow("50")).toBeNull();
    holdNudge("51", null);
    holdNudge("52", "not a date");
    expect([heldNow("50"), heldNow("51"), heldNow("52")]).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("a hold whose instant passed goes when the next one is taken", () => {
    jest.useFakeTimers();
    holdNudge("50", inMs(60_000));
    jest.advanceTimersByTime(60_000);
    expect(heldNow("50")).not.toBeNull();
    holdNudge("51", inMs(60_000));
    expect(heldNow("50")).toBeNull();
    expect(heldNow("51")).not.toBeNull();
  });
});
