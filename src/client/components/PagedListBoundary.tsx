import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  FIT_PAGE_DEBOUNCE_MS,
  pageRowsOf,
} from "@/client/hooks/useFitPageSize";
import type { PagedList } from "@/client/hooks/usePagedList";
import { cn } from "@/client/lib/utils";
import { DataBoundary } from "./DataBoundary";
import { Pagination } from "./Pagination";

// NOTE: fazer-ai/projects#957 (docs/pagination.md). A table paged by number (`usePagedList`) on screen:
// `<DataBoundary>` for the first page (skeleton, error with retry, empty state), then the rows inside
// `<PagedRows>`. The bar is not here: it sits at the top of the table, beside its search, where the
// screen puts `<PagedListBar>`.
export function PagedListBoundary<T, M>({
  list,
  skeleton,
  empty,
  bare,
  errorLabel,
  measureKey,
  children,
}: {
  list: PagedList<T, M>;
  skeleton?: ReactNode;
  empty?: ReactNode;
  // NOTE: the list already sits in a card: see `DataBoundary`.
  bare?: boolean;
  errorLabel?: string;
  // NOTE: what changes the rows' height with the same page (a filter that shows more of each row):
  // the full page measured before it no longer holds (Codex r10 on #996).
  measureKey?: string;
  children: ReactNode;
}) {
  return (
    <DataBoundary
      loading={list.loading}
      // NOTE: a failed read with nothing on screen is an error with a retry, even after an earlier page
      // loaded empty: "nothing here" would hide that the list could not be read (Codex r5 on #971).
      error={list.error !== null && (!list.loaded || list.items.length === 0)}
      errorStatus={list.error?.status ?? null}
      errorLabel={errorLabel}
      onRetry={list.retry}
      retrying={list.fetching}
      isEmpty={list.items.length === 0}
      skeleton={skeleton}
      empty={empty}
      bare={bare}
    >
      <PagedRows list={list} measureKey={measureKey}>
        {children}
      </PagedRows>
    </DataBoundary>
  );
}

// NOTE: the bar of a table paged by number. A change of page that fails keeps the rows of the page
// before and says so in the bar, whose controls retry by asking again. Drawn only over rows of the
// current search or tab: the range and the numbers of the one before would ask for its pages (Codex
// r9 on #971), and a first read that failed has its retry in the boundary already.
export function PagedListBar<T, M>({
  list,
  label,
  noun,
  reportFailure = true,
  className,
}: {
  list: PagedList<T, M>;
  label?: string;
  // NOTE: the plural of what the list holds for a count ("users"), drawn after the total.
  noun?: (count: number) => string;
  // NOTE: false when the section around it already says the read failed and offers the retry, so one
  // failure is announced once (Codex r6 on #971).
  reportFailure?: boolean;
  className?: string;
}) {
  if (!list.loaded || list.items.length === 0) return null;
  return (
    <Pagination
      page={list.page}
      pageSize={list.pageSize}
      total={list.total}
      totalPages={list.totalPages}
      onPageChange={list.goTo}
      busy={list.changing}
      retrying={list.fetching}
      failed={reportFailure && list.error !== null}
      failedStatus={list.error?.status ?? null}
      onRetry={() => void list.retry()}
      label={label}
      noun={noun?.(list.total)}
      className={className}
    />
  );
}

// NOTE: what the rows' box is drawn at: the tallest full page drawn under this size, so the last page,
// or a full page of shorter rows, leaves room at the bottom instead of pulling up what follows the
// table. A page that is not full, under a size whose full page was not drawn yet, is estimated from
// its own rows (its box, less its rows, plus `pageSize` rows of their mean height).
export function reservedRowsHeight(input: {
  pageSize: number;
  natural: number;
  rowHeights: number[];
  measuredFull: { pageSize: number; height: number } | null;
}): number | null {
  const { pageSize, natural, rowHeights, measuredFull } = input;
  if (rowHeights.length === 0) return null;
  const full = measuredFull?.pageSize === pageSize ? measuredFull.height : 0;
  if (rowHeights.length >= pageSize) return Math.max(natural, full);
  if (full > 0) return full;
  const sum = rowHeights.reduce((total, height) => total + height, 0);
  return natural - sum + (pageSize * sum) / rowHeights.length;
}

// NOTE: the attribute of a filler row (`<PageFillerRows>`), which the measures leave out.
export const PAGE_FILLER_ATTRIBUTE = "data-page-filler";

// NOTE: how many filler rows the last page draws below its rows, and the height of each. A last page
// of a list with more than one page draws one per row it lacks, so the room a full page holds shows
// that the list ends there instead of a blank gap; a list that fits one page draws none.
export function fillerRowCount(input: {
  totalPages: number;
  pageSize: number;
  rows: number;
}): number {
  const { totalPages, pageSize, rows } = input;
  return totalPages > 1 && rows > 0 && rows < pageSize ? pageSize - rows : 0;
}

// NOTE: `labelMin` is the least height that holds a line of text with room around it, in the reader's
// own text size (1.5rem), so a larger browser font raises it (Codex r16 on #971).
const PageFillerContext = createContext<{
  count: number;
  height: number | null;
  labelMin: number;
}>({ count: 0, height: null, labelMin: 24 });

// NOTE: the dash of an empty cell, as in a spreadsheet: the faintest text color of the theme, still
// readable on the dark one.
const EMPTY_CELL = "\u2014";
export function FillerDash({ className }: { className?: string }) {
  return (
    <span className={cn("text-text-placeholder", className)}>{EMPTY_CELL}</span>
  );
}

// NOTE: the filler rows of the last page, placed by the screen after its rows: `as="tr"` inside a
// table's body, one cell per column (`columns`) with a dash where the column's content starts, so the
// grid runs on as empty cells. `as="li"` or `as="div"` in a list, with `fields` drawing a dash in the
// place of each field a row shows (its date, state, action), so an empty row has the shape of a real
// one (Gabriel's option B on #971). Their border is fainter than the real rows', with no motion, no
// click, and hidden from assistive tech. A filler too short for a line of text holds no dash (Codex r15
// on #971).
export function PageFillerRows({
  as,
  columns = 1,
  fields,
  className,
}: {
  as: "tr" | "li" | "div";
  columns?: number;
  fields?: ReactNode;
  className?: string;
}) {
  const { count, height, labelMin } = useContext(PageFillerContext);
  if (count === 0 || height === 0) return null;
  const style = height ? { height } : undefined;
  const slots = Array.from({ length: count }, (_, index) => index);
  const roomy = height === null || height >= labelMin;
  if (as === "tr")
    return slots.map((index) => (
      <tr
        key={index}
        data-page-filler=""
        aria-hidden
        className={cn(
          "pointer-events-none border-b border-border/25 select-none",
          className,
        )}
      >
        {Array.from({ length: columns }, (_, column) => (
          // NOTE: the height on the cells, as a row's cells set theirs; on the row a collapsed border
          // is added to it.
          <td
            // biome-ignore lint/suspicious/noArrayIndexKey: the columns of a filler never reorder
            key={column}
            className="overflow-hidden px-2 py-0 align-middle"
            style={style}
          >
            {roomy && <FillerDash />}
          </td>
        ))}
      </tr>
    ));
  const Tag = as;
  return slots.map((index) => (
    <Tag
      key={index}
      data-page-filler=""
      aria-hidden
      style={style}
      className={cn(
        "pointer-events-none flex items-center overflow-hidden border-border/40 select-none",
        className,
      )}
    >
      {roomy && fields}
    </Tag>
  ));
}

// NOTE: the box around a page of rows (each marked `data-page-row`). It holds a full page's height when
// there is more than one page (`reservedRowsHeight`), and while a change of page is in flight it dims
// the rows on screen and takes no click or focus (`inert`), with nothing swapped for a spinner, so the
// table never collapses and the bar above keeps the keyboard's focus.
export function PagedRows<T, M>({
  list,
  className,
  measureKey,
  children,
}: {
  list: PagedList<T, M>;
  className?: string;
  measureKey?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const fullRef = useRef<{ pageSize: number; height: number } | null>(null);
  const measuredForRef = useRef(measureKey);
  const [minHeight, setMinHeight] = useState<number | null>(null);
  const [fillerHeight, setFillerHeight] = useState<number | null>(null);
  const [labelMin, setLabelMin] = useState(24);
  const fillers = fillerRowCount({
    totalPages: list.totalPages,
    pageSize: list.pageSize,
    rows: list.items.length,
  });
  // NOTE: rows wrap differently at another width: the full page measured there no longer holds
  // (Codex r9 on #971).
  const [width, setWidth] = useState(0);
  const paged = list.totalPages > 1;

  useEffect(() => {
    const box = ref.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    // NOTE: once the resize settles, not on every frame of a sidebar's drag (Codex r10 on #971).
    // NOTE: the first width is taken as it is, with nothing measured thrown away (Codex r11 on #971).
    let timer: ReturnType<typeof setTimeout> | undefined;
    let seen = 0;
    const observer = new ResizeObserver(() => {
      const now = Math.round(box.getBoundingClientRect().width);
      if (seen === 0) {
        seen = now;
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        const settled = Math.round(box.getBoundingClientRect().width);
        if (settled === seen) return;
        seen = settled;
        fullRef.current = null;
        setWidth(settled);
      }, FIT_PAGE_DEBOUNCE_MS);
    });
    observer.observe(box);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: measured again for each page drawn
  useLayoutEffect(() => {
    const box = ref.current;
    if (measuredForRef.current !== measureKey) {
      measuredForRef.current = measureKey;
      fullRef.current = null;
    }
    if (!box || !paged) {
      setMinHeight(null);
      return;
    }
    const held = box.style.minHeight;
    box.style.minHeight = "";
    // NOTE: the rows' own height, the filler rows left out: they are drawn to fill what remains.
    const fillerNodes = [
      ...box.querySelectorAll<HTMLElement>(`[${PAGE_FILLER_ATTRIBUTE}]`),
    ];
    const natural =
      box.getBoundingClientRect().height -
      fillerNodes.reduce(
        (sum, node) => sum + node.getBoundingClientRect().height,
        0,
      );
    box.style.minHeight = held;
    const rowHeights = pageRowsOf(box).map(
      (row) => row.getBoundingClientRect().height,
    );
    // NOTE: no layout (a test without a browser): nothing to hold.
    if (!(natural > 0)) return;
    if (rowHeights.length >= list.pageSize) {
      const kept = fullRef.current;
      fullRef.current = {
        pageSize: list.pageSize,
        height:
          kept?.pageSize === list.pageSize
            ? Math.max(kept.height, natural)
            : natural,
      };
    }
    const reserved = reservedRowsHeight({
      pageSize: list.pageSize,
      natural,
      rowHeights,
      measuredFull: fullRef.current,
    });
    setMinHeight(reserved);
    // NOTE: each filler row is as tall as a row of this page, the grid's own height (the median, so
    // one row that wraps to two lines does not set it), but no taller than its share of the room
    // left below the rows: tall rows on the last page never make it taller than a full page. With no
    // room left there is no gap to fill, and no filler (Codex r14 on #971).
    const rem =
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
      16;
    setLabelMin(1.5 * rem);
    const sorted = [...rowHeights].sort((a, b) => a - b);
    const median = sorted[Math.floor((sorted.length - 1) / 2)];
    const room = reserved === null ? 0 : reserved - natural;
    setFillerHeight(
      fillers > 0 && median !== undefined
        ? Math.max(0, Math.min(median, room / fillers))
        : null,
    );
  }, [list.items, list.pageSize, paged, width, fillers, measureKey]);

  return (
    <div
      ref={ref}
      data-page-rows=""
      aria-busy={list.changing || undefined}
      inert={list.changing || undefined}
      style={paged && minHeight ? { minHeight } : undefined}
      className={cn(
        "transition-opacity",
        { "pointer-events-none opacity-50": list.changing },
        className,
      )}
    >
      <PageFillerContext.Provider
        value={{ count: fillers, height: fillerHeight, labelMin }}
      >
        {children}
      </PageFillerContext.Provider>
    </div>
  );
}
