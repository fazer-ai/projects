/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("@/client/contexts/AuthContext", {
  useAuth: () => ({
    user: { email: "admin@example.com" },
    logout: async () => {},
  }),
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

const { Header } = await import("@/client/components/Header");
const { PageTrailProvider, usePageTrail } = await import(
  "@/client/contexts/PageTrailContext"
);
const { QuickCaptureProvider } = await import(
  "@/client/contexts/QuickCaptureContext"
);
const { SidebarProvider } = await import("@/client/contexts/SidebarContext");

function renderHeader(path = "/") {
  return render(
    <TooltipPrimitive.Provider>
      <MemoryRouter initialEntries={[path]}>
        <SidebarProvider>
          <Header />
        </SidebarProvider>
      </MemoryRouter>
    </TooltipPrimitive.Provider>,
  );
}

describe("Header", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  test("renders logo link", () => {
    renderHeader();
    expect(screen.getByRole("link")).toBeInTheDocument();
  });

  test("on a project page, trailing slash or not, the logo shrinks to its mark to leave room for the trail", () => {
    // NOTE: the router matches `/p/3/` as the project page, which files its trail under `/p/3`
    // (R8 review).
    function Page() {
      usePageTrail({ pathname: "/p/3", crumbs: [{ label: "Clientes" }] });
      return null;
    }
    for (const path of ["/p/3", "/p/3/"]) {
      render(
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={[path]}>
            <SidebarProvider>
              <PageTrailProvider>
                <Header />
                <Page />
              </PageTrailProvider>
            </SidebarProvider>
          </MemoryRouter>
        </TooltipPrimitive.Provider>,
      );
      const logo = screen
        .getByRole("link", { name: "Home" })
        .querySelector("img");
      expect(logo).toHaveAttribute("src", "/assets/logo-mark.png");
      cleanup();
    }
  });

  // NOTE: fazer-ai/projects#972, Codex r8 and r9 on #983. Under 24rem of header the home mark gives
  // its room to the trail beside the search icon, but only when the trail shows something on a
  // phone (an ancestor); a top-level project's own crumb is for screen readers there.
  test("the home mark gives way to the trail under 24rem of header only on a project with ancestors", () => {
    function Page({ crumbs }: { crumbs: { label: string; to?: string }[] }) {
      usePageTrail({ pathname: "/p/3", crumbs });
      return null;
    }
    const cases = [
      { crumbs: [{ label: "Clientes" }], hides: false },
      {
        crumbs: [{ label: "Clientes", to: "/p/2" }, { label: "Exemplo" }],
        hides: true,
      },
    ];
    for (const { crumbs, hides } of cases) {
      render(
        <TooltipPrimitive.Provider>
          <MemoryRouter initialEntries={["/p/3"]}>
            <SidebarProvider>
              <PageTrailProvider>
                <Header />
                <Page crumbs={crumbs} />
              </PageTrailProvider>
            </SidebarProvider>
          </MemoryRouter>
        </TooltipPrimitive.Provider>,
      );
      const home = screen.getByRole("link", { name: "Home" });
      if (hides) expect(home).toHaveClass("hidden", "@sm/header:flex");
      else expect(home).not.toHaveClass("hidden");
      cleanup();
    }
  });

  test("marks logo with aria-current=page when on root", () => {
    renderHeader("/");
    expect(screen.getByRole("link")).toHaveAttribute("aria-current", "page");
  });

  test("does not mark logo aria-current when off root", () => {
    renderHeader("/admin");
    expect(screen.getByRole("link")).not.toHaveAttribute("aria-current");
  });

  test("renders account menu trigger with email as accessible name", () => {
    renderHeader();
    expect(
      screen.getByRole("button", { name: /admin@example\.com/i }),
    ).toBeInTheDocument();
  });

  test("renders mobile open-menu button", () => {
    renderHeader();
    expect(
      screen.getByRole("button", { name: /open menu/i }),
    ).toBeInTheDocument();
  });

  // A phone has no `n`, so the capture needs a button, and the button is where the
  // shortcut is discoverable (aria-keyshortcuts and the tooltip).
  test("inside the signed-in shell, a button opens the quick capture", () => {
    render(
      <TooltipPrimitive.Provider>
        <MemoryRouter>
          <SidebarProvider>
            <QuickCaptureProvider>
              <Header />
            </QuickCaptureProvider>
          </SidebarProvider>
        </MemoryRouter>
      </TooltipPrimitive.Provider>,
    );
    const button = screen.getByRole("button", { name: /new task/i });
    expect(button).toHaveAttribute("aria-keyshortcuts", "n");
    fireEvent.click(button);
    expect(
      screen.getByRole("dialog", { name: /new task/i }),
    ).toBeInTheDocument();
  });

  test("without the quick capture around it, there is no dead button", () => {
    renderHeader();
    expect(screen.queryByRole("button", { name: /new task/i })).toBeNull();
  });

  // NOTE: the header is the content panel's top bar, so an expanded sidebar takes its width at any
  // viewport. Measured at a 768px window with the sidebar at 320px: the controls, sized by the
  // viewport, spilled leftwards over the breadcrumbs. They follow the header's own width now, and
  // their box never shrinks below its controls.
  test("sizes its controls by its own width, not the viewport's", () => {
    const { container } = renderHeader("/settings/profile");
    const header = container.querySelector("header") as HTMLElement;
    expect(header).toHaveClass("@container/header");
    const search = screen.getByRole("combobox", { name: /search tasks/i });
    const searchBox = search.closest(
      '[class~="@xl/header:block"]',
    ) as HTMLElement;
    expect(searchBox).toHaveClass("hidden", "@xl/header:block");
    expect(searchBox.className).not.toMatch(/(^|\s)sm:block/);
    const controls = searchBox.parentElement as HTMLElement;
    expect(controls).toHaveClass("ml-auto", "min-w-min");
    // NOTE: one row, one control height (h-8), as the verifier measured on #79 for button/field pairs.
    expect(search).toHaveClass("h-8");
    expect(screen.getByRole("button", { name: /open menu/i })).toHaveClass(
      "h-8",
    );
    // NOTE: review round 3: at a 640px window in comfortable density, the search box, the mobile
    // logo and a long account label did not fit together. The label shows only from 48rem of header.
    const accountLabel = screen.getByText("admin@example.com", {
      selector: "span",
    });
    expect(accountLabel).toHaveClass("hidden", "@3xl/header:inline");
  });
});
