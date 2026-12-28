/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { Bell, UserRound } from "lucide-react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import {
  activeSection,
  SECTIONS_WIDE_MIN_REM,
  SectionDetailHeading,
  type SectionGroup,
  SectionsLayout,
  sectionPath,
  sectionsWideAt,
} from "@/client/components/SectionNav";
import { DrawnBehindPanelContext } from "@/client/lib/unsavedGuard";
import { setSectionsWidth } from "@/tests/utils/sections-width";

// NOTE: fazer-ai/projects#1112 (the template's #781), the one navigation of every screen with
// sections (docs/settings-navigation.md).

let restoreWidth = () => {};
afterEach(() => {
  cleanup();
  restoreWidth();
  restoreWidth = () => {};
});

const ONE_GROUP: SectionGroup[] = [
  {
    id: "only",
    label: "Only group",
    items: [
      { to: "/x/a", label: "Alpha", icon: UserRound },
      { to: "/x/b", label: "Beta", icon: Bell },
    ],
  },
];
const TWO_GROUPS: SectionGroup[] = [
  ONE_GROUP[0] as SectionGroup,
  {
    id: "second",
    label: "Second group",
    items: [{ to: "/x/a/deeper", label: "Deeper", icon: Bell }],
  },
];

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

function Screen({ groups }: { groups: SectionGroup[] }) {
  const { pathname } = useLocation();
  return (
    <SectionsLayout
      navLabel="Sections"
      groups={groups}
      atRoot={sectionPath(pathname) === "/x"}
      active={activeSection(groups, pathname)}
      header={({ detail }) => <h1>{detail ? "Detail" : "Root"}</h1>}
    >
      <div>Content</div>
    </SectionsLayout>
  );
}

function FocusScreen({ hides }: { hides?: string }) {
  const { pathname } = useLocation();
  // NOTE: `hides` has no link except while it is open, as Agents and keys for a member.
  const groups = TWO_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter(
      (item) => item.to !== hides || sectionPath(pathname) === hides,
    ),
  }));
  const active = activeSection(groups, pathname);
  return (
    <SectionsLayout
      navLabel="Sections"
      groups={groups}
      atRoot={sectionPath(pathname) === "/x"}
      active={active}
      header={({ detail }) =>
        detail ? (
          <SectionDetailHeading
            backTo="/x"
            backLabel="Back"
            title={active?.label ?? ""}
          />
        ) : (
          <h1 tabIndex={-1} data-sections-title="">
            Root
          </h1>
        )
      }
    >
      <div>Content</div>
    </SectionsLayout>
  );
}

function renderLayout(path: string, groups: SectionGroup[]) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="*"
          element={
            <div data-testid="scroller" style={{ overflowY: "auto" }}>
              <Screen groups={groups} />
              <Where />
            </div>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("SectionNav", () => {
  test("the breakpoint is 48rem of the screen's own width, following the root font size", () => {
    expect(SECTIONS_WIDE_MIN_REM).toBe(48);
    expect(sectionsWideAt(768, 16)).toBe(true);
    expect(sectionsWideAt(767, 16)).toBe(false);
    expect(sectionsWideAt(800, 18)).toBe(false);
    expect(sectionsWideAt(864, 18)).toBe(true);
  });

  test("the active item is the longest route prefix of the address, as the router matched it", () => {
    expect(activeSection(TWO_GROUPS, "/x/a/deeper")?.label).toBe("Deeper");
    expect(activeSection(TWO_GROUPS, "/x/a/other")?.label).toBe("Alpha");
    expect(activeSection(TWO_GROUPS, "/x/B/")?.label).toBe("Beta");
    expect(activeSection(TWO_GROUPS, "/x/%62")?.label).toBe("Beta");
    expect(activeSection(TWO_GROUPS, "/x/ab")).toBeNull();
    expect(sectionPath("/x/%E0%A4%A/")).toBe("/x/%e0%a4%a");
    expect(sectionPath("/")).toBe("/");
  });

  test("wide, a single group shows no group name, beside the content", () => {
    restoreWidth = setSectionsWidth(1024);
    renderLayout("/x/b", ONE_GROUP);
    const nav = screen.getByRole("navigation", { name: "Sections" });
    expect(nav.hasAttribute("data-section-rail")).toBe(true);
    expect(screen.queryByText("Only group")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Beta" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(screen.getByText("Content")).toBeTruthy();
  });

  test("narrow, a single group is one card with no name", () => {
    restoreWidth = setSectionsWidth(390);
    renderLayout("/x", ONE_GROUP);
    const nav = screen.getByRole("navigation", { name: "Sections" });
    expect(nav.hasAttribute("data-section-index")).toBe(true);
    expect(nav.querySelectorAll("ul")).toHaveLength(1);
    expect(screen.queryByText("Only group")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Root");
  });

  test("two groups are named in both layouts", () => {
    restoreWidth = setSectionsWidth(1024);
    renderLayout("/x/a", TWO_GROUPS);
    expect(screen.getByText("Only group")).toBeTruthy();
    expect(screen.getByText("Second group")).toBeTruthy();
    cleanup();
    restoreWidth();
    restoreWidth = setSectionsWidth(390);
    renderLayout("/x", TWO_GROUPS);
    expect(screen.getByText("Only group")).toBeTruthy();
    expect(screen.getByText("Second group")).toBeTruthy();
  });

  test("narrow, a section is the detail: no navigation, the header told so", () => {
    restoreWidth = setSectionsWidth(390);
    renderLayout("/x/a", TWO_GROUPS);
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Detail",
    );
    expect(screen.getByText("Content")).toBeTruthy();
  });

  test("wide, the root redirects to the first section", () => {
    restoreWidth = setSectionsWidth(1024);
    renderLayout("/x", TWO_GROUPS);
    expect(screen.getByTestId("where").textContent).toBe("/x/a");
  });

  // NOTE: Codex r1 on #1265. A task opened from the narrow list keeps the root drawn behind its
  // panel; a window widened then redirected it, replacing the task's entry and closing the panel
  // with its draft and no question.
  // NOTE: Codex r2 on #1265. A window widened over the list redirected it, a navigation nobody made
  // that replaced the entry a draft's guard protects (a New task open over the list).
  test("the list stays the list when the window widens, and the root reached wide still redirects", () => {
    const observers: (() => void)[] = [];
    const real = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        observers.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      restoreWidth = setSectionsWidth(390);
      renderLayout("/x", TWO_GROUPS);
      expect(screen.getByRole("navigation", { name: "Sections" })).toBeTruthy();
      restoreWidth();
      restoreWidth = setSectionsWidth(1024);
      act(() => {
        for (const read of observers) read();
      });
      expect(screen.getByTestId("where").textContent).toBe("/x");
      expect(document.querySelector("nav[data-section-index]")).not.toBeNull();
      fireEvent.click(screen.getByRole("link", { name: /Deeper/ }));
      expect(screen.getByTestId("where").textContent).toBe("/x/a/deeper");
    } finally {
      globalThis.ResizeObserver = real;
    }
  });

  test("wide, the root drawn behind a task panel waits for the panel to close before redirecting", () => {
    restoreWidth = setSectionsWidth(1024);
    function Behind({ panel }: { panel: string | undefined }) {
      return (
        <MemoryRouter initialEntries={["/x"]}>
          <DrawnBehindPanelContext.Provider value={panel}>
            <Screen groups={TWO_GROUPS} />
          </DrawnBehindPanelContext.Provider>
          <Where />
        </MemoryRouter>
      );
    }
    const { rerender } = render(<Behind panel="task-entry" />);
    expect(screen.getByTestId("where").textContent).toBe("/x");
    rerender(<Behind panel={undefined} />);
    expect(screen.getByTestId("where").textContent).toBe("/x/a");
  });

  // NOTE: Codex r1 on #783. The screen scrolls in an ancestor that stays mounted, so a section
  // reached from the sticky column opened as far down as the last one was scrolled.
  test("a new section opens at the top of its scroller, and the same section keeps its scroll", () => {
    restoreWidth = setSectionsWidth(1024);
    renderLayout("/x/a", TWO_GROUPS);
    const scroller = screen.getByTestId("scroller");
    const scrollTo = mock(() => {});
    scroller.scrollTo = scrollTo as unknown as typeof scroller.scrollTo;
    fireEvent.click(screen.getByRole("link", { name: "Alpha" }));
    expect(scrollTo).toHaveBeenCalledTimes(0);
    fireEvent.click(screen.getByRole("link", { name: "Beta" }));
    expect(screen.getByTestId("where").textContent).toBe("/x/b");
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo.mock.calls[0]).toEqual([{ top: 0 }] as never);
  });

  test("opening the screen leaves the scroll where the browser put it", () => {
    restoreWidth = setSectionsWidth(1024);
    const proto = HTMLElement.prototype;
    const had = Object.getOwnPropertyDescriptor(proto, "scrollTo");
    const scrollTo = mock(() => {});
    Object.defineProperty(proto, "scrollTo", {
      configurable: true,
      writable: true,
      value: scrollTo,
    });
    try {
      renderLayout("/x/b", TWO_GROUPS);
      expect(screen.getByText("Content")).toBeTruthy();
      expect(scrollTo).toHaveBeenCalledTimes(0);
    } finally {
      if (had) Object.defineProperty(proto, "scrollTo", had);
      else Reflect.deleteProperty(proto, "scrollTo");
    }
  });

  // NOTE: Codex r2 on #783. On a narrow screen the link used unmounts, so the focus lands where
  // the person arrived: the section's title, and back on the list, the link of the section left.
  test("narrow, the focus follows into the section and back to its link in the list", () => {
    restoreWidth = setSectionsWidth(390);
    render(
      <MemoryRouter initialEntries={["/x"]}>
        <Routes>
          <Route path="*" element={<FocusScreen />} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("link", { name: "Beta" }));
    expect(document.activeElement?.textContent).toBe("Beta");
    expect(document.activeElement?.tagName).toBe("H1");
    fireEvent.click(screen.getByRole("link", { name: "Back" }));
    expect(document.activeElement?.getAttribute("href")).toBe("/x/b");
  });

  // NOTE: fazer-ai/projects#1301.
  test("a list still shown after the window widened leaves the focus on the column's link", () => {
    const observers: (() => void)[] = [];
    const real = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        observers.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      restoreWidth = setSectionsWidth(390);
      render(
        <MemoryRouter initialEntries={["/x"]}>
          <FocusScreen />
        </MemoryRouter>,
      );
      restoreWidth();
      restoreWidth = setSectionsWidth(1024);
      act(() => {
        for (const read of observers) read();
      });
      const link = screen.getByRole("link", { name: "Beta" });
      link.focus();
      fireEvent.click(link);
      expect(link.isConnected).toBe(false);
      expect(document.activeElement).toBe(
        document.querySelector('[data-section-rail] [data-section-to="/x/b"]'),
      );
    } finally {
      globalThis.ResizeObserver = real;
    }
  });

  test("the root that opens its first section by itself takes no focus", () => {
    restoreWidth = setSectionsWidth(1024);
    renderLayout("/x", TWO_GROUPS);
    expect(screen.getByTestId("where").textContent).toBe("/x/a");
    expect(document.activeElement).toBe(document.body);
  });

  test("back from a section with no link in the list, the focus is on the screen's title", () => {
    restoreWidth = setSectionsWidth(390);
    render(
      <MemoryRouter initialEntries={["/x/b"]}>
        <FocusScreen hides="/x/b" />
      </MemoryRouter>,
    );
    const back = screen.getByRole("link", { name: "Back" });
    back.focus();
    fireEvent.click(back);
    expect(screen.queryByRole("link", { name: "Beta" })).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: "Root" }),
    );
  });

  test("the column watches its groups, one that comes later included", () => {
    let watched: Element[] = [];
    const real = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      mine: Element[] = [];
      observe(element: Element) {
        this.mine.push(element);
        watched.push(element);
      }
      unobserve() {}
      disconnect() {
        watched = watched.filter((element) => !this.mine.includes(element));
      }
    } as unknown as typeof ResizeObserver;
    try {
      restoreWidth = setSectionsWidth(1024);
      const at = (groups: SectionGroup[]) => (
        <MemoryRouter initialEntries={["/x/a"]}>
          <Screen groups={groups} />
        </MemoryRouter>
      );
      const { rerender } = render(at(ONE_GROUP));
      rerender(at(TWO_GROUPS));
      const rail = document.querySelector("[data-section-rail]");
      expect(rail?.children).toHaveLength(2);
      for (const group of rail?.children ?? [])
        expect(watched).toContain(group);
    } finally {
      globalThis.ResizeObserver = real;
    }
  });

  test("wide, nothing takes the focus when a section opens", () => {
    restoreWidth = setSectionsWidth(1024);
    renderLayout("/x/a", TWO_GROUPS);
    const beta = screen.getByRole("link", { name: "Beta" });
    beta.focus();
    fireEvent.click(beta);
    expect(document.activeElement).toBe(beta);
  });

  // NOTE: the app's router runs under the organization's slug, so a link's href carries it, and a
  // section may link somewhere past its route (the users' pending tab): the list finds the link of
  // the section left by its route, not by its href.
  test("narrow, back on the list the focus finds the section's link under a basename and with a query", () => {
    restoreWidth = setSectionsWidth(390);
    const groups: SectionGroup[] = [
      {
        id: "only",
        items: [
          { to: "/x/a", label: "Alpha", icon: UserRound },
          {
            to: "/x/b",
            href: "/x/b?status=pending",
            label: "Beta",
            icon: Bell,
          },
        ],
      },
    ];
    function Basenamed() {
      const { pathname } = useLocation();
      const active = activeSection(groups, pathname);
      return (
        <SectionsLayout
          navLabel="Sections"
          groups={groups}
          atRoot={sectionPath(pathname) === "/x"}
          active={active}
          header={({ detail }) =>
            detail ? (
              <SectionDetailHeading
                backTo="/x"
                backLabel="Back"
                title={active?.label ?? ""}
              />
            ) : (
              <h1>Root</h1>
            )
          }
        >
          <div>Content</div>
        </SectionsLayout>
      );
    }
    render(
      <MemoryRouter basename="/org" initialEntries={["/org/x"]}>
        <Routes>
          <Route path="*" element={<Basenamed />} />
        </Routes>
      </MemoryRouter>,
    );
    const beta = screen.getByRole("link", { name: "Beta" });
    expect(beta.getAttribute("href")).toBe("/org/x/b?status=pending");
    fireEvent.click(beta);
    expect(document.activeElement?.tagName).toBe("H1");
    fireEvent.click(screen.getByRole("link", { name: "Back" }));
    expect(document.activeElement?.getAttribute("href")).toBe(
      "/org/x/b?status=pending",
    );
  });

  test("a count sits beside the label in both layouts, its digits hidden and said once in words", () => {
    const counted: SectionGroup[] = [
      {
        id: "only",
        items: [
          { to: "/x/a", label: "Alpha", icon: UserRound },
          {
            to: "/x/b",
            label: "Beta",
            icon: Bell,
            count: 3,
            countLabel: "3 new",
          },
        ],
      },
    ];
    for (const [width, path] of [
      [1024, "/x/a"],
      [390, "/x"],
    ] as const) {
      restoreWidth = setSectionsWidth(width);
      renderLayout(path, counted);
      const beta = screen.getByRole("link", { name: /Beta/ });
      const count = beta.querySelector("[data-section-count]");
      expect(count?.querySelector('[aria-hidden="true"]')?.textContent).toBe(
        "3",
      );
      expect(screen.getAllByText("3 new")).toHaveLength(1);
      expect(
        screen
          .getByRole("link", { name: "Alpha" })
          .querySelector("[data-section-count]"),
      ).toBeNull();
      cleanup();
      restoreWidth();
      restoreWidth = () => {};
    }
  });
});
