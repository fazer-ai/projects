/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import {
  FIT_PAGE_DEBOUNCE_MS,
  fitPageSize,
  measureFitPageSize,
  useFitPageSize,
} from "@/client/hooks/useFitPageSize";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("fitPageSize", () => {
  test("the rows that fit in what is left once the section's header and bar are taken", () => {
    // NOTE: Admin at 900 px: 852 of scroll area, 160 above the first row, 90 below the last, rows of 57.
    expect(
      fitPageSize({ available: 852, above: 160, below: 90, rowHeight: 57 }),
    ).toBe(10);
    // NOTE: exactly one more row of room is one more row.
    expect(
      fitPageSize({
        available: 852 + 57,
        above: 160,
        below: 90,
        rowHeight: 57,
      }),
    ).toBe(11);
  });

  test("never below the minimum nor above the maximum", () => {
    expect(
      fitPageSize({ available: 300, above: 250, below: 90, rowHeight: 57 }),
    ).toBe(5);
    expect(
      fitPageSize({ available: 9000, above: 0, below: 0, rowHeight: 20 }),
    ).toBe(50);
    expect(
      fitPageSize({
        available: 300,
        above: 0,
        below: 0,
        rowHeight: 10,
        min: 3,
        max: 8,
      }),
    ).toBe(8);
  });

  test("a row with no height is the minimum, never a division by zero", () => {
    expect(
      fitPageSize({ available: 800, above: 0, below: 0, rowHeight: 0 }),
    ).toBe(5);
  });
});

function box(element: HTMLElement, top: number, height: number) {
  element.getBoundingClientRect = () =>
    ({ top, bottom: top + height, height }) as DOMRect;
}

describe("measureFitPageSize", () => {
  test("measures the section inside its scroll area, by the mean of its rows", () => {
    const main = document.createElement("main");
    main.style.overflowY = "auto";
    main.style.paddingTop = "16px";
    main.style.paddingBottom = "24px";
    Object.defineProperty(main, "clientHeight", { value: 900 });
    const section = document.createElement("div");
    const rows = [40, 60, 50].map(() => {
      const row = document.createElement("div");
      row.setAttribute("data-page-row", "");
      section.append(row);
      return row;
    });
    main.append(section);
    document.body.append(main);
    // NOTE: the section at 16, its first row 150 below that, rows of 40, 60 and 50, the bar 80 below.
    box(section, 16, 150 + 150 + 80);
    box(rows[0] as HTMLElement, 166, 40);
    box(rows[1] as HTMLElement, 206, 60);
    box(rows[2] as HTMLElement, 266, 50);
    // NOTE: (900 - 16 - 24 - 150 - 80) / 50 = 12.6, where the tallest row (60) would make it 10.
    expect(measureFitPageSize(section)).toBe(12);
  });

  // NOTE: fazer-ai/projects#703 (verifier on #986). Everything above the first row counts, not only
  // the section's own part: on the Admin's users subpage the title, the section links and the cards
  // stand over the table, and a page measured from the section's top ended below the fold.
  test("counts what stands above the section, from the top of the scroll area's content", () => {
    const main = document.createElement("main");
    main.style.overflowY = "auto";
    main.style.paddingTop = "16px";
    main.style.paddingBottom = "24px";
    Object.defineProperty(main, "clientHeight", { value: 900 });
    main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const section = document.createElement("div");
    const row = document.createElement("div");
    row.setAttribute("data-page-row", "");
    section.append(row);
    main.append(section);
    document.body.append(main);
    // NOTE: 200 of title, links and cards above the section, its first row 150 into it, the bar 80
    // below: (900 - 16 - 24 - 350 - 80) / 50 = 8.6, where the section alone would say 12.
    box(section, 216, 150 + 50 + 80);
    box(row, 366, 50);
    expect(measureFitPageSize(section)).toBe(8);
  });

  // NOTE: fazer-ai/projects#985. The Admin's agents and keys draws its page twice, a list for a phone
  // and a table for a laptop, one hidden by CSS: the hidden rows have no height, and counted they halve
  // the mean, so twice the rows that fit were asked for.
  test("counts only the rows on screen, never the hidden copy of the page", () => {
    const main = document.createElement("main");
    main.style.overflowY = "auto";
    Object.defineProperty(main, "clientHeight", { value: 600 });
    main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const section = document.createElement("div");
    const hidden = [0, 1].map(() => {
      const row = document.createElement("li");
      row.setAttribute("data-page-row", "");
      section.append(row);
      return row;
    });
    const shown = [0, 1].map(() => {
      const row = document.createElement("tbody");
      row.setAttribute("data-page-row", "");
      section.append(row);
      return row;
    });
    main.append(section);
    document.body.append(main);
    // NOTE: (600 - 100 - 0) / 100 = 5 rows of 100; with the hidden ones the mean would read 50 and 10.
    for (const row of hidden) box(row, 0, 0);
    box(section, 0, 100 + 200);
    box(shown[0] as HTMLElement, 100, 100);
    box(shown[1] as HTMLElement, 200, 100);
    expect(measureFitPageSize(section, { min: 1 })).toBe(5);
  });

  // NOTE: fazer-ai/projects#985 (PR#986 r25). The deletions measure the list inside their card: the
  // card's padding and border below the list end the page too, or the last row fits and the card
  // still scrolls.
  test("the box given as the bottom ends the page, not the section", () => {
    const main = document.createElement("main");
    main.style.overflowY = "auto";
    Object.defineProperty(main, "clientHeight", { value: 600 });
    main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const card = document.createElement("div");
    const section = document.createElement("div");
    const row = document.createElement("div");
    row.setAttribute("data-page-row", "");
    section.append(row);
    card.append(section);
    main.append(card);
    document.body.append(main);
    // NOTE: the first row at 100, rows of 50, the list ends with its last row and the card 30 below:
    // (600 - 100 - 30) / 50 = 9.4, where the list alone says (600 - 100) / 50 = 10.
    box(section, 50, 50 + 50);
    box(row, 100, 50);
    box(card, 0, 150 + 30);
    expect(measureFitPageSize(section)).toBe(10);
    expect(measureFitPageSize(section, { bottom: card })).toBe(9);
  });

  test("nothing to measure with no row on screen", () => {
    const section = document.createElement("div");
    document.body.append(section);
    expect(measureFitPageSize(section)).toBeNull();
  });
});

describe("useFitPageSize", () => {
  // NOTE: Codex r20 on #971. A tall last row makes the mean of a smaller page say the whole list
  // fits; if the bar losing its buttons let the page grow back, the two sizes were read in turn
  // forever. A change of layout only makes the page smaller; a resize measures both ways.
  test("a change of layout never makes the page bigger, a resize does", async () => {
    const main = document.createElement("main");
    main.style.overflowY = "auto";
    Object.defineProperty(main, "clientHeight", { value: 600 });
    const section = document.createElement("div");
    const row = document.createElement("div");
    row.setAttribute("data-page-row", "");
    section.append(row);
    main.append(section);
    document.body.append(main);
    let rowHeight = 50;
    const lay = () => {
      box(section, 0, 100 + rowHeight);
      box(row, 100, rowHeight);
    };
    lay();
    const ref = { current: section };
    const { result, rerender } = renderHook(
      ({ layout }) => useFitPageSize(ref, { ready: true, fallback: 5, layout }),
      { initialProps: { layout: false } },
    );
    // NOTE: (600 - 100) / 50 = 10.
    expect(result.current).toBe(10);
    rowHeight = 25;
    lay();
    rerender({ layout: true });
    expect(result.current).toBe(10);
    rowHeight = 100;
    lay();
    rerender({ layout: false });
    expect(result.current).toBe(5);
    rowHeight = 25;
    lay();
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
      await new Promise((resolve) =>
        setTimeout(resolve, FIT_PAGE_DEBOUNCE_MS + 30),
      );
    });
    expect(result.current).toBe(20);
  });

  // NOTE: Codex r17 on #986. The deletion form's reason dragged taller pushes the list down without
  // resizing the window, the scroll area or the list's width: the page measures again when the list
  // moves down the content, and a resize of the content that does not move it measures nothing.
  test("measures again when what stands above the section moves it, and not on a resize that does not", async () => {
    const callbacks: (() => void)[] = [];
    const observed: Element[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        callbacks.push(callback);
      }
      observe(element: Element) {
        observed.push(element);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const main = document.createElement("main");
      main.style.overflowY = "auto";
      Object.defineProperty(main, "clientHeight", { value: 600 });
      main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
      const content = document.createElement("div");
      const section = document.createElement("div");
      const row = document.createElement("div");
      row.setAttribute("data-page-row", "");
      section.append(row);
      content.append(section);
      main.append(content);
      document.body.append(main);
      let formHeight = 0;
      const lay = () => {
        box(section, formHeight, 150);
        box(row, formHeight + 100, 50);
      };
      lay();
      const ref = { current: section };
      const { result } = renderHook(() =>
        useFitPageSize(ref, { ready: true, fallback: 5 }),
      );
      // NOTE: (600 - 100) / 50 = 10.
      expect(result.current).toBe(10);
      expect(observed).toContain(content);
      const notify = async () => {
        await act(async () => {
          for (const callback of callbacks) callback();
          await new Promise((resolve) =>
            setTimeout(resolve, FIT_PAGE_DEBOUNCE_MS + 30),
          );
        });
      };
      // NOTE: the observer's first delivery, with nothing moved, measures nothing.
      await notify();
      // NOTE: the rows grow, the section stays where it was: nothing to measure again.
      box(row, 100, 25);
      await notify();
      expect(result.current).toBe(10);
      // NOTE: the form above grows by 200: (600 - 300) / 50 = 6.
      formHeight = 200;
      lay();
      await notify();
      expect(result.current).toBe(6);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  // NOTE: Codex r22 on #986. What stands above the list may change before the observer's first
  // delivery (the stats cards over the users table landing after its rows): that delivery measures.
  test("a move before the observer's first delivery measures again", async () => {
    const callbacks: (() => void)[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(callback: () => void) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const main = document.createElement("main");
      main.style.overflowY = "auto";
      Object.defineProperty(main, "clientHeight", { value: 600 });
      main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
      const section = document.createElement("div");
      const row = document.createElement("div");
      row.setAttribute("data-page-row", "");
      section.append(row);
      main.append(section);
      document.body.append(main);
      box(section, 0, 150);
      box(row, 100, 50);
      const ref = { current: section };
      const { result } = renderHook(() =>
        useFitPageSize(ref, { ready: true, fallback: 5 }),
      );
      expect(result.current).toBe(10);
      box(section, 200, 150);
      box(row, 300, 50);
      await act(async () => {
        for (const callback of callbacks) callback();
        await new Promise((resolve) =>
          setTimeout(resolve, FIT_PAGE_DEBOUNCE_MS + 30),
        );
      });
      // NOTE: (600 - 300) / 50 = 6.
      expect(result.current).toBe(6);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  // NOTE: fazer-ai/projects#997 (PR#996 r29). The Admin's agents swap their card for a notice on a
  // refusal and draw a new card when a read succeeds, with `ready` true throughout: the observer moves
  // to the new node, and a resize of it measures the page again.
  test("follows the section to a new node while ready holds", async () => {
    const observers: { callback: () => void; observed: Element[] }[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      private entry: { callback: () => void; observed: Element[] };
      constructor(callback: () => void) {
        this.entry = { callback, observed: [] };
        observers.push(this.entry);
      }
      observe(element: Element) {
        this.entry.observed.push(element);
      }
      unobserve() {}
      disconnect() {
        this.entry.observed = [];
      }
    } as unknown as typeof ResizeObserver;
    try {
      const main = document.createElement("main");
      main.style.overflowY = "auto";
      Object.defineProperty(main, "clientHeight", { value: 600 });
      main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
      document.body.append(main);
      const sectionWith = (rowHeight: number, width: number) => {
        const section = document.createElement("div");
        const row = document.createElement("div");
        row.setAttribute("data-page-row", "");
        section.append(row);
        Object.defineProperty(section, "clientWidth", {
          configurable: true,
          get: () => width,
        });
        box(section, 0, 100 + rowHeight);
        box(row, 100, rowHeight);
        return { section, row };
      };
      const first = sectionWith(50, 800);
      main.append(first.section);
      const ref: { current: HTMLElement | null } = { current: first.section };
      const { result, rerender } = renderHook(() =>
        useFitPageSize(ref, { ready: true, fallback: 5 }),
      );
      expect(result.current).toBe(10);
      // NOTE: the card leaves and a new one is drawn, rows of 25 px: (600 - 100) / 25 = 20 once measured.
      first.section.remove();
      let width = 800;
      const second = sectionWith(25, 800);
      Object.defineProperty(second.section, "clientWidth", {
        configurable: true,
        get: () => width,
      });
      main.append(second.section);
      ref.current = second.section;
      rerender();
      // NOTE: the new card is measured as it lands: (600 - 100) / 25 = 20 (Codex r5 on #1001).
      expect(result.current).toBe(20);
      const live = observers.filter((entry) =>
        entry.observed.includes(second.section),
      );
      expect(live).toHaveLength(1);
      // NOTE: the sidebar dragged: the new card is narrower and its rows wrap to 50 px, and the page is
      // measured again: (600 - 100) / 50 = 10.
      width = 600;
      box(second.section, 0, 150);
      box(second.row, 100, 50);
      await act(async () => {
        for (const entry of live) entry.callback();
        await new Promise((resolve) =>
          setTimeout(resolve, FIT_PAGE_DEBOUNCE_MS + 30),
        );
      });
      expect(result.current).toBe(10);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  // NOTE: Codex r8 on #1001. React may keep the same card for the notice and the list, detaching the ref
  // in between: the node that comes back is measured as if it were new.
  test("measures the section again when the same node comes back after leaving", () => {
    const main = document.createElement("main");
    main.style.overflowY = "auto";
    Object.defineProperty(main, "clientHeight", { value: 600 });
    main.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const section = document.createElement("div");
    const row = document.createElement("div");
    row.setAttribute("data-page-row", "");
    section.append(row);
    main.append(section);
    document.body.append(main);
    box(section, 0, 150);
    box(row, 100, 50);
    const ref: { current: HTMLElement | null } = { current: section };
    const { result, rerender } = renderHook(() =>
      useFitPageSize(ref, { ready: true, fallback: 5 }),
    );
    expect(result.current).toBe(10);
    ref.current = null;
    rerender();
    // NOTE: the window changed while it was away: rows of 25 px now, (600 - 100) / 25 = 20.
    box(section, 0, 125);
    box(row, 100, 25);
    ref.current = section;
    rerender();
    expect(result.current).toBe(20);
  });
});
