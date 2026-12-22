import { CheckCircle2, Search, SearchX } from "lucide-react";
import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/client/components/EmptyState";
import { Skeleton } from "@/client/components/Skeleton";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useTypeahead } from "@/client/hooks/useLoadOnOpen";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { CAPTURES_ESCAPE_ATTR } from "@/client/lib/keyboard";
import { useOpenTask } from "@/client/lib/taskLinks";
import { type SearchTask, searchTasksByText } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";

export const SEARCH_DEBOUNCE_MS = 200;
// NOTE: the API matches words (letters and digits); a query without one has nothing to look for.
const SEARCHABLE = /[\p{L}\p{N}]/u;
const LOADING_ROWS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

// NOTE: the box and its results, one implementation for the header and for the popover: each
// place renders its own, so a query typed in one does not follow to the other.
export function TaskSearchField({
  inputRef,
  className,
  revealLoadingAfterMs,
  onChoose,
  stacked = false,
  initialQuery = "",
  seed = null,
  onQueryChange,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  className: string;
  revealLoadingAfterMs: number;
  onChoose?: () => void;
  // NOTE: inside the header's popover (#972) the results sit under the box, in the popover's own
  // flow, and their height is capped by `--search-list-max`, which the popover sets from the room
  // left on screen: a list floating below the box would run off a short viewport, where its last
  // results could not be reached.
  stacked?: boolean;
  // NOTE: the search moving between the header's box and its popover (Codex r2 on #983) carries
  // what was typed: the popover's field starts from `initialQuery`, and the box, which stays
  // mounted, takes a `seed` (a new object each time, so the same text twice still lands).
  initialQuery?: string;
  seed?: { text: string } | null;
  // NOTE: every change of the text, as it happens (not from an effect: choosing a result closes
  // the popover in the same render, and an effect would never report the cleared text).
  onQueryChange?: (text: string) => void;
}) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const listId = useId();
  const openTask = useOpenTask();
  const [query, setQueryState] = useState(initialQuery);
  const reportRef = useRef(onQueryChange);
  reportRef.current = onQueryChange;
  const setQuery = useCallback((text: string) => {
    setQueryState(text);
    reportRef.current?.(text);
  }, []);
  // NOTE: Codex r4 on #983. Text handed in by a `seed` lands in a box nobody is looking at (the
  // header's, hidden under @xl, after the popover closed): it waits there, asking nothing of the
  // API, until the box takes the focus.
  const [dormant, setDormant] = useState(false);
  const dormantRef = useRef(dormant);
  dormantRef.current = dormant;
  useEffect(() => {
    if (!seed) return;
    setQuery(seed.text);
    setDormant(true);
  }, [seed, setQuery]);
  const [results, setResults] = useState<SearchTask[] | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);

  const text = query.trim();
  useEffect(() => {
    const mine = ++seq.current;
    // NOTE: cleared unconditionally, not only on the empty branch: leaving the PREVIOUS query's
    // results on screen through the debounce let a still-selectable stale row survive a query
    // change entirely. The `seq` guard only stops a stale response from overwriting a newer one,
    // it does not stop Enter from opening a result rendered for a query that is no longer in the
    // box (round 18 review).
    setResults(null);
    if (dormant || !SEARCHABLE.test(text)) {
      return;
    }
    const timer = setTimeout(() => {
      searchTasksByText(text)
        .then((found) => {
          if (mine !== seq.current) return;
          setResults(found);
          setFailed(false);
          setActive(0);
        })
        .catch(() => {
          if (mine !== seq.current) return;
          setResults([]);
          setFailed(true);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, dormant]);

  // NOTE: a task changing elsewhere (created, renamed, deleted, moved out of what still matches)
  // never reran this search on its own: it only ever fired again when `text` itself changed, so a
  // stale result stayed on screen even after a successful live invalidation confirmed the change
  // (round 11 review). Re-runs immediately, not through the keystroke debounce above (there is
  // nothing to debounce here), sharing the same `seq` guard so an in-flight keystroke search and a
  // live refresh can never let a stale one of the two win.
  const textRef = useRef(text);
  textRef.current = text;
  useTasksLive(
    useCallback(async () => {
      const current = textRef.current;
      if (dormantRef.current || !SEARCHABLE.test(current)) return;
      const mine = ++seq.current;
      try {
        const found = await searchTasksByText(current);
        if (mine !== seq.current) return;
        setResults(found);
        setFailed(false);
        setActive(0);
      } catch {
        if (mine !== seq.current) return;
        setResults([]);
        setFailed(true);
      }
    }, []),
  );

  // NOTE: holdout s8 and Codex r5 on #247: the list is useTypeahead's state machine. Loading rows
  // only after the wait, and the full height latched only then, while the list stays open. Each new
  // text drops the previous results (a stale row must not be pickable, round 18 review), so nothing
  // is kept while a request is out: under the wait the list is not drawn.
  const searchable = SEARCHABLE.test(text);
  const typeahead = useTypeahead({
    active: open && searchable,
    pending: searchable && results === null,
    kept: results?.length ?? 0,
    showEmpty: true,
    revealLoadingAfterMs,
  });
  const held = typeahead.held;
  const showList = typeahead.visible;

  const choose = (task: SearchTask) => {
    setOpen(false);
    setQuery("");
    inputRef.current?.blur();
    onChoose?.();
    openTask(task.id);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const count = results?.length ?? 0;
    if (event.key === "ArrowDown" && count > 0) {
      event.preventDefault();
      setOpen(true);
      setActive((i) => (i + 1) % count);
    } else if (event.key === "ArrowUp" && count > 0) {
      event.preventDefault();
      setActive((i) => (i - 1 + count) % count);
    } else if (event.key === "Enter") {
      const task = results?.[active];
      if (task && showList) {
        event.preventDefault();
        choose(task);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (showList) setOpen(false);
      else {
        setQuery("");
        inputRef.current?.blur();
      }
    }
  };

  const optionId = (index: number) => `${listId}-${index}`;
  // NOTE: Codex r1 on #462. The focus stays in the input, so moving the active result does not scroll
  // the list; two lines per result put the last ones below its height.
  const activeId = showList && results?.length ? optionId(active) : null;
  useEffect(() => {
    if (activeId)
      document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);
  const label = t("search.label", "Search tasks");

  return (
    <div className={className}>
      <div className="relative">
        <Search
          className="pointer-events-none absolute top-1/2 left-2.5 h-4 w-4 -translate-y-1/2 text-text-muted"
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-label={label}
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={
            showList && results?.length ? optionId(active) : undefined
          }
          aria-keyshortcuts="/"
          // NOTE: the list's state, for the transition tests (TypeaheadState).
          data-typeahead-state={typeahead.state}
          data-typeahead-held={held || undefined}
          placeholder={label}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            setOpen(true);
            setDormant(false);
          }}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          {...(showList ? { [CAPTURES_ESCAPE_ATTR]: "true" } : {})}
          className="h-8 w-full rounded-md border border-border-hover bg-bg-tertiary pr-10 pl-8 text-sm text-ellipsis text-text-primary transition-colors placeholder:text-text-placeholder focus:border-border-focus focus:ring-2 focus:ring-accent-soft focus:outline-none"
        />
        {/* NOTE: the input's right padding (pr-10) is this hint's room: at the box's minimum width the
          placeholder otherwise ran up against it, and it ends in an ellipsis instead (#81). */}
        {query === "" && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border border-border px-1 font-mono text-2xs text-text-muted"
          >
            {"/"}
          </span>
        )}
      </div>
      <div
        id={listId}
        role="listbox"
        aria-label={label}
        hidden={!showList}
        className={cn("overflow-y-auto", {
          "absolute top-full right-0 left-0 z-(--z-dropdown) mt-1 max-h-80 rounded-lg border border-border bg-bg-secondary p-1 shadow-lg":
            !stacked,
          "min-h-80": held && !stacked,
          "mt-2 max-h-(--search-list-max)": stacked,
          "min-h-(--search-list-max)": held && stacked,
        })}
      >
        {showList && results === null && (
          <div role="status" className="flex h-78 flex-col gap-2 px-2 py-1.5">
            <span className="sr-only">{t("common.loading", "Loading...")}</span>
            {LOADING_ROWS.map((row) => (
              <Skeleton key={row} className="h-5 w-full" />
            ))}
          </div>
        )}
        {showList && results?.length === 0 && (
          // NOTE: fazer-ai/projects#1343. An empty answer is the narrow empty state; a failed search
          // stays a line, since it is an error and not an empty list.
          <>
            {failed ? (
              <p className="px-2 py-1.5 text-sm text-text-muted">
                {t("search.failed", "Search is not available right now")}
              </p>
            ) : (
              <EmptyState
                inline
                icon={SearchX}
                title={t("search.empty", "No task matches")}
                className="px-2 py-1.5"
              />
            )}
          </>
        )}
        {showList &&
          results?.map((task, index) => (
            // biome-ignore lint/a11y/useFocusableInteractive: the combobox input keeps the focus (aria-activedescendant)
            <div
              key={task.id}
              id={optionId(index)}
              role="option"
              aria-selected={index === active}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(task)}
              onKeyDown={() => undefined}
              // NOTE: motion, not entry, as in PickerPopover (#246).
              onMouseMove={() => setActive(index)}
              className={cn(
                "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                {
                  "bg-bg-hover text-text-primary": index === active,
                  "text-text-secondary": index !== active,
                },
              )}
            >
              {task.doneAt && (
                <CheckCircle2
                  className="h-4 w-4 shrink-0 text-success"
                  aria-hidden="true"
                />
              )}
              {/* NOTE: fazer-ai/projects#461. The id and the project on a discreet second line, so
                  a result matched by id (#450) shows why it came first. */}
              <span className="flex min-w-0 flex-1 flex-col">
                <span
                  data-result-title
                  className={cn("truncate", {
                    "line-through": task.doneAt !== null,
                  })}
                >
                  {task.title}
                </span>
                <span className="truncate text-2xs text-text-muted tabular-nums">
                  {`#${task.id} · ${projectTitle(task.project)}`}
                </span>
              </span>
            </div>
          ))}
      </div>
    </div>
  );
}
