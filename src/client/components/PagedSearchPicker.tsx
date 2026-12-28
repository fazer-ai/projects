import { Search, SearchX } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/client/lib/utils";
import { Button } from "./Button";
import { EmptyState } from "./EmptyState";
import { Input } from "./Input";
import { Pagination } from "./Pagination";
import { Skeleton } from "./Skeleton";

export interface PickerPage<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

// NOTE: #1103, one record chosen out of a list too long to show whole: a search box over pages read
// from the server, each row a radio, the choice kept while the search or the page changes. The
// search waits a moment after the last key, and a read that lands after a newer one is dropped.
export function PagedSearchPicker<T>({
  label,
  searchLabel,
  load,
  itemKey,
  renderItem,
  value,
  onChange,
  emptyTitle,
  noun,
  disabled = false,
}: {
  label: string;
  searchLabel: string;
  load: (q: string, page: number) => Promise<PickerPage<T> | null>;
  itemKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  value: string | null;
  onChange: (key: string) => void;
  emptyTitle: string;
  // NOTE: what the list holds, in the plural of the count it is given, drawn after the total.
  noun?: (count: number) => string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const name = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<PickerPage<T> | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    void attempt;
    let live = true;
    setLoading(true);
    const timer = setTimeout(async () => {
      try {
        const next = await loadRef.current(q.trim(), page);
        if (!live) return;
        setFailed(next === null);
        if (next) setResult(next);
      } catch {
        if (live) setFailed(true);
      } finally {
        if (live) setLoading(false);
      }
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q, page, attempt]);

  const clear = () => {
    setQ("");
    setPage(1);
    searchRef.current?.focus();
  };

  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-2">
      <legend className="text-text-primary mb-1 text-sm font-medium">
        {label}
      </legend>
      <div className="relative">
        <Input
          ref={searchRef}
          type="search"
          aria-label={searchLabel}
          placeholder={searchLabel}
          value={q}
          onChange={(event) => {
            setQ(event.target.value);
            setPage(1);
          }}
          className="pl-8"
        />
        {/* NOTE: after the field, whose wrapper is positioned too and would paint over it. */}
        <Search
          className="text-text-muted pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2"
          aria-hidden="true"
        />
      </div>
      {result === null && loading ? (
        <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      ) : result === null || (failed && result.total === 0) ? (
        <div role="alert" className="flex flex-col items-start gap-2">
          <p className="text-error text-sm">
            {t("common.loadError", "Could not load data.")}
          </p>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      ) : result.total === 0 ? (
        <EmptyState
          compact
          icon={SearchX}
          title={emptyTitle}
          action={
            q.trim() ? (
              <Button variant="secondary" size="sm" onClick={clear}>
                {t("common.clearSearch", "Clear search")}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <ul
            className={cn(
              "border-border divide-border divide-y overflow-hidden rounded-md border",
              { "opacity-60": loading },
            )}
            aria-busy={loading}
          >
            {result.items.map((item) => {
              const key = itemKey(item);
              return (
                <li key={key}>
                  <label className="hover:bg-bg-hover has-[:checked]:bg-bg-tertiary flex min-w-0 items-start gap-2 px-3 py-2 text-sm">
                    <input
                      type="radio"
                      name={name}
                      value={key}
                      checked={value === key}
                      onChange={() => onChange(key)}
                      className="accent-accent-solid mt-0.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1">{renderItem(item)}</span>
                  </label>
                </li>
              );
            })}
          </ul>
          {/* NOTE: a single page needs no bar: its lone range only adds a line. */}
          {(result.totalPages > 1 || failed) && (
            <Pagination
              page={result.page}
              pageSize={result.pageSize}
              total={result.total}
              totalPages={result.totalPages}
              onPageChange={setPage}
              busy={loading}
              failed={failed}
              onRetry={() => setAttempt((n) => n + 1)}
              noun={noun?.(result.total)}
            />
          )}
        </>
      )}
    </fieldset>
  );
}
