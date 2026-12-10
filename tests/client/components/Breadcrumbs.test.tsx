/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { Breadcrumbs } from "@/client/components/Breadcrumbs";
import {
  type PageTrail,
  PageTrailProvider,
  useCurrentPageTrail,
  usePageTrail,
} from "@/client/contexts/PageTrailContext";

const CLIENTES: PageTrail = {
  pathname: "/p/3",
  crumbs: [{ label: "fazer.ai", to: "/p/2" }, { label: "Clientes" }],
};

function Page({ trail }: { trail: PageTrail | null }) {
  usePageTrail(trail);
  return null;
}

function TrailProbe() {
  const trail = useCurrentPageTrail();
  return <output data-testid="trail">{trail?.pathname ?? "none"}</output>;
}

function renderWithTrail(path: string, page: boolean) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <PageTrailProvider>
        <Breadcrumbs />
        {page && <Page trail={CLIENTES} />}
        <TrailProbe />
      </PageTrailProvider>
    </MemoryRouter>,
  );
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Breadcrumbs />
    </MemoryRouter>,
  );
}

describe("Breadcrumbs", () => {
  afterEach(() => cleanup());

  test("renders nothing on root", () => {
    const { container } = renderAt("/");
    expect(container.firstChild).toBeNull();
  });

  test("renders a single page crumb as current", () => {
    renderAt("/admin");
    const page = screen.getByText(/admin/i);
    expect(page).toHaveAttribute("aria-current", "page");
  });

  test("links parent crumbs and marks the last as current", () => {
    renderAt("/settings/profile");
    const parent = screen.getByRole("link", { name: /settings/i });
    expect(parent).toHaveAttribute("href", "/settings");
    expect(screen.getByText(/profile/i)).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  test("a page's own trail shows on that page, and not on another address", () => {
    renderWithTrail("/p/3", true);
    const nav = screen.getByRole("navigation", { name: "Breadcrumbs" });
    expect(within(nav).getByRole("link", { name: "fazer.ai" })).toHaveAttribute(
      "href",
      "/p/2",
    );
    cleanup();
    // NOTE: a trail filed for /p/3 while the URL already reads /p/4 (the render between a
    // navigation and the next read) is not this page's.
    renderWithTrail("/p/4", true);
    expect(
      screen.queryByRole("navigation", { name: "Breadcrumbs" }),
    ).toBeNull();
  });

  test("a trailing slash on the address still shows the page's trail", () => {
    // NOTE: the router matches `/p/3/` as the project page, which files its trail under `/p/3`; the
    // trail used to disappear there (R8 review).
    renderWithTrail("/p/3/", true);
    const nav = screen.getByRole("navigation", { name: "Breadcrumbs" });
    expect(within(nav).getByRole("link", { name: "fazer.ai" })).toHaveAttribute(
      "href",
      "/p/2",
    );
    expect(within(nav).getByText("Clientes")).toHaveAttribute(
      "aria-current",
      "page",
    );
    cleanup();
    renderWithTrail("/p/3//", true);
    expect(
      screen.getByRole("navigation", { name: "Breadcrumbs" }),
    ).toHaveTextContent("Clientes");
    cleanup();
    renderWithTrail("/p/33/", true);
    expect(screen.queryByText("Clientes")).toBeNull();
  });

  test("leaving the page takes its trail away", () => {
    const view = renderWithTrail("/p/3", true);
    expect(screen.getByTestId("trail")).toHaveTextContent("/p/3");
    view.rerender(
      <MemoryRouter initialEntries={["/p/3"]}>
        <PageTrailProvider>
          <Breadcrumbs />
          <TrailProbe />
        </PageTrailProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("trail")).toHaveTextContent("none");
  });

  test("on desktop a project's trail shrinks instead of pushing the header's controls out", () => {
    renderWithTrail("/p/3", true);
    const nav = screen.getByRole("navigation", { name: "Breadcrumbs" });
    // NOTE: happy-dom lays nothing out, so this pins the classes that let it give way: the nav may
    // shrink on desktop (it only grows on a phone), and no crumb refuses to.
    expect(nav).toHaveClass("min-w-0", "flex-1", "md:flex-initial");
    expect(nav).not.toHaveClass("md:flex-none");
    const named = within(nav)
      .getAllByRole("listitem")
      .filter((item) => item.querySelector("a, [aria-current]"));
    expect(named).toHaveLength(2);
    for (const item of named) {
      expect(item.className).not.toMatch(/(^|\s)(md:)?shrink-0(\s|$)/);
    }
  });

  test("on desktop a deep path keeps its root and its parent, with the ancestors between them behind a menu", async () => {
    const deep: PageTrail = {
      pathname: "/p/9",
      crumbs: [
        { label: "Clientes", to: "/p/1" },
        { label: "Acme", to: "/p/2" },
        { label: "Migração", to: "/p/3" },
        { label: "Fase 2", to: "/p/8" },
        { label: "Revisão final" },
      ],
    };
    render(
      <MemoryRouter initialEntries={["/p/9"]}>
        <PageTrailProvider>
          <Breadcrumbs />
          <Page trail={deep} />
        </PageTrailProvider>
      </MemoryRouter>,
    );
    const nav = screen.getByRole("navigation", { name: "Breadcrumbs" });
    const item = (name: string) =>
      within(nav).getByRole("link", { name }).closest("li");
    // NOTE: root on desktop only, the middle on neither (it is in the menus), the parent on both.
    expect(item("Clientes")).toHaveClass("hidden", "md:flex");
    for (const name of ["Acme", "Migração"]) {
      expect(item(name)).toHaveClass("hidden");
      expect(item(name)).not.toHaveClass("md:flex");
    }
    expect(item("Fase 2")).not.toHaveClass("hidden");
    const [phone, desktop] = within(nav).getAllByRole("button", {
      name: "Show the rest of the path",
    });
    expect(phone?.closest("li")).toHaveClass("md:hidden");
    expect(desktop?.closest("li")).toHaveClass("hidden", "md:flex");
    act(() => {
      fireEvent.pointerDown(desktop as HTMLElement, {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(desktop as HTMLElement);
    });
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((link) => link.getAttribute("href"))).toEqual([
      "/p/2",
      "/p/3",
    ]);
  });
});
