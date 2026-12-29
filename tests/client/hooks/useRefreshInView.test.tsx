/// <reference lib="dom" />

import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  IN_VIEW_GAP_MS,
  IN_VIEW_REFRESH_MS,
  useRefreshInView,
} from "@/client/hooks/useRefreshInView";

let now = 0;
let clock: ReturnType<typeof spyOn>;
let visibility: DocumentVisibilityState = "visible";
const reads: boolean[] = [];
const refresh = (changedHere: boolean) => {
  reads.push(changedHere);
};

const advance = (ms: number) => {
  now += ms;
  act(() => {
    jest.advanceTimersByTime(ms);
  });
};
const comeBack = () => {
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
};

beforeEach(() => {
  now = 5_000;
  visibility = "visible";
  reads.length = 0;
  jest.useFakeTimers();
  clock = spyOn(performance, "now").mockImplementation(() => now);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
});

afterEach(() => {
  cleanup();
  clock.mockRestore();
  jest.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
});

test("a tab in view reads again within five minutes, and a hidden one does not", () => {
  expect(IN_VIEW_REFRESH_MS).toBeLessThan(5 * 60_000);
  renderHook(() => useRefreshInView(refresh, "changed"));
  expect(reads).toEqual([false]);
  advance(IN_VIEW_REFRESH_MS);
  expect(reads).toEqual([false, false]);
  visibility = "hidden";
  advance(IN_VIEW_REFRESH_MS * 3);
  expect(reads).toHaveLength(2);
});

test("coming back to the tab reads once, though the browser says it twice", () => {
  renderHook(() => useRefreshInView(refresh, "changed"));
  visibility = "hidden";
  advance(60_000);
  comeBack();
  expect(reads).toHaveLength(1);
  visibility = "visible";
  comeBack();
  expect(reads).toHaveLength(2);
  advance(IN_VIEW_GAP_MS);
  comeBack();
  expect(reads).toHaveLength(3);
});

test("a change in this tab reads at once, right after another read", () => {
  const { unmount } = renderHook(() => useRefreshInView(refresh, "changed"));
  window.dispatchEvent(new Event("changed"));
  expect(reads).toEqual([false, true]);
  unmount();
  window.dispatchEvent(new Event("changed"));
  advance(IN_VIEW_REFRESH_MS);
  comeBack();
  expect(reads).toHaveLength(2);
});
