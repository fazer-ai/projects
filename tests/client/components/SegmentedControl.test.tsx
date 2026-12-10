/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, render, screen } from "@testing-library/react";
import { SegmentedControl } from "@/client/components/SegmentedControl";

// NOTE: fazer-ai/projects#98: `fill` makes the group span its container and the segments share the
// width, text centered; without it the group keeps its intrinsic width.

const OPTIONS = [
  { value: "a", label: "Alpha" },
  { value: "b", label: "Beta" },
  { value: "c", label: "Gamma" },
];

function classesOf(element: Element): string[] {
  return (element.getAttribute("class") ?? "").split(/\s+/);
}

describe("SegmentedControl", () => {
  afterEach(() => {
    cleanup();
  });

  test("fill spans the container, shares the width among the segments and still wraps", () => {
    render(
      <SegmentedControl
        aria-label="Pick"
        value="a"
        options={OPTIONS}
        onChange={() => undefined}
        fill
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "Pick" });
    expect(classesOf(group)).toEqual(
      expect.arrayContaining(["flex", "w-full", "flex-wrap"]),
    );
    expect(classesOf(group)).not.toContain("inline-flex");
    for (const radio of screen.getAllByRole("radio")) {
      const segment = radio.closest("label") as HTMLElement;
      expect(classesOf(segment)).toEqual(
        expect.arrayContaining(["flex-1", "justify-center"]),
      );
    }
  });

  test("without fill the group keeps its intrinsic width, labelled or icon-only", () => {
    const { unmount } = render(
      <SegmentedControl
        aria-label="Pick"
        value="a"
        options={OPTIONS}
        onChange={() => undefined}
      />,
    );
    const group = screen.getByRole("radiogroup", { name: "Pick" });
    // NOTE: `w-fit`, not only `inline-flex`, which a flex or grid parent blockifies and stretches
    // (fazer-ai/projects#976; the width itself is measured in layout-tests).
    expect(classesOf(group)).toEqual(
      expect.arrayContaining(["inline-flex", "w-fit"]),
    );
    expect(classesOf(group)).not.toContain("w-full");
    for (const radio of screen.getAllByRole("radio")) {
      expect(classesOf(radio.closest("label") as HTMLElement)).not.toContain(
        "flex-1",
      );
    }
    unmount();
    render(
      <TooltipPrimitive.Provider>
        <SegmentedControl
          aria-label="Layout"
          value="a"
          options={OPTIONS}
          onChange={() => undefined}
          hideLabels
        />
      </TooltipPrimitive.Provider>,
    );
    const icons = screen.getByRole("radiogroup", { name: "Layout" });
    expect(classesOf(icons)).toEqual(
      expect.arrayContaining(["inline-flex", "shrink-0"]),
    );
    expect(classesOf(icons)).not.toContain("w-full");
  });
});
