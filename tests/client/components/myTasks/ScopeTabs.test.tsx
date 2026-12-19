/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CalendarCheck2, ListChecks } from "lucide-react";
import { MemoryRouter } from "react-router";
import {
  ScopeSwitch,
  type ScopeTab,
  ScopeTabs,
} from "@/client/components/myTasks/ScopeSwitch";

// NOTE: fazer-ai/projects#1253 (verifier on #1280). The scopes of My tasks, Reviews and a person's
// page were the one group of tabs left with text only: on a phone the button showed its label and
// arrow, and the menu its labels and the check of the current one.

const TABS: ScopeTab[] = [
  {
    key: "all",
    to: "/all",
    icon: ListChecks,
    short: "All",
    full: "All my tasks",
  },
  {
    key: "today",
    to: "/today",
    icon: CalendarCheck2,
    short: "Today",
    full: "Today",
    count: 3,
  },
];

function iconsIn(element: Element) {
  return element.querySelectorAll("svg.lucide").length;
}

describe("ScopeTabs", () => {
  afterEach(() => {
    cleanup();
  });

  test("every tab, the phone's button and every option of its menu show the scope's icon", () => {
    render(
      <MemoryRouter>
        <ScopeTabs tabs={TABS} current="today" />
      </MemoryRouter>,
    );
    const tabs = screen
      .getAllByRole("link")
      .filter((link) => link.closest(".max-sm\\:hidden"));
    expect(tabs).toHaveLength(2);
    for (const tab of tabs) expect(iconsIn(tab)).toBe(1);
    // NOTE: the current scope's icon, then the arrow.
    const button = screen.getByRole("button", { name: /Today \(3\)/ });
    expect(iconsIn(button)).toBe(2);
    expect(
      button.querySelector(
        "svg.lucide-calendar-check-2, svg.lucide-calendar-check2",
      ),
    ).not.toBeNull();
    fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
    const options = screen.getAllByRole("menuitem");
    expect(options).toHaveLength(2);
    // NOTE: the current option keeps its check beside its own icon.
    expect(options.map(iconsIn)).toEqual([1, 2]);
  });

  test("My tasks' scopes carry the sidebar's marks", () => {
    render(
      <MemoryRouter>
        <ScopeSwitch scope="all" />
      </MemoryRouter>,
    );
    const tabs = screen
      .getAllByRole("link")
      .filter((link) => link.closest(".max-sm\\:hidden"));
    expect(tabs.map(iconsIn)).toEqual([1, 1, 1]);
  });

  // NOTE: Codex r4 on #1280. On a board's toolbar, which keeps one line, the tabs with their icons
  // pushed Display past the panel's edge at widths above `sm`: where they do not fit what the other
  // controls leave, they are the menu.
  test("tabs too wide for what the toolbar leaves them become the menu, at any width", () => {
    const scrollWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollWidth",
    );
    const clientWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "clientWidth",
    );
    let room = 1000;
    Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
      configurable: true,
      get: () => 400,
    });
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => room,
    });
    try {
      const view = (width: number) => {
        room = width;
        cleanup();
        render(
          <MemoryRouter>
            <div style={{ display: "flex", flexWrap: "nowrap" }}>
              <ScopeTabs tabs={TABS} current="today" />
            </div>
          </MemoryRouter>,
        );
        const button = screen.getByRole("button", { name: /Today \(3\)/ });
        const row = screen
          .getAllByRole("link")[0]
          ?.parentElement?.className.split(/\s+/);
        return { tabs: row ?? [], button: button.className.split(/\s+/) };
      };
      const wide = view(1000);
      expect(wide.tabs).toContain("inline-flex");
      expect(wide.button).toContain("sm:hidden");
      const narrow = view(300);
      expect(narrow.tabs).toContain("hidden");
      expect(narrow.tabs).not.toContain("inline-flex");
      expect(narrow.button).not.toContain("sm:hidden");
    } finally {
      for (const [key, original] of [
        ["scrollWidth", scrollWidth],
        ["clientWidth", clientWidth],
      ] as const) {
        if (original)
          Object.defineProperty(HTMLElement.prototype, key, original);
        else
          delete (HTMLElement.prototype as unknown as Record<string, unknown>)[
            key
          ];
      }
    }
  });

  test("a scope without an icon does not type-check", () => {
    const tab: ScopeTab = {
      key: "x",
      to: "/x",
      // @ts-expect-error the icon is required on every scope (fazer-ai/projects#1253)
      icon: undefined,
      short: "X",
      full: "X",
    };
    // @ts-expect-error the icon is required on every scope (fazer-ai/projects#1253)
    const missing: ScopeTab = { key: "y", to: "/y", short: "Y", full: "Y" };
    expect([tab.key, missing.key]).toEqual(["x", "y"]);
  });
});
