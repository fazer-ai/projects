import { afterEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useReachedAt } from "@/client/hooks/useReachedAt";

// NOTE: Codex r4 on fazer-ai/projects#277. Whether an instant the server named has come: what
// lets "Cobrar" go at the start of the approver's next day. The clock is the test's.
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

const tick = (ms: number) =>
  act(async () => {
    jest.advanceTimersByTime(ms);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();

describe("useReachedAt", () => {
  test("an instant already past is reached at once; null never is", async () => {
    jest.useFakeTimers();
    let calls = 0;
    const { result, rerender } = renderHook(
      ({ at }: { at: string | null }) => useReachedAt(at, () => calls++),
      { initialProps: { at: inMs(-1_000) as string | null } },
    );
    await tick(0);
    expect(result.current).toBe(true);
    expect(calls).toBe(1);
    rerender({ at: null });
    await tick(10_000);
    expect(result.current).toBe(false);
  });

  // NOTE: a timer handed more than its longest delay fires at once in a browser; the hook arms
  // the longest one and looks again when it fires. Read off the timers it asks for, since the
  // test's fake timers do not keep a browser's overflow.
  test("a wait past a timer's longest delay is armed in steps, not cut short", async () => {
    const cap = 2 ** 31 - 1;
    const asked: Array<{ run: () => void; ms: number }> = [];
    const real = globalThis.setTimeout;
    globalThis.setTimeout = ((run: () => void, ms: number) => {
      asked.push({ run, ms });
      return 0;
    }) as unknown as typeof setTimeout;
    try {
      const { result } = renderHook(() => useReachedAt(inMs(cap * 2)));
      expect(asked.map((timer) => timer.ms)).toEqual([cap]);
      await act(async () => asked[0]?.run());
      expect(result.current).toBe(false);
      expect(asked).toHaveLength(2);
      expect(asked[1]?.ms).toBeLessThanOrEqual(cap);
      expect(asked[1]?.ms).toBeGreaterThan(cap - 60_000);
    } finally {
      globalThis.setTimeout = real;
    }
  });

  test("a new instant holds again, and the one it replaced calls back nothing", async () => {
    jest.useFakeTimers();
    let calls = 0;
    const first = inMs(60_000);
    const { result, rerender } = renderHook(
      ({ at }: { at: string }) => useReachedAt(at, () => calls++),
      { initialProps: { at: first } },
    );
    // NOTE: a read before the instant brought another one: the first one's timer is gone.
    rerender({ at: inMs(120_000) });
    await tick(61_000);
    expect(result.current).toBe(false);
    expect(calls).toBe(0);
    await tick(60_000);
    expect(result.current).toBe(true);
    expect(calls).toBe(1);
    // NOTE: the next day's hold, once this one was reached, holds again.
    rerender({ at: inMs(60_000) });
    expect(result.current).toBe(false);
  });
});
