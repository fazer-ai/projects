import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

// NOTE: fazer-ai/projects#957 (docs/pagination.md). How many rows of a table fit on screen as the page
// is drawn: what is left of the scroll area once everything above the first row (the page's title,
// what stands over the table, its own header and its pagination bar) and the part of the section
// below the last row are taken,
// divided by the height of a row, between `min` and `max`. The height is the mean of the rows on
// screen: the tallest one (an export that failed carries its error) left half the screen empty, and a
// page with more tall rows than the one measured can still end a little below the fold.
export const FIT_PAGE_MIN = 5;
export const FIT_PAGE_MAX = 50;
export const FIT_PAGE_DEBOUNCE_MS = 150;
// NOTE: the attribute a table puts on each row, so the measure finds them whatever the markup.
export const PAGE_ROW_ATTRIBUTE = "data-page-row";

// NOTE: fazer-ai/projects#985. The rows on screen: a table that draws its page twice, a list on a phone
// and a table on a laptop told apart by CSS (the Admin's agents and keys), has the hidden one's rows
// at no height, which would halve the mean and count each row twice.
export function pageRowsOf(root: ParentNode): HTMLElement[] {
  return [
    ...root.querySelectorAll<HTMLElement>(`[${PAGE_ROW_ATTRIBUTE}]`),
  ].filter((row) => row.getBoundingClientRect().height > 0);
}

export function fitPageSize(input: {
  // NOTE: the height of the scroll area's content box, without its padding.
  available: number;
  // NOTE: the section above its first row: its title, its search, a table header.
  above: number;
  // NOTE: the section below its last row: the pagination bar and the section's own padding.
  below: number;
  rowHeight: number;
  min?: number;
  max?: number;
}): number {
  const min = input.min ?? FIT_PAGE_MIN;
  const max = input.max ?? FIT_PAGE_MAX;
  if (!(input.rowHeight > 0)) return min;
  const rows = Math.floor(
    (input.available - input.above - input.below) / input.rowHeight,
  );
  return Math.min(max, Math.max(min, rows));
}

// NOTE: the app's scroll area first: an `overflow-x: auto` ancestor computes `overflow-y: auto` too,
// and would pass for the scroll area while it is only as tall as its content.
function scrollAreaOf(element: HTMLElement): HTMLElement | null {
  const main = element.closest<HTMLElement>("#main-content");
  if (main) return main;
  for (
    let node = element.parentElement;
    node && node !== document.body;
    node = node.parentElement
  ) {
    const { overflowY } = getComputedStyle(node);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      node.clientHeight > 0
    )
      return node;
  }
  return null;
}

// NOTE: where the scroll area's content starts (inside its padding), in screen coordinates as if it
// were scrolled to the top; the window's when the page itself scrolls.
function contentTopOf(area: HTMLElement | null): number {
  if (!area) return -window.scrollY;
  const paddingTop = Number.parseFloat(getComputedStyle(area).paddingTop) || 0;
  return area.getBoundingClientRect().top + paddingTop - area.scrollTop;
}

// NOTE: the measure, read from the section's layout; null when there is nothing to measure yet (no row
// on screen, or no layout at all, as in a test without a browser).
export function measureFitPageSize(
  section: HTMLElement,
  bounds: { min?: number; max?: number; bottom?: HTMLElement | null } = {},
): number | null {
  const rows = pageRowsOf(section);
  const first = rows[0];
  const last = rows.at(-1);
  if (!first || !last) return null;
  const rowHeight =
    rows.reduce((sum, row) => sum + row.getBoundingClientRect().height, 0) /
    rows.length;
  if (!(rowHeight > 0)) return null;
  const area = scrollAreaOf(section);
  let available: number;
  // NOTE: fazer-ai/projects#703, the template's #684. Where the scroll area's content starts, in screen
  // coordinates as if it were scrolled to the top. Everything above the first row counts, the page's
  // title, the Admin's section links and the cards over the table included, so a full page fits the
  // screen as it is drawn: measured from the section's own top, the users' subpage asked for 12 rows
  // at 1440x900 and the last one ended at 1005 px (verifier on #986).
  if (area) {
    const style = getComputedStyle(area);
    available =
      area.clientHeight -
      (Number.parseFloat(style.paddingTop) || 0) -
      (Number.parseFloat(style.paddingBottom) || 0);
  } else {
    available = window.visualViewport?.height ?? window.innerHeight;
  }
  const contentTop = contentTopOf(area);
  // NOTE: fazer-ai/projects#985. What ends the page below the rows: the section, or the card around it
  // when the section is only the list inside the card (the deletions, under their form), so the card's
  // padding and border are counted too.
  const box = (bounds.bottom ?? section).getBoundingClientRect();
  // NOTE: the rows' box (`<PagedRows>`) may hold a full page's height below a last page that is not
  // full: what is below the rows is what is below that box, its empty room counted as rows.
  const rowsBox = section.querySelector<HTMLElement>("[data-page-rows]");
  const rowsBottom = Math.max(
    last.getBoundingClientRect().bottom,
    rowsBox?.getBoundingClientRect().bottom ?? 0,
  );
  return fitPageSize({
    available,
    above: first.getBoundingClientRect().top - contentTop,
    below: box.bottom - rowsBottom,
    rowHeight,
    min: bounds.min,
    max: bounds.max,
  });
}

// NOTE: the page size of a table that fits the screen: `fallback` until rows are on screen, then
// measured once they are (`ready`), again when `layout` changes (the bar gains its page buttons), and
// again after a resize of the window, of the scroll area's height or of the section's width (the
// sidebar dragged or collapsed, a row that stacks below a width) settles. A measure that cannot be
// taken keeps the size it had.
export function useFitPageSize(
  sectionRef: RefObject<HTMLElement | null>,
  options: {
    ready: boolean;
    fallback: number;
    layout?: unknown;
    min?: number;
    max?: number;
    // NOTE: the box whose bottom ends the page, when it is not the section (`measureFitPageSize`).
    bottomRef?: RefObject<HTMLElement | null>;
  },
): number {
  const { ready, fallback, layout, min, max, bottomRef } = options;
  const [size, setSize] = useState(fallback);
  const measure = useCallback(
    (grow = true) => {
      const section = sectionRef.current;
      if (!section) return;
      const next = measureFitPageSize(section, {
        min,
        max,
        bottom: bottomRef?.current,
      });
      if (next === null) return;
      setSize((current) => (grow || next < current ? next : current));
    },
    [sectionRef, min, max, bottomRef],
  );

  // NOTE: a change of layout (the bar gaining or losing its page buttons) only ever makes the page
  // smaller: a page that grew back would lose the bar's buttons again and the two sizes would be read
  // in turn forever (a tall last row makes the mean of a smaller page say the whole list fits). A
  // resize or new rows on screen measure both ways (Codex r20 on #971).
  const readyRef = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `layout` is the trigger, not an input
  useEffect(() => {
    if (!ready) {
      readyRef.current = false;
      return;
    }
    measure(!readyRef.current);
    readyRef.current = true;
  }, [ready, layout, measure]);

  // NOTE: fazer-ai/projects#997. The node the observer watches, read after every render: a section that
  // swaps its node while `ready` holds (the Admin's agents, whose card a refusal replaces with a notice
  // and a successful read brings back) would leave the observer on the node that left, and a resize
  // after that would never measure the page again.
  const [section, setSection] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (sectionRef.current !== section) setSection(sectionRef.current);
  });
  // NOTE: a node that replaces another is measured once (with growth): the window may have changed
  // while the old one was away, and the observer's first delivery compares against the new node's own
  // geometry, so it would see nothing to measure (Codex r5 on #1001).
  // A node that comes back after leaving (React may reuse the same card for the notice and the list,
  // detaching the ref in between) counts the same (Codex r8 on #1001).
  const previousRef = useRef<HTMLElement | null>(null);
  const hadNodeRef = useRef(false);
  useEffect(() => {
    const before = previousRef.current;
    previousRef.current = section;
    if (ready && section && before !== section && hadNodeRef.current) measure();
    if (section) hadNodeRef.current = true;
  }, [ready, section, measure]);

  useEffect(() => {
    if (!ready) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onResize = () => {
      clearTimeout(timer);
      timer = setTimeout(measure, FIT_PAGE_DEBOUNCE_MS);
    };
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    const area = section ? scrollAreaOf(section) : null;
    // NOTE: only the section's width, the scroll area's height and how far down the content the
    // section starts: the section's own height follows the page size, and observing it would measure
    // again on every page. The last one moves when what stands above the list changes height (the
    // deletion form's reason dragged taller), which resizes the content but neither of the others;
    // so the content is observed too, and a resize there counts only when it moved the section
    // (Codex r17 on #986).
    // NOTE: the geometry of the measure just taken, so a change before the observer's first delivery
    // (the stats cards above the users landing after the rows) measures again (Codex r22 on #986).
    const geometry = () => ({
      width: section?.clientWidth ?? 0,
      height: area?.clientHeight ?? 0,
      top: section
        ? Math.round(section.getBoundingClientRect().top - contentTopOf(area))
        : 0,
    });
    let seen = geometry();
    let content: Element | null = section;
    while (content && content.parentElement !== area) {
      content = content.parentElement;
    }
    if (!area) content = null;
    const observer =
      typeof ResizeObserver === "undefined" || !section
        ? null
        : new ResizeObserver(() => {
            const now = geometry();
            const changed =
              now.width !== seen.width ||
              now.height !== seen.height ||
              now.top !== seen.top;
            seen = now;
            if (changed) onResize();
          });
    if (observer && section) {
      observer.observe(section);
      if (area) observer.observe(area);
      if (content) observer.observe(content);
    }
    return () => {
      clearTimeout(timer);
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
  }, [ready, section, measure]);

  return size;
}
