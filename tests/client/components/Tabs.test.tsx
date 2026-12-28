/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FileText, History, Inbox, Paperclip } from "lucide-react";
import { IconlessTabs, type TabItem, Tabs } from "@/client/components/Tabs";

const ITEMS: TabItem[] = [
  { key: "first", label: "First", icon: FileText },
  { key: "second", label: "Second", icon: History },
  { key: "third", label: "Third", badge: 3, icon: Paperclip },
];

function renderTabs(
  value: string,
  onChange: (key: string) => void = () => undefined,
) {
  return render(
    <Tabs
      items={ITEMS}
      value={value}
      onChange={onChange}
      aria-label="Sections"
    />,
  );
}

describe("Tabs", () => {
  afterEach(() => {
    cleanup();
  });

  test("exposes the tablist and marks the selected tab", () => {
    renderTabs("second");

    expect(screen.getByRole("tablist")).toHaveAttribute(
      "aria-label",
      "Sections",
    );
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent(
      "Second",
    );
  });

  test("only the selected tab is tabbable (roving focus)", () => {
    renderTabs("second");

    const [first, second, third] = screen.getAllByRole("tab");
    expect(first).toHaveAttribute("tabindex", "-1");
    expect(second).toHaveAttribute("tabindex", "0");
    expect(third).toHaveAttribute("tabindex", "-1");
  });

  // Without a fallback every tab would be tabIndex={-1} and the keyboard could
  // never enter the tablist to pick a valid one.
  test("keeps a tab stop when the value matches no item", () => {
    renderTabs("gone");

    const tabs = screen.getAllByRole("tab");
    expect(tabs.filter((t) => t.getAttribute("tabindex") === "0")).toHaveLength(
      1,
    );
    expect(tabs[0]).toHaveAttribute("tabindex", "0");
    // The fallback is about focus only: nothing is actually selected.
    expect(screen.queryByRole("tab", { selected: true })).toBeNull();
  });

  test("clicking a tab reports it", () => {
    const seen: string[] = [];
    renderTabs("first", (key) => seen.push(key));

    fireEvent.click(screen.getByRole("tab", { name: /Second/ }));

    expect(seen).toEqual(["second"]);
  });

  test("arrow keys move the selection and wrap around", () => {
    const seen: string[] = [];
    renderTabs("first", (key) => seen.push(key));
    const tabs = screen.getAllByRole("tab");

    fireEvent.keyDown(tabs[0] as HTMLElement, { key: "ArrowRight" });
    expect(seen).toEqual(["second"]);

    // Left from the first tab wraps to the last one, per the ARIA tabs pattern.
    fireEvent.keyDown(tabs[0] as HTMLElement, { key: "ArrowLeft" });
    expect(seen).toEqual(["second", "third"]);
  });

  test("other keys are left alone", () => {
    const seen: string[] = [];
    renderTabs("first", (key) => seen.push(key));

    fireEvent.keyDown(screen.getAllByRole("tab")[0] as HTMLElement, {
      key: "ArrowDown",
    });

    expect(seen).toEqual([]);
  });

  test("wires the panel to the selected tab", () => {
    render(
      <Tabs items={ITEMS} value="second" onChange={() => undefined}>
        <p>Second panel</p>
      </Tabs>,
    );

    const panel = screen.getByRole("tabpanel");
    const selected = screen.getByRole("tab", { selected: true });
    expect(panel).toHaveTextContent("Second panel");
    expect(panel).toHaveAccessibleName("Second");
    expect(selected).toHaveAttribute("aria-controls", panel.id);
    // Focusable, so a panel holding nothing focusable is still reachable.
    expect(panel).toHaveAttribute("tabindex", "0");
  });

  // Only the selected panel is in the DOM, so an aria-controls on every tab
  // would leave every unselected one pointing at an element that isn't there.
  test("only the selected tab claims the panel", () => {
    render(
      <Tabs items={ITEMS} value="second" onChange={() => undefined}>
        <p>Second panel</p>
      </Tabs>,
    );

    const unselected = screen
      .getAllByRole("tab")
      .filter((tab) => tab.getAttribute("aria-selected") !== "true");
    expect(unselected).toHaveLength(2);
    for (const tab of unselected) {
      expect(tab).not.toHaveAttribute("aria-controls");
    }
  });

  // `key` is arbitrary caller text and an id cannot hold whitespace: built from
  // the key, "in progress" would make aria-labelledby parse as two id references
  // and resolve to neither.
  test("a key with whitespace still names the panel", () => {
    render(
      <Tabs
        items={[
          { key: "in progress", label: "In progress", icon: History },
          { key: "done", label: "Done", icon: FileText },
        ]}
        value="in progress"
        onChange={() => undefined}
      >
        <p>Panel body</p>
      </Tabs>,
    );

    const panel = screen.getByRole("tabpanel");
    expect(panel).toHaveAccessibleName("In progress");
    expect(panel.id).not.toContain(" ");
    expect(screen.getByRole("tab", { selected: true }).id).not.toContain(" ");
  });

  // An unowned tabpanel would be a focusable region with no accessible name and
  // no tab pointing at it. The content is the caller's, so it stays on screen.
  test("content stays but stops being a panel when nothing owns it", () => {
    const { rerender } = render(
      <Tabs items={ITEMS} value="second" onChange={() => undefined}>
        <p>Panel body</p>
      </Tabs>,
    );
    expect(screen.getByRole("tabpanel")).toBeInTheDocument();

    rerender(
      <Tabs items={ITEMS} value="gone" onChange={() => undefined}>
        <p>Panel body</p>
      </Tabs>,
    );

    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
    expect(screen.getByText("Panel body")).toBeInTheDocument();
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).not.toHaveAttribute("aria-controls");
    }
  });

  test("a bare tablist renders no panel and no dangling reference", () => {
    renderTabs("second");

    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
    for (const tab of screen.getAllByRole("tab")) {
      expect(tab).not.toHaveAttribute("aria-controls");
    }
  });

  test("renders a badge only when it is greater than zero", () => {
    const { rerender } = renderTabs("first");
    expect(screen.getByRole("tab", { name: /Third/ })).toHaveTextContent("3");

    rerender(
      <Tabs
        items={[{ key: "third", label: "Third", badge: 0, icon: Paperclip }]}
        value="third"
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole("tab", { name: /Third/ })).not.toHaveTextContent(
      "0",
    );
  });

  // NOTE: happy-dom has no layout, so the row's geometry is set by hand: 100px of row over 400px of
  // tabs, each tab 100px wide at 100px steps.
  function layOut(list: HTMLElement) {
    Object.defineProperty(list, "clientWidth", {
      configurable: true,
      value: 100,
    });
    Object.defineProperty(list, "scrollWidth", {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(list, "offsetLeft", { configurable: true, value: 0 });
    screen.getAllByRole("tab").forEach((tab, index) => {
      Object.defineProperty(tab, "offsetLeft", {
        configurable: true,
        value: index * 100,
      });
      Object.defineProperty(tab, "offsetWidth", {
        configurable: true,
        value: 100,
      });
    });
  }

  const FOUR: TabItem[] = [
    ...ITEMS,
    { key: "fourth", label: "Fourth", icon: Inbox },
  ];

  // NOTE: a row that scrolls sideways hid its tabs with nothing to say so: the edge with tabs past
  // it fades out, and only that edge.
  test("the edge that hides tabs fades, and only while it hides them", () => {
    render(<Tabs items={FOUR} value="first" onChange={() => undefined} />);
    const list = screen.getByRole("tablist");
    layOut(list);
    const mask = () => list.style.maskImage;

    list.scrollLeft = 0;
    fireEvent.scroll(list);
    expect(mask()).toContain("calc(100% - 24px), transparent 100%");
    expect(mask()).not.toContain("transparent 0");

    list.scrollLeft = 150;
    fireEvent.scroll(list);
    expect(mask()).toContain("transparent 0");
    expect(mask()).toContain("transparent 100%");

    list.scrollLeft = 300;
    fireEvent.scroll(list);
    expect(mask()).toContain("transparent 0");
    expect(mask()).not.toContain("transparent 100%");

    Object.defineProperty(list, "scrollWidth", {
      configurable: true,
      value: 100,
    });
    list.scrollLeft = 0;
    fireEvent.scroll(list);
    expect(mask()).toBe("");
  });

  test("a tab selected past the edge is scrolled into the row, by the row", () => {
    const { rerender } = render(
      <Tabs items={FOUR} value="first" onChange={() => undefined} />,
    );
    const list = screen.getByRole("tablist");
    layOut(list);
    list.scrollLeft = 0;

    rerender(<Tabs items={FOUR} value="fourth" onChange={() => undefined} />);
    expect(list.scrollLeft).toBe(276);

    rerender(<Tabs items={FOUR} value="second" onChange={() => undefined} />);
    expect(list.scrollLeft).toBe(76);
  });

  // NOTE: fazer-ai/projects#1300. An edge with tabs past it fades 24px of the row.
  test("the chosen tab stops short of an edge that fades, on both sides", () => {
    const { rerender } = render(
      <Tabs items={FOUR} value="first" onChange={() => undefined} />,
    );
    const list = screen.getByRole("tablist");
    layOut(list);
    Object.defineProperty(list, "clientWidth", {
      configurable: true,
      value: 250,
    });
    list.scrollLeft = 0;

    rerender(<Tabs items={FOUR} value="third" onChange={() => undefined} />);
    expect(list.scrollLeft).toBe(74);
    list.scrollLeft = 150;
    rerender(<Tabs items={FOUR} value="second" onChange={() => undefined} />);
    expect(list.scrollLeft).toBe(76);
    rerender(<Tabs items={FOUR} value="first" onChange={() => undefined} />);
    expect(list.scrollLeft).toBe(0);
    rerender(<Tabs items={FOUR} value="fourth" onChange={() => undefined} />);
    expect(list.scrollLeft).toBe(150);
  });

  test("a chosen tab wider than the row shows its start", () => {
    const { rerender } = render(
      <Tabs items={FOUR} value="first" onChange={() => undefined} />,
    );
    const list = screen.getByRole("tablist");
    layOut(list);
    list.scrollLeft = 0;
    rerender(<Tabs items={FOUR} value="third" onChange={() => undefined} />);
    expect(list.scrollLeft).toBe(176);
  });

  test("a tablist without icons names its reason and renders as tabs", () => {
    render(
      <IconlessTabs
        reason="years, the number is the label"
        items={[
          { key: "2025", label: "2025" },
          { key: "2026", label: "2026" },
        ]}
        value="2026"
        onChange={() => undefined}
      />,
    );
    expect(screen.getByRole("tab", { selected: true })).toHaveTextContent(
      "2026",
    );
    expect(document.querySelector("svg")).toBeNull();
  });
});

// NOTE: the rule is a type, so its test is the type-check: each line below must fail to compile,
// and `@ts-expect-error` fails the check the day one of them compiles.
export function typeRules() {
  return [
    <Tabs
      key="missing"
      // @ts-expect-error a tab without its icon
      items={[{ key: "a", label: "A" }]}
      value="a"
      onChange={() => undefined}
    />,
    <IconlessTabs
      key="mixed"
      reason="years"
      // @ts-expect-error an iconless tablist with an icon in it
      items={[{ key: "a", label: "A", icon: Inbox }]}
      value="a"
      onChange={() => undefined}
    />,
    // @ts-expect-error an iconless tablist without its reason
    <IconlessTabs
      key="reason"
      items={[{ key: "a", label: "A" }]}
      value="a"
      onChange={() => undefined}
    />,
  ];
}
