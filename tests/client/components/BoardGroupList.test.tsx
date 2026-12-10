/// <reference lib="dom" />

import { describe, expect, test } from "bun:test";
import { renderHook } from "@testing-library/react";
import { useLatestListeners } from "@/client/components/board/BoardGroupList";

describe("useLatestListeners", () => {
  test("holds still while dnd-kit hands out new listeners for the same events, and calls the latest", () => {
    // NOTE: #102. dnd-kit makes a new `listeners` object on every change of its context, three
    // times while a list loads, and each one rendered every mounted row again.
    const calls: string[] = [];
    const listenersOf = (name: string) => ({
      onPointerDown: () => void calls.push(`${name}:pointer`),
      onKeyDown: () => void calls.push(`${name}:key`),
    });
    const { result, rerender } = renderHook(
      ({ listeners }) => useLatestListeners(listeners),
      { initialProps: { listeners: listenersOf("first") } },
    );
    const first = result.current;
    rerender({ listeners: listenersOf("second") });
    expect(result.current).toBe(first);
    result.current?.onPointerDown?.({} as never);
    result.current?.onKeyDown?.({} as never);
    expect(calls).toEqual(["second:pointer", "second:key"]);
    rerender({ listeners: undefined as never });
    expect(result.current).toBeUndefined();
  });
});
