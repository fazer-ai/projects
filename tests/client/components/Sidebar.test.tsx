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
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

const mockUser = { role: "USER" as string };

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: mockUser }),
  AuthProvider: ({ children }: { children: ReactNode }) => children,
});

await stubModule("@/client/contexts/ThemeContext", {
  useThemedAsset: (path: string) => ({ src: path }),
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: () => {},
  }),
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
});

const { Sidebar } = await import("@/client/components/Sidebar");
const { ToastProvider, useToast } = await import("@/client/components/Toast");
const { SidebarProvider, useSidebar } = await import(
  "@/client/contexts/SidebarContext"
);
const { TasksLiveProvider } = await import(
  "@/client/contexts/TasksLiveContext"
);

import { installFakeApi } from "../utils/fakeApi";

let hook: ReturnType<typeof useSidebar> | null = null;
function Probe() {
  hook = useSidebar();
  return null;
}

function renderSidebar(initialPath = "/") {
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialPath]}>
          <SidebarProvider>
            <Probe />
            <Sidebar />
          </SidebarProvider>
        </MemoryRouter>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

describe("Sidebar", () => {
  beforeEach(() => {
    localStorage.clear();
    mockUser.role = "USER";
    hook = null;
  });

  afterEach(() => {
    cleanup();
  });

  test("renders My tasks with Today and Next 7 days nested under it, and no undated view", () => {
    renderSidebar();
    const parent = screen.getByRole("link", {
      name: /^(my tasks|minhas tarefas)/i,
    });
    expect(parent).toHaveAttribute("href", "/minhas");
    const children = parent.closest("li")?.querySelector("ul");
    if (!children) throw new Error("My tasks has no nested list");
    expect(
      within(children).getByRole("link", { name: /^(today|hoje)/i }),
    ).toHaveAttribute("href", "/minhas/hoje");
    expect(
      within(children).getByRole("link", {
        name: /^(next 7 days|próximos 7 dias)/i,
      }),
    ).toHaveAttribute("href", "/minhas/proximos");
    expect(screen.queryByRole("link", { name: /inbox/i })).toBeNull();
  });

  test("each view shows its counter from /views/counts", async () => {
    const api = installFakeApi({
      "GET /api/v1/views/counts": () => ({
        overdue: 2,
        today: 3,
        todayTotal: 5,
        inProgress: 3,
        upcoming: 3,
        mine: 9,
        noDate: 0,
        inbox: 4,
      }),
    });
    try {
      render(
        <TooltipPrimitive.Provider>
          <ToastProvider>
            <MemoryRouter>
              <SidebarProvider>
                <TasksLiveProvider enabled socket={null}>
                  <Sidebar />
                </TasksLiveProvider>
              </SidebarProvider>
            </MemoryRouter>
          </ToastProvider>
        </TooltipPrimitive.Provider>,
      );
      await act(async () => {});
      // NOTE: Today is `todayTotal`, overdue + today; in progress is not in it (fazer-ai/projects#220).
      expect(
        document.querySelector('[data-nav-count="today"]')?.textContent,
      ).toBe("5");
      expect(
        document.querySelector('[data-nav-count="upcoming"]')?.textContent,
      ).toBe("3");
      // NOTE: My tasks is its own total, and the deprecated undated counter is shown nowhere.
      expect(
        document.querySelector('[data-nav-count="mine"]')?.textContent,
      ).toBe("9");
      expect(document.querySelector('[data-nav-count="inbox"]')).toBeNull();
    } finally {
      api.restore();
    }
  });

  test("puts the brand at the top of the desktop sidebar, linking home", () => {
    renderSidebar();
    const aside = document.getElementById("app-sidebar") as HTMLElement;
    const firstLink = aside.querySelector("a[href]");
    expect(firstLink).toHaveAttribute("href", "/");
    expect(firstLink?.querySelector("img")).not.toBeNull();
  });

  // NOTE: review round 3 on #79: the toggle was a bare button when expanded and a Tooltip-wrapped
  // one when collapsed, so pressing it from the keyboard unmounted the focused element and focus
  // fell to <body>. The same element has to survive both states, and so do the nav links (Cmd+B
  // with the focus on one).
  test("the collapse toggle and the nav links keep their element, and the focus, across states", () => {
    renderSidebar();
    const aside = document.getElementById("app-sidebar") as HTMLElement;
    const toggle = screen.getByRole("button", { name: /collapse/i });
    const link = aside.querySelector('nav a[href="/inbox"]') as HTMLElement;
    toggle.focus();
    fireEvent.click(toggle);
    expect(hook?.collapsed).toBe(true);
    expect(screen.getByRole("button", { name: /expand/i })).toBe(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(aside.querySelector('nav a[href="/inbox"]')).toBe(link);
    fireEvent.click(toggle);
    expect(hook?.collapsed).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  test("shows the collapse shortcut next to the toggle", () => {
    renderSidebar();
    const toggle = screen.getByRole("button", { name: /collapse/i });
    expect(toggle).toHaveAttribute("aria-keyshortcuts", "Meta+B Control+B");
    expect(toggle.querySelector("kbd")?.textContent).toMatch(/B$/);
  });

  test("hides Admin link for non-admin users", () => {
    renderSidebar();
    expect(screen.queryByRole("link", { name: /admin/i })).toBeNull();
  });

  test("shows Admin link for ADMIN role", () => {
    mockUser.role = "ADMIN";
    renderSidebar();
    expect(screen.getByRole("link", { name: /admin/i })).toBeInTheDocument();
  });

  test("marks current route with aria-current=page", () => {
    mockUser.role = "ADMIN";
    renderSidebar("/admin");
    const adminLink = screen.getByRole("link", { name: /admin/i });
    expect(adminLink).toHaveAttribute("aria-current", "page");
  });

  // NOTE: the admin Agents screen became the oversight section of /admin, and a person's own
  // agents live in Settings (fazer-ai/projects#80): the sidebar has no Agents item for anyone.
  test("has no Agents item, for a USER or an ADMIN", () => {
    renderSidebar();
    expect(screen.queryByRole("link", { name: /agents/i })).toBeNull();
    cleanup();
    mockUser.role = "ADMIN";
    renderSidebar();
    expect(screen.queryByRole("link", { name: /agents/i })).toBeNull();
    expect(screen.getByRole("link", { name: /^admin$/i })).toHaveAttribute(
      "href",
      "/admin",
    );
  });

  test("has collapse/expand toggle button", () => {
    renderSidebar();
    const toggles = screen.getAllByRole("button", { name: /collapse|expand/i });
    expect(toggles.length).toBeGreaterThanOrEqual(1);
  });

  // NOTE: fazer-ai/projects#236: the footer carried Support (a modal with the support email),
  // fazer.ai and GitHub. They are gone on desktop and in the mobile drawer; the desktop footer is
  // only the collapse control, and the drawer has no footer at all.
  describe("footer", () => {
    test("has no Support, fazer.ai or GitHub on desktop, and keeps the collapse control", () => {
      renderSidebar();
      const aside = document.getElementById("app-sidebar") as HTMLElement;
      expect(
        within(aside).queryByRole("button", { name: /^(support|suporte)$/i }),
      ).toBeNull();
      expect(
        within(aside).queryByRole("link", { name: /fazer\.ai|github/i }),
      ).toBeNull();
      expect(aside.querySelector('a[href^="http"]')).toBeNull();
      expect(aside.querySelector('a[href^="mailto:"]')).toBeNull();
      const toggle = within(aside).getByRole("button", { name: /collapse/i });
      // NOTE: the toggle is the footer's only content, pinned below the scrolling nav.
      const footer = toggle.parentElement as HTMLElement;
      expect(footer.parentElement).toBe(aside);
      expect(footer.children).toHaveLength(1);
    });

    test("collapsed, the footer still has only the expand control", () => {
      renderSidebar();
      act(() => {
        hook?.toggleCollapsed();
      });
      const aside = document.getElementById("app-sidebar") as HTMLElement;
      const toggle = within(aside).getByRole("button", { name: /expand/i });
      expect(aside.querySelector('a[href^="http"]')).toBeNull();
      expect(aside.querySelector('a[href^="mailto:"]')).toBeNull();
      expect(toggle.parentElement?.children).toHaveLength(1);
      expect(
        within(aside).queryByRole("button", { name: /^(support|suporte)$/i }),
      ).toBeNull();
      expect(
        within(aside).queryByRole("link", { name: /fazer\.ai|github/i }),
      ).toBeNull();
    });
  });

  describe("mobile drawer", () => {
    test("is not mounted when mobileOpen is false", () => {
      renderSidebar();
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    test("mounts a dialog when mobileOpen becomes true", () => {
      renderSidebar();
      act(() => {
        hook?.setMobileOpen(true);
      });
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    // NOTE: fazer-ai/projects#334. Radix's `hideOthers` skips `aria-live`, so the page's own live
    // regions stayed in the accessibility tree behind the drawer.
    test("takes the page's live regions out of the accessibility tree while open", () => {
      render(
        <TooltipPrimitive.Provider>
          <ToastProvider>
            <MemoryRouter>
              <SidebarProvider>
                <Probe />
                <Sidebar />
                <p data-testid="page-live" aria-live="polite">
                  3 tasks
                </p>
              </SidebarProvider>
            </MemoryRouter>
          </ToastProvider>
        </TooltipPrimitive.Provider>,
      );
      const live = screen.getByTestId("page-live");
      act(() => {
        hook?.setMobileOpen(true);
      });
      expect(live.closest('[aria-hidden="true"]')).not.toBeNull();

      act(() => {
        hook?.setMobileOpen(false);
      });
      expect(live.closest('[aria-hidden="true"]')).toBeNull();
    });

    test("exposes close button with accessible name", () => {
      renderSidebar();
      act(() => {
        hook?.setMobileOpen(true);
      });
      expect(
        screen.getByRole("button", { name: /close menu/i }),
      ).toBeInTheDocument();
    });

    test("logo link inside drawer closes the drawer on click", () => {
      renderSidebar();
      act(() => {
        hook?.setMobileOpen(true);
      });
      const dialog = screen.getByRole("dialog");
      const logoLink = dialog.querySelector("a[href]") as HTMLAnchorElement;
      expect(logoLink).not.toBeNull();
      act(() => {
        fireEvent.click(logoLink);
      });
      expect(hook?.mobileOpen).toBe(false);
    });

    test("has no Support, fazer.ai or GitHub, and nothing below the scrolling nav", () => {
      renderSidebar();
      act(() => {
        hook?.setMobileOpen(true);
      });
      const dialog = screen.getByRole("dialog");
      expect(
        within(dialog).queryByRole("button", { name: /^(support|suporte)$/i }),
      ).toBeNull();
      expect(
        within(dialog).queryByRole("link", { name: /fazer\.ai|github/i }),
      ).toBeNull();
      expect(dialog.querySelector('a[href^="http"]')).toBeNull();
      expect(dialog.querySelector('a[href^="mailto:"]')).toBeNull();
      // NOTE: the drawer only collapses on desktop, so it has no toggle either, and its last child
      // is the scrolling nav: no empty bordered strip left where the footer was.
      expect(
        within(dialog).queryByRole("button", { name: /collapse|expand/i }),
      ).toBeNull();
      expect(dialog.lastElementChild?.classList.contains("sidebar-nav")).toBe(
        true,
      );
    });

    // NOTE: fazer-ai/projects#302. A toast raised while the drawer is open is the topmost Radix
    // layer, which Radix gives Escape to; the drawer takes it back.
    test("Escape closes the drawer even with a toast raised over it", () => {
      let toast: ReturnType<typeof useToast> | null = null;
      function ToastProbe() {
        toast = useToast();
        return null;
      }
      render(
        <TooltipPrimitive.Provider>
          <ToastProvider>
            <MemoryRouter>
              <SidebarProvider>
                <Probe />
                <ToastProbe />
                <Sidebar />
              </SidebarProvider>
            </MemoryRouter>
          </ToastProvider>
        </TooltipPrimitive.Provider>,
      );
      act(() => {
        hook?.setMobileOpen(true);
      });
      act(() => {
        toast?.showToast("Too many requests");
      });
      expect(
        document.querySelector('li[data-swipe-direction][data-state="open"]'),
      ).not.toBeNull();

      fireEvent.keyDown(screen.getByRole("button", { name: /close menu/i }), {
        key: "Escape",
      });

      expect(hook?.mobileOpen).toBe(false);
    });

    // NOTE: fazer-ai/projects#329. The drawer is opened by code from the header's menu button, with
    // no Radix Dialog.Trigger, and Radix only returns focus to a Trigger, so closing it dropped focus
    // on <body>. The opener here stands in for that button: it calls `setMobileOpen(true)` the same
    // way, from focus.
    describe("returns focus to the button that opened it", () => {
      function OpenMenu() {
        const { setMobileOpen } = useSidebar();
        return (
          <button type="button" onClick={() => setMobileOpen(true)}>
            Open menu
          </button>
        );
      }

      // NOTE: Radix returns focus from FocusScope's unmount, a `setTimeout(0)` after the content left.
      const settle = () =>
        act(async () => new Promise((r) => setTimeout(r, 5)));

      // NOTE: an earlier test that left the drawer open has its FocusScope return still queued from
      // cleanup's unmount; it runs first and would land on this test's <main>.
      async function openDrawer() {
        await settle();
        mockUser.role = "ADMIN";
        render(
          <TooltipPrimitive.Provider>
            <ToastProvider>
              <MemoryRouter>
                <SidebarProvider>
                  <Probe />
                  <main id="main-content" tabIndex={-1}>
                    <OpenMenu />
                  </main>
                  <Sidebar />
                </SidebarProvider>
              </MemoryRouter>
            </ToastProvider>
          </TooltipPrimitive.Provider>,
        );
        const opener = screen.getByRole("button", { name: "Open menu" });
        opener.focus();
        fireEvent.click(opener);
        const dialog = screen.getByRole("dialog");
        expect(dialog.contains(document.activeElement)).toBe(true);
        return { opener, dialog };
      }

      test("on Escape", async () => {
        const { opener } = await openDrawer();
        fireEvent.keyDown(screen.getByRole("button", { name: /close menu/i }), {
          key: "Escape",
        });
        await settle();
        expect(hook?.mobileOpen).toBe(false);
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(document.activeElement).toBe(opener);
      });

      test("on the Close button", async () => {
        const { opener } = await openDrawer();
        fireEvent.click(screen.getByRole("button", { name: /close menu/i }));
        await settle();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(document.activeElement).toBe(opener);
      });

      test("after following a nav link", async () => {
        const { opener, dialog } = await openDrawer();
        const link = Array.from(dialog.querySelectorAll("nav a")).find((a) =>
          /^(today|hoje)/i.test(a.textContent ?? ""),
        ) as HTMLAnchorElement;
        fireEvent.click(link);
        await settle();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(document.activeElement).toBe(opener);
      });

      test("onto the page's main when the opener is gone", async () => {
        const { opener } = await openDrawer();
        opener.remove();
        fireEvent.keyDown(screen.getByRole("button", { name: /close menu/i }), {
          key: "Escape",
        });
        await settle();
        expect(document.activeElement).toBe(
          document.getElementById("main-content"),
        );
      });
    });

    test("clicking a nav link closes the drawer", () => {
      mockUser.role = "ADMIN";
      renderSidebar();
      act(() => {
        hook?.setMobileOpen(true);
      });
      const dialog = screen.getByRole("dialog");
      const navLinks = dialog.querySelectorAll("nav a");
      const homeLink = Array.from(navLinks).find((a) =>
        /^(today|hoje)/i.test(a.textContent ?? ""),
      ) as HTMLAnchorElement;
      expect(homeLink).toBeTruthy();
      act(() => {
        fireEvent.click(homeLink);
      });
      expect(hook?.mobileOpen).toBe(false);
    });
  });
});
