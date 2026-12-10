/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  beginTick,
  type Revision,
  resetPendingTicksForTests,
  tickFailed,
  tickLanded,
  usePendingTick,
} from "@/client/lib/pendingTicks";

afterEach(() => {
  cleanup();
  resetPendingTicksForTests();
});

const at = (minute: number, body: string): Revision => ({
  body,
  at: `2026-10-16T12:${String(minute).padStart(2, "0")}:00.000Z`,
});

// NOTE: fazer-ai/projects#454. What a view of a description or a comment shows while its ticks are on
// the wire, and after: the newer of the answer and the view's copy, by the server's `updatedAt`.
describe("usePendingTick", () => {
  test("optimistic and busy while on the wire; the landed body until the view's copy catches up", () => {
    const { result, rerender } = renderHook(
      ({ current }) => usePendingTick("k", current),
      { initialProps: { current: at(0, "- [ ] a") } },
    );
    act(() => beginTick("k", "- [x] a"));
    expect(result.current).toEqual({ shown: "- [x] a", busy: true });
    act(() => tickLanded("k", at(1, "- [x] a")));
    expect(result.current).toEqual({ shown: "- [x] a", busy: false });
    // NOTE: a read from before the answer does not undo it.
    rerender({ current: at(0, "- [ ] a") });
    expect(result.current).toEqual({ shown: "- [x] a", busy: false });
    rerender({ current: at(2, "- [x] a\n- [ ] b") });
    expect(result.current).toEqual({ shown: "- [x] a\n- [ ] b", busy: false });
  });

  test("every tick failing with nothing carried shows the view's copy", () => {
    const { result } = renderHook(() => usePendingTick("k", at(0, "- [ ] a")));
    act(() => beginTick("k", "- [x] a"));
    act(() => tickFailed("k"));
    expect(result.current).toEqual({ shown: "- [ ] a", busy: false });
  });

  // NOTE: Codex r8 on #459.
  test("a read newer than an earlier landed body wins when a later tick fails", () => {
    const { result, rerender } = renderHook(
      ({ current }) => usePendingTick("k", current),
      { initialProps: { current: at(0, "- [ ] a\n- [ ] b") } },
    );
    act(() => beginTick("k", "- [x] a\n- [ ] b"));
    act(() => beginTick("k", "- [x] a\n- [x] b"));
    act(() => tickLanded("k", at(1, "- [x] a\n- [ ] b")));
    rerender({ current: at(2, "- [x] a\n- [ ] b\n\nnovo") });
    act(() => tickFailed("k"));
    expect(result.current).toEqual({
      shown: "- [x] a\n- [ ] b\n\nnovo",
      busy: false,
    });
  });

  // NOTE: Codex r11 on #459. The view remounted and read a newer edit before the tick's answer came
  // back: the late answer does not hide it, and a reread of the same text keeps it.
  test("a late answer older than the view's read does not hide it", () => {
    const { result, rerender } = renderHook(
      ({ current }) => usePendingTick("k", current),
      { initialProps: { current: at(0, "- [ ] a") } },
    );
    act(() => beginTick("k", "- [x] a"));
    rerender({ current: at(5, "- [x] a\n\neditado por outro") });
    act(() => tickLanded("k", at(1, "- [x] a")));
    expect(result.current.shown).toBe("- [x] a\n\neditado por outro");
    rerender({ current: at(5, "- [x] a\n\neditado por outro") });
    expect(result.current.shown).toBe("- [x] a\n\neditado por outro");
  });

  // NOTE: Codex r7 on #459.
  test("a tick that settles with no view mounted does not hide what the next view reads", () => {
    const first = renderHook(() => usePendingTick("k", at(0, "- [ ] a")));
    act(() => beginTick("k", "- [x] a"));
    first.unmount();
    act(() => tickLanded("k", at(1, "- [x] a")));
    const next = renderHook(() =>
      usePendingTick("k", at(3, "- [x] a\n\nnovo")),
    );
    expect(next.result.current).toEqual({
      shown: "- [x] a\n\nnovo",
      busy: false,
    });
  });
});
