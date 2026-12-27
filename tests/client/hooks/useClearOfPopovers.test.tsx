/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { ToastProvider, useToast } from "@/client/components/Toast";
import { type Box, raiseOver } from "@/client/hooks/useClearOfPopovers";

// NOTE: fazer-ai/projects#1488. happy-dom lays nothing out: the boxes' places are given here, and
// layout-tests/layout.test.ts holds the real ones.
const LIST = { height: 100, left: 880, right: 1280 };
const box = (top: number, bottom: number, left = 760, right = 1050): Box => ({
  top,
  bottom,
  left,
  right,
});

describe("raiseOver", () => {
  test("stays in the corner when no box reaches it", () => {
    expect(raiseOver(LIST, [], 800)).toBe(0);
    expect(raiseOver(LIST, [box(400, 708)], 800)).toBe(0);
    expect(raiseOver(LIST, [box(400, 780, 100, 880)], 800)).toBe(0);
    expect(raiseOver(LIST, [box(400, 780, 1280, 1300)], 800)).toBe(0);
  });

  test("goes right above the box in its way", () => {
    expect(raiseOver(LIST, [box(485, 779)], 800)).toBe(315);
    expect(raiseOver(LIST, [box(485, 709)], 800)).toBe(315);
  });

  test("goes above the next one when that place is taken, whatever the order", () => {
    const low = box(600, 780);
    const high = box(450, 560);
    expect(raiseOver(LIST, [low, high], 800)).toBe(350);
    expect(raiseOver(LIST, [high, low], 800)).toBe(350);
  });

  test("stays in the corner when there is no room above", () => {
    expect(raiseOver(LIST, [box(99, 780)], 800)).toBe(0);
    expect(raiseOver(LIST, [box(100, 780)], 800)).toBe(700);
  });
});

describe("the toasts over an open popover", () => {
  const originals = {
    height: Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    ),
  };
  const poppers: HTMLElement[] = [];
  afterEach(() => {
    cleanup();
    for (const popper of poppers.splice(0)) popper.remove();
    if (originals.height)
      Object.defineProperty(
        HTMLElement.prototype,
        "offsetHeight",
        originals.height,
      );
  });

  function popper(place: { top: number }, tooltip = false) {
    const element = document.createElement("div");
    element.setAttribute("data-radix-popper-content-wrapper", "");
    if (tooltip) element.innerHTML = '<span role="tooltip">x</span>';
    element.getBoundingClientRect = () =>
      box(place.top, window.innerHeight - 20) as DOMRect;
    document.body.append(element);
    poppers.push(element);
    return element;
  }

  function Raise() {
    const { showToast } = useToast();
    return (
      <button type="button" onClick={() => showToast("Not created", "error")}>
        raise
      </button>
    );
  }

  const settle = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

  async function show() {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => LIST.height,
    });
    render(
      <ToastProvider>
        <Raise />
      </ToastProvider>,
    );
    const list = document.querySelector("[data-toast-viewport]") as HTMLElement;
    list.getBoundingClientRect = () =>
      box(0, 0, LIST.left, LIST.right) as DOMRect;
    act(() => screen.getByRole("button", { name: "raise" }).click());
    await settle();
    return list;
  }

  test("moves up when the popover opens, follows it, and comes back when it closes", async () => {
    const list = await show();
    expect(list.style.bottom).toBe("");
    const place = { top: 400 };
    const element = popper(place);
    await settle();
    expect(list.style.bottom).toBe(`${window.innerHeight - 400}px`);
    place.top = 300;
    element.style.transform = "translate(0px, 300px)";
    await settle();
    expect(list.style.bottom).toBe(`${window.innerHeight - 300}px`);
    element.remove();
    await settle();
    expect(list.style.bottom).toBe("");
  });

  test("a toast raised over an open popover starts above it, and a tooltip moves nothing", async () => {
    popper({ top: 400 });
    popper({ top: 200 }, true);
    const list = await show();
    expect(list.style.bottom).toBe(`${window.innerHeight - 400}px`);
  });
});
