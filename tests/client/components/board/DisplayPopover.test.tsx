/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { BoardQuery } from "@/client/lib/taskBoard";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());

const { PROJECT_BOARD_DEFAULTS } = await import("@/client/lib/taskBoard");

const { DisplayPopover } = await import(
  "@/client/components/board/DisplayPopover"
);

// NOTE: fazer-ai/projects#98: inside the Display popover every segmented control spans the
// popover's width (grouping, sort, "By" under Recent, direction), segments sharing it.

function classesOf(element: Element): string[] {
  return (element.getAttribute("class") ?? "").split(/\s+/);
}

function open(query: Partial<BoardQuery>) {
  render(
    <TooltipPrimitive.Provider>
      <DisplayPopover
        query={{ ...PROJECT_BOARD_DEFAULTS, text: "", scale: "day", ...query }}
        defaults={PROJECT_BOARD_DEFAULTS}
        group={null}
        kanban={false}
        modified={false}
        onChange={() => undefined}
        onSaveView={() => undefined}
      />
    </TooltipPrimitive.Provider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /display/i }));
  return screen.getAllByRole("radiogroup");
}

describe("DisplayPopover", () => {
  afterEach(() => {
    cleanup();
  });

  // NOTE: with Group by narrowed to a menu and Sort still radios, opening the popover focused Sort's
  // checked radio and skipped the first control.
  test("opening focuses the first control, even when it became a menu and the next one did not", () => {
    const widths = ["clientWidth", "scrollWidth"] as const;
    const originals = widths.map((key) =>
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, key),
    );
    const isGroupBy = (element: HTMLElement) => {
      const id = element
        .querySelector("[aria-labelledby]")
        ?.getAttribute("aria-labelledby")
        ?.split(" ")[0];
      return !!id && document.getElementById(id)?.textContent === "Group by";
    };
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return isGroupBy(this) ? 1 : 100_000;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get: () => 100,
    });
    try {
      render(
        <TooltipPrimitive.Provider>
          <DisplayPopover
            query={{ ...PROJECT_BOARD_DEFAULTS, text: "", scale: "day" }}
            defaults={PROJECT_BOARD_DEFAULTS}
            group={null}
            kanban={false}
            modified={false}
            onChange={() => undefined}
            onSaveView={() => undefined}
          />
        </TooltipPrimitive.Provider>,
      );
      fireEvent.click(screen.getByRole("button", { name: /display/i }));
      const groupBy = screen.getByRole("button", { name: /^Group by/ });
      expect(groupBy).toHaveAttribute("aria-haspopup", "menu");
      expect(screen.getAllByRole("radiogroup").length).toBeGreaterThan(0);
      expect(document.activeElement).toBe(groupBy);
    } finally {
      widths.forEach((key, index) => {
        const original = originals[index];
        if (original)
          Object.defineProperty(HTMLElement.prototype, key, original);
        else
          delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
            key
          ];
      });
    }
  });

  test("every segmented control spans the popover, including Recent's By and the direction", () => {
    const groups = open({ sort: "created", dir: "desc" });
    // NOTE: grouping, sort, By (Recent) and direction.
    expect(groups).toHaveLength(4);
    // NOTE: fazer-ai/projects#1253. The control is a box as wide as its parent, the pill in it at
    // least as wide as the box, so a pill that fits fills the popover.
    for (const group of groups) {
      expect(classesOf(group.parentElement as HTMLElement)).toContain("w-full");
      expect(classesOf(group)).toContain("min-w-full");
    }
  });

  // NOTE: The verifier on #100: "By" beside its label started 27 to 30 px in. Its label now sits on a
  // line of its own above it, a smaller sub-label of Sort, and the control runs edge to edge.
  test("Recent's By sits under its own sub-label, with nothing beside it on its line", () => {
    open({ sort: "created", dir: "desc" });
    const by = screen.getByRole("radiogroup", { name: "By" });
    expect(classesOf(by)).toContain("min-w-full");
    expect(classesOf(by)).not.toContain("flex-1");
    const row = by.parentElement?.parentElement as HTMLElement;
    expect(classesOf(row)).toContain("flex-col");
    const label = document.getElementById(
      by.getAttribute("aria-labelledby") ?? "",
    ) as HTMLElement;
    expect(label.parentElement).toBe(row);
    expect(label.textContent).toBe("By");
    expect(classesOf(label)).toContain("text-2xs");
  });

  test("with the manual sort there is no direction, and the two left span the popover too", () => {
    const groups = open({ sort: "manual" });
    expect(groups).toHaveLength(2);
    for (const group of groups)
      expect(classesOf(group)).toContain("min-w-full");
  });
});
