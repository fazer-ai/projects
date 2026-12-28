/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({ user: { id: "1", role: "USER" } }),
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

const { ToastProvider } = await import("@/client/components/Toast");
const { Sidebar } = await import("@/client/components/Sidebar");
const { SidebarProvider, useSidebar } = await import(
  "@/client/contexts/SidebarContext"
);

let openDrawer: (() => void) | null = null;
function DrawerOpener() {
  const { setMobileOpen } = useSidebar();
  openDrawer = () => setMobileOpen(true);
  return null;
}

function renderWith(
  sections: Parameters<typeof Sidebar>[0]["sections"],
  collapsed = false,
) {
  localStorage.setItem("@app:sidebar-collapsed", String(collapsed));
  return render(
    <TooltipPrimitive.Provider>
      <ToastProvider>
        <MemoryRouter>
          <SidebarProvider>
            <DrawerOpener />
            <Sidebar sections={sections} />
          </SidebarProvider>
        </MemoryRouter>
      </ToastProvider>
    </TooltipPrimitive.Provider>,
  );
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("Sidebar sections", () => {
  test("renders what the layout hands in, below the navigation, with the collapsed state", () => {
    const sections = mock((options: { collapsed: boolean }) => (
      <section aria-label="Extra">{String(options.collapsed)}</section>
    ));
    renderWith(sections, true);
    expect(screen.getByRole("region", { name: "Extra" })).toHaveTextContent(
      "true",
    );
    const nav = screen.getByRole("navigation", { name: "Main navigation" });
    const extra = screen.getByRole("region", { name: "Extra" });
    expect(
      nav.compareDocumentPosition(extra) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // NOTE: one scroll container for both, so a long tree scrolls with the navigation.
    expect(nav.parentElement).toBe(extra.parentElement);
    expect(nav.parentElement).toHaveClass("overflow-y-auto");
  });

  test("the mobile drawer gets them expanded, with a way to close it on navigation", () => {
    const seen: Array<{ collapsed: boolean; onNavigate?: () => void }> = [];
    renderWith((options) => {
      seen.push(options);
      return <section aria-label="Extra">{String(options.collapsed)}</section>;
    }, true);
    act(() => openDrawer?.());
    const drawer = screen.getByRole("dialog");
    expect(drawer).toContainElement(
      screen
        .getAllByRole("region", { name: "Extra" })
        .find((el) => drawer.contains(el)) as HTMLElement,
    );
    const mobile = seen.find((options) => options.onNavigate);
    expect(mobile?.collapsed).toBe(false);
    act(() => mobile?.onNavigate?.());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("without sections the shell renders on its own", () => {
    renderWith(undefined);
    expect(
      screen.getByRole("navigation", { name: "Main navigation" }),
    ).toBeInTheDocument();
  });
});
