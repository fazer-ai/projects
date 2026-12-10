/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useLoadOnOpen } from "@/client/hooks/useLoadOnOpen";

afterEach(() => cleanup());

const NEVER = 3_600_000;

function layer(revealLoadingAfterMs = NEVER) {
  return renderHook(
    ({ open, loaded }: { open: boolean; loaded: boolean }) =>
      useLoadOnOpen({ open, loaded, revealLoadingAfterMs }),
    { initialProps: { open: true, loaded: false } },
  );
}

const tick = (ms = 20) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)));

// NOTE: Codex r1 on #247. Being shown is a latch of the opening: it only advances while open, never
// goes back to hidden in the same opening, and is frozen while closing. Derived from the current
// load instead, a retry hid a panel already on screen, and an answer landing during the exit
// animation took `opacity-0` off a panel the user had closed.
describe("useLoadOnOpen", () => {
  test("once shown, a new load in the same opening does not hide it again", () => {
    const { result, rerender } = layer();
    expect(result.current.ready).toBe(false);
    rerender({ open: true, loaded: true });
    expect(result.current.ready).toBe(true);
    rerender({ open: true, loaded: false });
    expect(result.current.ready).toBe(true);
    expect(result.current.contentProps["data-floating-hidden"]).toBeUndefined();
    expect(result.current.revealClassName).not.toContain("opacity-0");
  });

  test("a reload in the same opening does not start the wait for the loading state again", async () => {
    const { result, rerender } = layer(0);
    rerender({ open: true, loaded: true });
    rerender({ open: true, loaded: false });
    await tick();
    expect(result.current.slow).toBe(false);
    expect(result.current.ready).toBe(true);
  });

  test("an answer that lands while it closes does not show a layer that was never shown", () => {
    const { result, rerender } = layer();
    rerender({ open: false, loaded: false });
    rerender({ open: false, loaded: true });
    expect(result.current.ready).toBe(false);
    expect(result.current.contentProps["data-floating-hidden"]).toBe("");
    expect(result.current.revealClassName).toContain("opacity-0");
    expect(result.current.live).toBe(false);
  });

  test("the wait does not run out while it closes", async () => {
    const { result, rerender } = layer(0);
    rerender({ open: false, loaded: false });
    await tick();
    expect(result.current.slow).toBe(false);
    expect(result.current.ready).toBe(false);
  });

  test("closing keeps a shown layer shown, and the next opening starts hidden again", () => {
    const { result, rerender } = layer();
    rerender({ open: true, loaded: true });
    rerender({ open: false, loaded: true });
    expect(result.current.ready).toBe(true);
    expect(result.current.contentProps.inert).toBe(true);
    rerender({ open: true, loaded: false });
    expect(result.current.ready).toBe(false);
  });
});
