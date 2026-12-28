/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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

  // NOTE: fazer-ai/projects#1300. After a choice in the menu the new page draws its tabs, focuses the
  // current one, and only then finds they do not fit: a browser leaves the focus on the hidden tab
  // until the next frame, and then on the document.
  test("a focused tab that gets hidden hands the focus to the menu's button, and the button hands it back", async () => {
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
    const proto = HTMLElement.prototype;
    const { focus } = proto;
    const own = (key: string) => Object.getOwnPropertyDescriptor(proto, key);
    const saved = ["scrollWidth", "clientWidth", "checkVisibility"].map(
      (key) => [key, own(key)] as const,
    );
    let room = 1000;
    // NOTE: happy-dom reads no stylesheet: what the classes hide is told here.
    const drawn = (el: Element) => !el.closest(".hidden, .sm\\:hidden");
    const stub = (key: string, descriptor: PropertyDescriptor) =>
      Object.defineProperty(proto, key, { configurable: true, ...descriptor });
    stub("scrollWidth", { get: () => 400 });
    stub("clientWidth", { get: () => room });
    stub("checkVisibility", {
      value(this: HTMLElement) {
        return drawn(this);
      },
    });
    proto.focus = function (this: HTMLElement) {
      if (drawn(this)) focus.call(this);
    };
    try {
      render(
        <MemoryRouter
          initialEntries={[
            { pathname: "/today", state: { focusScopeMenu: true } },
          ]}
        >
          <ScopeTabs tabs={TABS} current="today" />
        </MemoryRouter>,
      );
      expect(document.activeElement?.getAttribute("aria-current")).toBe("page");
      room = 300;
      act(() => {
        for (const callback of callbacks) callback([]);
      });
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: /Today \(3\)/ }),
      );
      // NOTE: and back: the button, hidden with the focus on it, hands it to the current tab.
      room = 1000;
      act(() => {
        for (const callback of callbacks) callback([]);
      });
      expect(document.activeElement?.getAttribute("aria-current")).toBe("page");

      // NOTE: the current scope chosen again in the menu, with nothing asking for the focus before.
      cleanup();
      callbacks.length = 0;
      room = 300;
      render(
        <MemoryRouter initialEntries={["/today"]}>
          <ScopeTabs tabs={TABS} current="today" />
        </MemoryRouter>,
      );
      const button = screen.getByRole("button", { name: /Today \(3\)/ });
      fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
      fireEvent.click(screen.getByRole("menuitem", { name: /Today/ }));
      room = 1000;
      act(() => {
        for (const callback of callbacks) callback([]);
      });
      await waitFor(() =>
        expect(document.activeElement?.getAttribute("aria-current")).toBe(
          "page",
        ),
      );
      expect(document.activeElement?.closest("nav")).not.toBeNull();

      // NOTE: the tabs fit again while the menu is open. Twice by a choice, as the second changes no state.
      for (const leave of ["choice", "choice", "Escape"]) {
        room = 300;
        act(() => {
          for (const callback of callbacks) callback([]);
        });
        const again = screen.getByRole("button", { name: /Today \(3\)/ });
        fireEvent.pointerDown(again, { button: 0, ctrlKey: false });
        room = 1000;
        act(() => {
          for (const callback of callbacks) callback([]);
        });
        // NOTE: fazer-ai/projects#1568. The open menu is placed against its button, which stays.
        expect(drawn(again)).toBe(true);
        expect(
          document.querySelector("nav a")?.closest(".hidden"),
        ).toBeTruthy();
        const today = screen.getByRole("menuitem", { name: /Today/ });
        if (leave === "choice") fireEvent.click(today);
        else fireEvent.keyDown(today, { key: "Escape" });
        // NOTE: until the menu is gone, its closing animation included.
        expect(drawn(again)).toBe(true);
        await waitFor(() =>
          expect(
            document.activeElement
              ?.closest("nav")
              ?.contains(document.activeElement),
          ).toBe(true),
        );
        await waitFor(() =>
          expect(document.activeElement?.getAttribute("aria-current")).toBe(
            "page",
          ),
        );
        expect(drawn(again)).toBe(false);
      }
      // NOTE: where the tabs still do not fit, the button takes the focus back.
      room = 300;
      act(() => {
        for (const callback of callbacks) callback([]);
      });
      const kept = screen.getByRole("button", { name: /Today \(3\)/ });
      fireEvent.pointerDown(kept, { button: 0, ctrlKey: false });
      fireEvent.keyDown(screen.getByRole("menuitem", { name: /Today/ }), {
        key: "Escape",
      });
      await waitFor(() => expect(document.activeElement).toBe(kept));
      expect(drawn(kept)).toBe(true);
    } finally {
      proto.focus = focus;
      globalThis.ResizeObserver = ambient;
      for (const [key, original] of saved) {
        if (original) Object.defineProperty(proto, key, original);
        else delete (proto as unknown as Record<string, unknown>)[key];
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
