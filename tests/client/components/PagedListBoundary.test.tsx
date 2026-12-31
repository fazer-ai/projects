/// <reference lib="dom" />

import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import {
  FillerDash,
  PagedListBar,
  PagedListBoundary,
  PagedRows,
  PageFillerRows,
  reservedRowsHeight,
} from "@/client/components/PagedListBoundary";
import type { PagedList } from "@/client/hooks/usePagedList";
import { i18nWrapper } from "@/tests/utils/i18n";

afterEach(() => cleanup());

function list(overrides: Partial<PagedList<{ id: string }>>) {
  const noop = async () => {};
  return {
    items: [],
    meta: undefined,
    page: 1,
    pageSize: 20,
    total: 0,
    totalPages: 0,
    loading: false,
    loaded: true,
    fetching: false,
    changing: false,
    error: null,
    goTo: noop,
    reload: noop,
    reloadIfIdle: noop,
    retry: noop,
    setItems: () => {},
    ...overrides,
  } satisfies PagedList<{ id: string }>;
}

describe("PagedListBoundary", () => {
  // NOTE: Codex r5 on #971. A list that loaded empty and then failed to read again says it failed,
  // with a retry, instead of "nothing here".
  test("a failed read over an empty page shows the error, not the empty state", () => {
    render(
      <PagedListBoundary
        list={list({ error: { status: null } })}
        empty={<p>Nada aqui</p>}
        errorLabel="Não deu para carregar"
      >
        <p>linhas</p>
      </PagedListBoundary>,
      { wrapper: i18nWrapper() },
    );
    expect(screen.queryByText("Nada aqui")).toBeNull();
    expect(screen.getByText("Não deu para carregar")).toBeTruthy();
    expect(screen.getByRole("button", { name: /retry/i })).toBeTruthy();
  });

  // NOTE: fazer-ai/projects#1659. A line in a list that already sits in a card has no box of its own.
  test("a bare empty slot is drawn as it is, without a card around it", () => {
    const { container } = render(
      <PagedListBoundary list={list({})} bare empty={<p>Nada aqui</p>}>
        <p>linhas</p>
      </PagedListBoundary>,
      { wrapper: i18nWrapper() },
    );
    expect(screen.getByText("Nada aqui").parentElement).toBe(container);
  });

  test("a failed change of page keeps the rows, and the bar says so", () => {
    const failed = list({
      items: [{ id: "1" }],
      total: 21,
      totalPages: 2,
      error: { status: 500 },
    });
    render(
      <>
        <PagedListBar list={failed} />
        <PagedListBoundary list={failed} empty={<p>Nada aqui</p>}>
          <p>linhas</p>
        </PagedListBoundary>
      </>,
      { wrapper: i18nWrapper() },
    );
    expect(screen.getByText("linhas")).toBeTruthy();
    expect(screen.getByText("The page could not be loaded.")).toBeTruthy();
  });

  test("a change of page refused for too many requests says to wait", () => {
    render(
      <PagedListBar
        list={list({
          items: [{ id: "1" }],
          total: 21,
          totalPages: 2,
          error: { status: 429 },
        })}
      />,
      { wrapper: i18nWrapper() },
    );
    expect(
      screen.getByText("Too many requests. Wait a moment and try again."),
    ).toBeTruthy();
  });

  test("while a change of page is in flight the rows stay, dimmed, and take no click", () => {
    const onClick = mock(() => {});
    const { rerender } = render(
      <PagedRows
        list={list({ items: [{ id: "1" }], total: 21, totalPages: 2 })}
      >
        <button type="button" onClick={onClick}>
          linha
        </button>
      </PagedRows>,
      { wrapper: i18nWrapper() },
    );
    const box = document.querySelector("[data-page-rows]") as HTMLElement;
    expect(box.getAttribute("aria-busy")).toBeNull();
    rerender(
      <PagedRows
        list={list({
          items: [{ id: "1" }],
          total: 21,
          totalPages: 2,
          fetching: true,
          changing: true,
        })}
      >
        <button type="button" onClick={onClick}>
          linha
        </button>
      </PagedRows>,
    );
    // NOTE: the same rows, not a spinner in their place.
    expect(
      screen.getByRole("button", { name: "linha", hidden: true }),
    ).toBeTruthy();
    expect(box.getAttribute("aria-busy")).toBe("true");
    expect(box.hasAttribute("inert")).toBe(true);
    expect(box.className).toContain("opacity-50");
    expect(box.className).toContain("pointer-events-none");
  });

  test("a reload of the page on screen (a poll) dims nothing", () => {
    render(
      <PagedRows
        list={list({
          items: [{ id: "1" }],
          total: 21,
          totalPages: 2,
          fetching: true,
        })}
      >
        <p>linha</p>
      </PagedRows>,
      { wrapper: i18nWrapper() },
    );
    const box = document.querySelector("[data-page-rows]") as HTMLElement;
    expect(box.getAttribute("aria-busy")).toBeNull();
    expect(box.className).not.toContain("opacity-50");
  });

  test("the last page holds the height of a full page", () => {
    // NOTE: happy-dom has no layout: a row is as tall as its `data-h`, the box as its rows plus 40 of header.
    const original = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "getBoundingClientRect",
    ) as PropertyDescriptor;
    Element.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const own = Number(this.dataset.h ?? 0);
      const height = this.hasAttribute("data-page-rows")
        ? 40 +
          [...this.querySelectorAll<HTMLElement>("[data-page-row]")].reduce(
            (sum, row) => sum + Number(row.dataset.h),
            0,
          )
        : own;
      return { top: 0, bottom: height, height } as DOMRect;
    };
    try {
      const rows = (n: number) =>
        ["a", "b", "c", "d"]
          .slice(0, n)
          .map((key) => <div key={key} data-page-row="" data-h="50" />);
      const page = (items: number, pageNumber: number) =>
        list({
          items: Array.from({ length: items }, (_, index) => ({
            id: String(index),
          })),
          page: pageNumber,
          pageSize: 4,
          total: 10,
          totalPages: 3,
        });
      const { rerender } = render(
        <PagedRows list={page(4, 1)}>{rows(4)}</PagedRows>,
        {
          wrapper: i18nWrapper(),
        },
      );
      const box = document.querySelector("[data-page-rows]") as HTMLElement;
      expect(box.style.minHeight).toBe("240px");
      rerender(<PagedRows list={page(2, 3)}>{rows(2)}</PagedRows>);
      // NOTE: two rows of 50 and the header are 140: the box keeps the 240 of a full page.
      expect(box.style.minHeight).toBe("240px");
    } finally {
      Object.defineProperty(
        Element.prototype,
        "getBoundingClientRect",
        original,
      );
    }
  });

  // NOTE: Codex r10 on #996. A filter that makes each row taller (every key of an agent) measures a
  // taller full page, and turning it off leaves the same page size: the height kept from before no
  // longer holds, or a few short rows sit over screens of blank space.
  test("a new measureKey drops the full page measured before it", () => {
    const original = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "getBoundingClientRect",
    ) as PropertyDescriptor;
    Element.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const own = Number(this.dataset.h ?? 0);
      const height = this.hasAttribute("data-page-rows")
        ? 40 +
          [...this.querySelectorAll<HTMLElement>("[data-page-row]")].reduce(
            (sum, row) => sum + Number(row.dataset.h),
            0,
          )
        : own;
      return { top: 0, bottom: height, height } as DOMRect;
    };
    try {
      const rows = (h: number) =>
        ["a", "b", "c", "d"].map((key) => (
          <div key={key} data-page-row="" data-h={String(h)} />
        ));
      const page = list({
        items: ["0", "1", "2", "3"].map((id) => ({ id })),
        pageSize: 4,
        total: 10,
        totalPages: 3,
      });
      const { rerender } = render(
        <PagedRows list={page} measureKey="all">
          {rows(100)}
        </PagedRows>,
        { wrapper: i18nWrapper() },
      );
      const box = document.querySelector("[data-page-rows]") as HTMLElement;
      expect(box.style.minHeight).toBe("440px");
      rerender(
        <PagedRows list={{ ...page, items: [...page.items] }} measureKey="all">
          {rows(50)}
        </PagedRows>,
      );
      // NOTE: the same filter keeps the taller full page (a page of shorter rows does not shrink it).
      expect(box.style.minHeight).toBe("440px");
      rerender(
        <PagedRows list={{ ...page, items: [...page.items] }} measureKey="live">
          {rows(50)}
        </PagedRows>,
      );
      expect(box.style.minHeight).toBe("240px");
    } finally {
      Object.defineProperty(
        Element.prototype,
        "getBoundingClientRect",
        original,
      );
    }
  });

  test("the last page fills the room of a full page with dimmed rows that say the list ends", () => {
    // NOTE: happy-dom has no layout: a row is as tall as its `data-h`, a filler as its own height,
    // the box as all of them plus 40 of header.
    const original = Object.getOwnPropertyDescriptor(
      Element.prototype,
      "getBoundingClientRect",
    ) as PropertyDescriptor;
    const own = (node: HTMLElement) =>
      node.hasAttribute("data-page-filler")
        ? Number.parseFloat(node.style.height) || 0
        : Number(node.dataset.h ?? 0);
    Element.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const height = this.hasAttribute("data-page-rows")
        ? 40 +
          [
            ...this.querySelectorAll<HTMLElement>(
              "[data-page-row], [data-page-filler]",
            ),
          ].reduce((sum, node) => sum + own(node), 0)
        : own(this);
      return { top: 0, bottom: height, height } as DOMRect;
    };
    try {
      const rows = (n: number) =>
        ["a", "b", "c", "d"]
          .slice(0, n)
          .map((key) => <div key={key} data-page-row="" data-h="50" />);
      const page = (items: number, pageNumber: number, totalPages = 3) =>
        list({
          items: Array.from({ length: items }, (_, index) => ({
            id: String(index),
          })),
          page: pageNumber,
          pageSize: 4,
          total: totalPages === 1 ? items : 10,
          totalPages,
        });
      const fields = (
        <>
          <FillerDash />
          <FillerDash />
        </>
      );
      const view = (items: number, pageNumber: number, totalPages = 3) => (
        <PagedRows list={page(items, pageNumber, totalPages)}>
          {rows(items)}
          <PageFillerRows as="div" fields={fields} />
        </PagedRows>
      );
      const { rerender } = render(view(4, 1), { wrapper: i18nWrapper() });
      const box = document.querySelector("[data-page-rows]") as HTMLElement;
      // NOTE: a full page draws no filler.
      expect(box.querySelectorAll("[data-page-filler]")).toHaveLength(0);
      rerender(view(2, 3));
      const fillers = [
        ...box.querySelectorAll<HTMLElement>("[data-page-filler]"),
      ];
      // NOTE: the two rows the last page lacks, each as tall as a row, together ending where a full
      // page ends, hidden from assistive tech and taking no click, each with a dash where a row shows a
      // field, and no words.
      expect(fillers).toHaveLength(2);
      expect(fillers.map((node) => node.style.height)).toEqual([
        "50px",
        "50px",
      ]);
      expect(
        fillers.every((node) => node.getAttribute("aria-hidden") === "true"),
      ).toBe(true);
      expect(
        fillers.every((node) => node.className.includes("pointer-events-none")),
      ).toBe(true);
      expect(fillers.map((node) => node.textContent)).toEqual([
        "\u2014\u2014",
        "\u2014\u2014",
      ]);
      expect(box.style.minHeight).toBe("240px");
      // NOTE: a last page of taller rows: the fillers share the room a full page leaves, never more.
      rerender(
        <PagedRows list={page(2, 3)}>
          <div data-page-row="" data-h="80" />
          <div data-page-row="" data-h="80" />
          <PageFillerRows as="div" fields={fields} />
        </PagedRows>,
      );
      expect(
        [...box.querySelectorAll<HTMLElement>("[data-page-filler]")].map(
          (node) => node.style.height,
        ),
      ).toEqual(["20px", "20px"]);
      // NOTE: a filler too short for a line of text keeps its room but draws no dash.
      rerender(
        <PagedRows list={page(2, 3)}>
          <div data-page-row="" data-h="96" />
          <div data-page-row="" data-h="96" />
          <PageFillerRows as="div" fields={fields} />
        </PagedRows>,
      );
      const short = [
        ...box.querySelectorAll<HTMLElement>("[data-page-filler]"),
      ];
      expect(short.map((node) => node.style.height)).toEqual(["4px", "4px"]);
      expect(short[0]?.textContent).toBe("");
      // NOTE: rows that already fill a full page leave no gap and no filler.
      rerender(
        <PagedRows list={page(2, 3)}>
          <div data-page-row="" data-h="120" />
          <div data-page-row="" data-h="120" />
          <PageFillerRows as="div" fields={fields} />
        </PagedRows>,
      );
      expect(box.querySelectorAll("[data-page-filler]")).toHaveLength(0);
      // NOTE: a list that fits one page reserves nothing and draws no filler.
      rerender(view(2, 1, 1));
      expect(box.querySelectorAll("[data-page-filler]")).toHaveLength(0);
      expect(box.style.minHeight).toBe("");
      // NOTE: in a table, one empty cell per column, each with its dash, the grid running on.
      rerender(
        <PagedRows list={page(2, 3)}>
          <table>
            <tbody>
              <tr data-page-row="" data-h="50" />
              <tr data-page-row="" data-h="50" />
              <PageFillerRows as="tr" columns={3} />
            </tbody>
          </table>
        </PagedRows>,
      );
      const cells = [
        ...box.querySelectorAll<HTMLElement>("tr[data-page-filler]"),
      ].map((row) =>
        [...row.querySelectorAll("td")].map((cell) => cell.textContent),
      );
      expect(cells).toEqual([
        ["\u2014", "\u2014", "\u2014"],
        ["\u2014", "\u2014", "\u2014"],
      ]);
    } finally {
      Object.defineProperty(
        Element.prototype,
        "getBoundingClientRect",
        original,
      );
    }
  });
});

describe("PagedListBar", () => {
  // NOTE: Codex r9 on #971. The range and the numbers of the search before would ask for its pages.
  test("nothing while a new search or tab loads, and a reload of the page on screen keeps Retry busy", () => {
    const { container, rerender } = render(
      <PagedListBar
        list={list({ loaded: false, page: 3, total: 90, totalPages: 5 })}
      />,
      { wrapper: i18nWrapper() },
    );
    expect(container.textContent).toBe("");
    rerender(
      <PagedListBar
        list={list({
          items: [{ id: "1" }],
          total: 90,
          totalPages: 5,
          error: { status: 500 },
          fetching: true,
        })}
      />,
    );
    expect(
      (screen.getByRole("button", { name: /retry/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

describe("reservedRowsHeight", () => {
  test("a full page is its own height, a short one the full page measured, or its estimate", () => {
    const measuredFull = { pageSize: 4, height: 250 };
    expect(
      reservedRowsHeight({
        pageSize: 4,
        natural: 240,
        rowHeights: [50, 50, 50, 50],
        measuredFull: null,
      }),
    ).toBe(240);
    // NOTE: a full page of shorter rows keeps the room of the taller one drawn before.
    expect(
      reservedRowsHeight({
        pageSize: 4,
        natural: 200,
        rowHeights: [40, 40, 40, 40],
        measuredFull,
      }),
    ).toBe(250);
    expect(
      reservedRowsHeight({
        pageSize: 4,
        natural: 90,
        rowHeights: [50],
        measuredFull,
      }),
    ).toBe(250);
    // NOTE: no full page of 5 drawn yet: 40 of header plus five rows of their mean, 60.
    expect(
      reservedRowsHeight({
        pageSize: 5,
        natural: 160,
        rowHeights: [50, 70],
        measuredFull,
      }),
    ).toBe(340);
  });
});
