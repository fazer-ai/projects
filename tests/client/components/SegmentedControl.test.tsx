/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { Archive, Bell, Inbox } from "lucide-react";
import { useState } from "react";
import {
  IconlessSegmentedControl,
  SegmentedControl,
} from "@/client/components/SegmentedControl";

const OPTIONS = [
  { value: "all", label: "All", icon: Inbox, count: 19 },
  { value: "unread", label: "Unread", icon: Bell, count: 4 },
  { value: "archived", label: "Archived", icon: Archive, count: 2 },
];

// NOTE: happy-dom has no layout, so the widths the control compares are stubbed: an element's
// natural width is 100px per piece of text it shows (a visible label or a count), and the room the
// control is given is `room`. With the options above the full pill shows 6 pieces (600px) and the
// condensed one 4 (the chosen label and three counts, 400px). The real widths are the layout
// check's (layout-tests/layout.test.ts).
let room = 1000;
const scrollWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollWidth",
);
const clientWidth = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientWidth",
);
beforeEach(() => {
  room = 1000;
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      const shown = [...this.querySelectorAll("span")].filter(
        (span) =>
          !span.classList.contains("sr-only") && !span.querySelector("span"),
      );
      return shown.length * 100;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => room,
  });
});
afterEach(() => {
  cleanup();
  // NOTE: happy-dom defines both on Element.prototype, so there is usually no own descriptor to
  // put back: the stub is deleted, or it would leak into every later test of the process.
  for (const [key, original] of [
    ["scrollWidth", scrollWidth],
    ["clientWidth", clientWidth],
  ] as const) {
    if (original) Object.defineProperty(HTMLElement.prototype, key, original);
    else
      delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key];
  }
});

function renderControl(onChange: (value: string) => void = () => {}) {
  return render(
    <SegmentedControl
      aria-label="Show"
      value="all"
      options={OPTIONS}
      onChange={onChange}
    />,
    { wrapper: TooltipPrimitive.Provider },
  );
}

describe("SegmentedControl", () => {
  test("where every option fits, each shows its name and count, and is a radio named by it", () => {
    renderControl();
    const group = screen.getByRole("radiogroup", { name: "Show" });
    expect(within(group).getAllByRole("radio")).toHaveLength(3);
    for (const name of ["All", "Unread", "Archived"]) {
      const label = within(group)
        .getByRole("radio", { name: new RegExp(`^${name}`) })
        .closest("label");
      expect(label?.querySelector("span.sr-only")).toBeNull();
    }
    expect(group).toHaveTextContent("Unread4");
  });

  // NOTE: the bug this guards is the pill wrapping onto two lines on a phone: the condensed layout
  // keeps every option one tap away, the chosen one whole, the others as icon and count.
  test("where the names do not fit, only the chosen option keeps its name on screen, and every radio keeps its name", () => {
    room = 450;
    renderControl();
    const group = screen.getByRole("radiogroup", { name: "Show" });
    const nameOf = (name: string) =>
      within(group)
        .getByRole("radio", { name: new RegExp(`^${name}`) })
        .closest("label")
        ?.querySelector("span:not(.text-xs)");
    expect(nameOf("All")?.classList.contains("sr-only")).toBe(false);
    expect(nameOf("Unread")?.classList.contains("sr-only")).toBe(true);
    expect(nameOf("Archived")?.classList.contains("sr-only")).toBe(true);
    expect(group).toHaveTextContent("4");
  });

  // NOTE: fazer-ai/projects#1300.
  test("a condensed option says its name in a tooltip, and the chosen one, which shows it, does not", async () => {
    room = 450;
    renderControl();
    const radio = (name: RegExp) => screen.getByRole("radio", { name });
    act(() => radio(/^All/).focus());
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => radio(/^Unread/).focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Unread");
  });

  test("a condensed choice keeps the same radio, and the focus on it", () => {
    room = 450;
    function Chosen() {
      const [value, setValue] = useState("all");
      return (
        <SegmentedControl
          aria-label="Show"
          value={value}
          options={OPTIONS}
          onChange={setValue}
        />
      );
    }
    render(<Chosen />, { wrapper: TooltipPrimitive.Provider });
    const unread = screen.getByRole("radio", { name: /^Unread/ });
    act(() => unread.focus());
    fireEvent.click(unread);
    expect(unread).toBeChecked();
    expect(unread.isConnected).toBe(true);
    expect(unread).toHaveFocus();
  });

  test("where even that does not fit, a button shows the chosen option and opens the others as a menu with a check on the chosen one", () => {
    room = 300;
    const picked: string[] = [];
    renderControl((value) => picked.push(value));
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(document.querySelector("select")).toBeNull();
    // NOTE: the group's name and the chosen value: "Show" alone left a screen reader without the
    // current value until the menu opened.
    const trigger = screen.getByRole("button", { name: "Show All 19" });
    expect(trigger).toHaveTextContent("All19");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const items = screen.getAllByRole("menuitemradio");
    expect(items.map((item) => item.textContent)).toEqual([
      "All19",
      "Unread4",
      "Archived2",
    ]);
    expect(items[0]).toHaveAttribute("aria-checked", "true");
    // NOTE: the menu opens on the popover layer: on the dropdown one, a control inside the board's
    // Display popover had its menu painted under the popover it opened from.
    const menu = screen.getByRole("menu").className.split(/\s+/);
    expect(menu).toContain("z-(--z-popover)");
    expect(menu).not.toContain("z-(--z-dropdown)");
    expect(menu).toContain("overflow-y-auto");
    expect(menu).toContain(
      "max-h-(--radix-dropdown-menu-content-available-height)",
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Archived/ }));
    expect(picked).toEqual(["archived"]);
    // NOTE: the option already chosen is no change, as with a checked radio.
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(screen.getByRole("menuitemradio", { name: /All/ }));
    expect(picked).toEqual(["archived"]);
  });

  test("a group without icons has no condensed layout: it goes from the full pill to the menu", () => {
    room = 250;
    render(
      <IconlessSegmentedControl
        reason="page sizes, the number is the label"
        aria-label="Per page"
        value="25"
        options={[
          { value: "10", label: "10" },
          { value: "25", label: "25" },
          { value: "50", label: "50" },
        ]}
        onChange={() => {}}
      />,
    );
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Per page 25" }),
    ).toHaveTextContent("25");
  });

  // NOTE: a selection that changes the layout (a longer name no longer fits condensed) replaced
  // the focused radio with the menu button and left focus on the document.
  test("when the layout changes under the focused control, focus moves to the control that replaced it", () => {
    // NOTE: happy-dom has no ResizeObserver; the control re-measures on one, so a stand-in that
    // fires on demand plays the browser's part.
    const callbacks: (() => void)[] = [];
    const ambient = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const view = render(
        <SegmentedControl
          aria-label="Show"
          value="all"
          options={OPTIONS}
          onChange={() => {}}
        />,
        { wrapper: TooltipPrimitive.Provider },
      );
      room = 450;
      act(() => {
        for (const callback of callbacks) callback();
      });
      screen.getByRole("radio", { name: /^All/ }).focus();
      room = 300;
      view.rerender(
        <SegmentedControl
          aria-label="Show"
          value="unread"
          options={OPTIONS}
          onChange={() => {}}
        />,
      );
      act(() => {
        for (const callback of callbacks) callback();
      });
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Show Unread 4" }),
      );
    } finally {
      globalThis.ResizeObserver = ambient;
    }
  });

  // NOTE: a menu choice short enough for the condensed layout removed the menu with focus on one
  // of its items, which lives in a portal outside the control, and focus fell to the document.
  test("when a menu choice lets the condensed layout fit again, focus moves to the chosen radio", () => {
    // NOTE: called with no entries, which Radix's own observer on the open menu reads as nothing to
    // measure.
    const callbacks: ((entries: unknown[]) => void)[] = [];
    const ambient = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: (entries: unknown[]) => void) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      room = 300;
      const view = render(
        <SegmentedControl
          aria-label="Show"
          value="all"
          options={OPTIONS}
          onChange={() => {}}
        />,
        { wrapper: TooltipPrimitive.Provider },
      );
      fireEvent.pointerDown(
        screen.getByRole("button", { name: "Show All 19" }),
        { button: 0, ctrlKey: false },
      );
      screen.getByRole("menuitemradio", { name: /Unread/ }).focus();
      room = 450;
      view.rerender(
        <SegmentedControl
          aria-label="Show"
          value="unread"
          options={OPTIONS}
          onChange={() => {}}
        />,
      );
      act(() => {
        for (const callback of callbacks) callback([]);
      });
      expect(screen.queryByRole("menuitemradio")).toBeNull();
      expect(document.activeElement).toBe(
        screen.getByRole("radio", { name: /^Unread/ }),
      );
    } finally {
      globalThis.ResizeObserver = ambient;
    }
  });

  test("without fill the box sizes to its pill instead of taking the whole row", () => {
    const view = renderControl();
    const box = view.container.firstElementChild as HTMLElement;
    expect(box.className.split(/\s+/)).not.toContain("w-full");
    view.rerender(
      <SegmentedControl
        value="all"
        options={OPTIONS}
        onChange={() => {}}
        fill
      />,
    );
    expect(box.className.split(/\s+/)).toContain("w-full");
  });

  test("with fill the group spans its parent and the options share it", () => {
    render(
      <SegmentedControl
        value="all"
        options={OPTIONS}
        onChange={() => {}}
        fill
      />,
    );
    const classes = screen.getByRole("radiogroup").className.split(/\s+/);
    expect(classes).toContain("min-w-full");
    for (const radio of screen.getAllByRole("radio")) {
      expect(radio.closest("label")?.className.split(/\s+/)).toContain(
        "flex-1",
      );
    }
  });
});

// NOTE: the rule is a type, so its test is the type-check: each line below must fail to compile,
// and `@ts-expect-error` fails the check the day one of them compiles.
export function typeRules() {
  return [
    <SegmentedControl
      key="missing"
      value="a"
      // @ts-expect-error an option without its icon
      options={[{ value: "a", label: "A" }]}
      onChange={() => {}}
    />,
    <IconlessSegmentedControl
      key="mixed"
      reason="sizes"
      value="a"
      // @ts-expect-error an iconless group with an icon in it
      options={[{ value: "a", label: "A", icon: Inbox }]}
      onChange={() => {}}
    />,
    // @ts-expect-error an iconless group without its reason
    <IconlessSegmentedControl
      key="reason"
      value="a"
      options={[{ value: "a", label: "A" }]}
      onChange={() => {}}
    />,
  ];
}

// NOTE: fazer-ai/projects#81, the board's list/Kanban toggle. A row of icons is already the narrowest
// the control gets: it stays a radio group of icons, each named by its label and showing it as a
// tooltip, however little room it has.
test("icon-only segments stay a row of icons named by their labels, with no room at all", () => {
  room = 10;
  render(
    <TooltipPrimitive.Provider>
      <SegmentedControl
        aria-label="Layout"
        value="all"
        options={OPTIONS}
        onChange={() => {}}
        hideLabels
      />
    </TooltipPrimitive.Provider>,
  );
  const group = screen.getByRole("radiogroup", { name: "Layout" });
  expect(within(group).getAllByRole("radio")).toHaveLength(3);
  expect(screen.queryByRole("button")).toBeNull();
  for (const name of ["All", "Unread", "Archived"])
    expect(
      within(group)
        .getByRole("radio", { name })
        .closest("label")
        ?.querySelector("span")
        ?.classList.contains("sr-only"),
    ).toBe(true);
});
