import { ChevronLeft, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn, loadErrorMessage } from "@/client/lib/utils";
import { Button } from "./Button";

// NOTE: fazer-ai/projects#957 (docs/pagination.md). The pages of a table, as the numbers to draw: the
// first and the last always, the current one with one on each side, and an ellipsis for every gap of
// more than one page (a gap of exactly one draws that page, never an ellipsis standing for one number).
// Seven entries at most, so the bar keeps its width wherever the person is.
// NOTE: a mark, not a word: drawn hidden from assistive technology, which reads the page numbers.
const ELLIPSIS = "\u2026";

export type PageEntry = number | "gap-start" | "gap-end";

export function pageEntries(page: number, totalPages: number): PageEntry[] {
  if (totalPages <= 7)
    return Array.from({ length: totalPages }, (_, index) => index + 1);
  const current = Math.min(Math.max(1, page), totalPages);
  // NOTE: near an end the window slides inward, so the bar always shows five numbers and two marks
  // at most, and the current page never sits next to an ellipsis that hides its neighbour.
  let from = Math.max(2, Math.min(current - 1, totalPages - 4));
  let to = Math.min(totalPages - 1, Math.max(current + 1, 5));
  if (from === 3) from = 2;
  if (to === totalPages - 2) to = totalPages - 1;
  const entries: PageEntry[] = [1];
  if (from > 2) entries.push("gap-start");
  for (let number = from; number <= to; number++) entries.push(number);
  if (to < totalPages - 1) entries.push("gap-end");
  entries.push(totalPages);
  return entries;
}

// NOTE: the numbers a phone draws (Codex verifier s3 on #971): the first and the last, the current
// one with one on each side, and an ellipsis for any gap, so five numbers at most fit 390 px with a
// touch target of 36 px. Always a subset of `pageEntries`, which a wider screen draws.
export function compactPageNumbers(page: number, totalPages: number): number[] {
  const current = Math.min(Math.max(1, page), totalPages);
  return [...new Set([1, current - 1, current, current + 1, totalPages])]
    .filter((number) => number >= 1 && number <= totalPages)
    .sort((a, b) => a - b);
}

type BarItem =
  | { kind: "page"; number: number; compact: boolean }
  | { kind: "gap"; key: string; wide: boolean; compact: boolean };

// NOTE: one list for both widths, each entry marked with the widths that draw it, so a page number is
// one button in the DOM whatever the screen.
function barItems(page: number, totalPages: number): BarItem[] {
  const compact = new Set(compactPageNumbers(page, totalPages));
  const items: BarItem[] = [];
  let previousWide = 0;
  let previousCompact = 0;
  for (const entry of pageEntries(page, totalPages)) {
    if (typeof entry !== "number") continue;
    const inCompact = compact.has(entry);
    const wideGap = entry - previousWide > 1;
    const compactGap = inCompact && entry - previousCompact > 1;
    if (previousWide > 0 && (wideGap || compactGap))
      items.push({
        kind: "gap",
        key: `gap-${entry}`,
        wide: wideGap,
        compact: compactGap,
      });
    items.push({ kind: "page", number: entry, compact: inCompact });
    previousWide = entry;
    if (inCompact) previousCompact = entry;
  }
  return items;
}

// NOTE: the bar over a table paged by number (`usePagedList`), on one line (Gabriel's option C on
// #971): the count of the list on the left ("199 users", the number standing out and the noun dimmed),
// and on the right the short range ("193–199") next to previous, the page numbers with ellipses and
// next. The page controls are aligned to the right so "Next" never moves: clicking it again and again
// needs no move of the pointer, whatever the numbers and the range read. The bar is laid out by the
// width it gets, never the viewport's (a sidebar dragged wide leaves a narrow table on a wide screen,
// Codex r10 on #971), and by that width only, never by how long its texts read, so a change of page
// never moves the controls: the controls share the count's line from 33rem and take a line of their
// own below it, still at the right, under that. Under 52rem the arrows lose their words and the numbers
// come down to `compactPageNumbers`, each still a button. The short range shows where it fits whatever
// the lists read (a count of "10.000 organizações" and four-digit page numbers, measured in both densities): from 40rem
// beside the compact controls, and from 60rem beside the wide ones, so it is the first to go. The full "X to Y of Z"
// is read to assistive tech. Nothing is drawn for an empty table, and the controls only when there is
// more than one page.
export function Pagination({
  page,
  pageSize,
  total,
  totalPages,
  onPageChange,
  busy = false,
  failed = false,
  failedStatus = null,
  onRetry,
  retrying,
  label,
  noun,
  className,
}: {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  // NOTE: a page is being read: the controls stay where they are and refuse a second click, but are
  // never `disabled`, which would drop the keyboard's focus to the page (`aria-disabled` instead).
  busy?: boolean;
  // NOTE: the last read failed; the rows on screen are still the ones read before.
  failed?: boolean;
  // NOTE: the status of that failure, so a 429 says to wait (Codex r14 on #971).
  failedStatus?: number | null;
  // NOTE: repeats the read that failed, offered next to the failure, so a one-page table whose reload
  // failed after a write still has a way to read it again (Codex r6 on #971).
  onRetry?: () => void;
  // NOTE: the retry is in flight, a reload of the page on screen included, which is not `busy`
  // (Codex r9 on #971). `busy` when left out.
  retrying?: boolean;
  label?: string;
  // NOTE: what the list holds, in the plural of `total` ("users", "exports"), drawn after the count.
  noun?: string;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  if (total === 0) return null;
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(page * pageSize, total);
  const format = new Intl.NumberFormat(i18n.language);
  const go = (wanted: number) => {
    if (busy || wanted === page || wanted < 1 || wanted > totalPages) return;
    onPageChange(wanted);
  };
  // NOTE: refused, but focusable: a control that the click or the keyboard just used keeps the focus
  // while the page loads and after it lands, the last page's "Next" included.
  const refused = (when: boolean) =>
    when ? { "aria-disabled": true as const } : {};
  const control =
    "h-8 min-w-8 px-1! @[52rem]/pager:h-7 @[52rem]/pager:px-2.5! aria-disabled:cursor-default aria-disabled:opacity-50";
  return (
    <div className={cn("@container/pager", className)}>
      <nav
        aria-label={label ?? t("common.pagination.label", "Pages")}
        className="flex flex-wrap items-center gap-x-3 gap-y-1"
      >
        <p className="mr-auto text-sm whitespace-nowrap text-text-muted">
          <span className="font-medium text-text-primary tabular-nums">
            {format.format(total)}
          </span>
          {noun ? ` ${noun}` : null}
        </p>
        <p className="sr-only" aria-live="polite">
          {t(
            "common.pagination.showing",
            "{{first}} to {{last}} of {{total}}",
            {
              first: format.format(first),
              last: format.format(last),
              total: format.format(total),
            },
          )}
        </p>
        {totalPages > 1 && (
          <span
            aria-hidden="true"
            className="hidden text-xs whitespace-nowrap text-text-muted tabular-nums @[40rem]/pager:inline @[52rem]/pager:hidden @[60rem]/pager:inline"
          >
            {t("common.pagination.range", "{{first}}\u2013{{last}}", {
              first: format.format(first),
              last: format.format(last),
            })}
          </span>
        )}
        {totalPages > 1 && (
          // NOTE: on a narrow bar the numbers are 8 steps of the spacing (32 px compact, 38 px comfortable)
          // with no gap and a narrow padding (`px-1!`, over the `px-2.5` of `size="sm"`, which `cn` does
          // not merge), so five of them, two ellipses and the arrows fit the about 300 px a card leaves at
          // 390 px in both densities, on one row.
          <div className="flex max-w-full shrink-0 basis-full flex-nowrap items-center justify-end @[33rem]/pager:basis-auto @[52rem]/pager:gap-1">
            <Button
              variant="ghost"
              size="sm"
              className={cn(control, "@[52rem]/pager:min-w-0")}
              {...refused(busy || page <= 1)}
              onClick={() => go(page - 1)}
              aria-label={t("common.pagination.previous", "Previous page")}
            >
              <ChevronLeft aria-hidden="true" />
              <span className="hidden @[52rem]/pager:inline">
                {t("common.pagination.previousShort", "Previous")}
              </span>
            </Button>
            {/* NOTE: a bar under 18rem (a 320 px phone in the comfortable density) has no room for five
                numbers between the arrows: it says which page of how many, and the arrows move
                (Codex r12 on #971). */}
            <span className="hidden px-2 text-xs whitespace-nowrap text-text-muted tabular-nums @max-[18rem]/pager:inline">
              {t("common.pagination.pageOf", "{{page}} of {{totalPages}}", {
                page: format.format(page),
                totalPages: format.format(totalPages),
              })}
            </span>
            <ol className="flex flex-nowrap items-center justify-end @max-[18rem]/pager:hidden @[52rem]/pager:gap-1">
              {barItems(page, totalPages).map((item) =>
                item.kind === "page" ? (
                  <li
                    key={item.number}
                    className={cn({
                      "hidden @[52rem]/pager:block": !item.compact,
                    })}
                  >
                    <Button
                      variant={item.number === page ? "secondary" : "ghost"}
                      size="sm"
                      className={cn(
                        control,
                        "tabular-nums @[52rem]/pager:min-w-7",
                      )}
                      aria-current={item.number === page ? "page" : undefined}
                      aria-label={t("common.pagination.page", "Page {{page}}", {
                        page: item.number,
                      })}
                      {...refused(busy && item.number !== page)}
                      onClick={() => go(item.number)}
                    >
                      {format.format(item.number)}
                    </Button>
                  </li>
                ) : (
                  <li
                    key={item.key}
                    aria-hidden="true"
                    className={cn(
                      "text-xs text-text-muted @[52rem]/pager:px-1",
                      {
                        "@[52rem]/pager:hidden": !item.wide,
                        "hidden @[52rem]/pager:block": !item.compact,
                      },
                    )}
                  >
                    {ELLIPSIS}
                  </li>
                ),
              )}
            </ol>
            <Button
              variant="ghost"
              size="sm"
              className={cn(control, "@[52rem]/pager:min-w-0")}
              {...refused(busy || page >= totalPages)}
              onClick={() => go(page + 1)}
              aria-label={t("common.pagination.next", "Next page")}
            >
              <span className="hidden @[52rem]/pager:inline">
                {t("common.pagination.nextShort", "Next")}
              </span>
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        )}
        {failed && (
          <div className="flex basis-full items-center justify-end gap-2 text-right text-xs">
            <span role="alert" className="text-error">
              {loadErrorMessage(
                t,
                failedStatus,
                t("common.pagination.failed", "The page could not be loaded."),
              )}
            </span>
            {onRetry && (
              <Button
                variant="ghost"
                size="sm"
                loading={retrying ?? busy}
                onClick={onRetry}
              >
                {t("common.retry", "Retry")}
              </Button>
            )}
          </div>
        )}
      </nav>
    </div>
  );
}
