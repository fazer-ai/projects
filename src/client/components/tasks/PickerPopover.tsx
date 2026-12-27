import { Check, Plus, SearchX } from "lucide-react";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/client/components/EmptyState";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import { Skeleton } from "@/client/components/Skeleton";
import { LOADING_REVEAL_MS, useLoadOnOpen } from "@/client/hooks/useLoadOnOpen";
import { CAPTURES_ESCAPE_ATTR } from "@/client/lib/keyboard";
import { POPOVER_MAX_HEIGHT } from "@/client/lib/popoverHeight";
import { submittedBy } from "@/client/lib/taskMutations";
import { cn } from "@/client/lib/utils";

export interface PickerOption {
  id: string;
  label: string;
  hint?: string;
  leading?: ReactNode;
  // NOTE: A second line of visible text under the label, part of the option's accessible name
  // (whose agent an agent is). On its own line so a long label and handle never push it out of
  // sight on a narrow screen.
  trailing?: ReactNode;
  // NOTE: a heading the option sits under; consecutive options with the same one form a group
  // (people, then agents, fazer-ai/projects#211). Options without it render as one plain list.
  section?: string;
}

export type PickerNotice = ReactNode | (() => ReactNode);
type AfterCreate = "keep" | { notice: PickerNotice };

interface OptionRun {
  section?: string;
  start: number;
  options: PickerOption[];
}

function runsOf(options: PickerOption[]): OptionRun[] {
  const runs: OptionRun[] = [];
  options.forEach((option, index) => {
    const last = runs.at(-1);
    if (last && last.section === option.section) last.options.push(option);
    else
      runs.push({ section: option.section, start: index, options: [option] });
  });
  return runs;
}

const SEARCH_DEBOUNCE_MS = 150;

// NOTE: what a load answers: the text, or the list with nothing typed for one `emptyKey`.
const EMPTY = "empty ";
const requestOf = (text: string, emptyKey: string) =>
  text === "" ? `${EMPTY}${emptyKey}` : `text ${text}`;

const LOADING_ROWS = [0, 1, 2, 3, 4, 5, 6, 7];

// A searchable multi-select in a popover: the assignees and the labels of a task. Each pick is its
// own write (the caller's `onToggle`), so there is no "apply" step to forget.
// NOTE: combobox keyboard model: the search field keeps the focus, the arrows move the active option
// (announced through aria-activedescendant), Enter toggles it. `onCreate` adds a last option that
// creates what was typed when nothing matches it exactly. `maxLength` is the most characters that
// option may send (the server's limit, src/shared/text-limits.ts): the field stops there and says
// so, instead of offering a name the API answers with a 422 (fazer-ai/projects#379).
export function PickerPopover({
  trigger,
  title,
  selectedIds,
  load,
  onToggle,
  onCreate,
  createLabel,
  createDetail,
  createDuplicates = false,
  emptyHint,
  emptyKey = "",
  maxLength,
  about = "",
  onePick = false,
  revealLoadingAfterMs = LOADING_REVEAL_MS,
}: {
  trigger: ReactNode;
  title: string;
  selectedIds: ReadonlySet<string>;
  // NOTE: `signal` is aborted once the answer is not wanted: the picker closed, or asked for another.
  load: (query: string, signal: AbortSignal) => Promise<PickerOption[]>;
  onToggle: (option: PickerOption, select: boolean) => Promise<void>;
  // NOTE: what the picker does once `onCreate` answers: it clears the text for the next one, and shows the
  // `notice` when there is one (what was created, for a list the picker may cover). A function is read
  // at each render, for one that can stop being true while the picker is open; "keep" leaves the
  // text (a refusal, to retry it).
  // biome-ignore lint/suspicious/noConfusingVoidType: a caller that has nothing to say returns nothing
  onCreate?: (text: string) => Promise<void | AfterCreate>;
  createLabel?: (text: string) => string;
  // NOTE: a second line under the create option, whole whatever the length of the first.
  createDetail?: (text: string) => string | undefined;
  // NOTE: offers to create even when an option has that very name: two tasks can share a title.
  createDuplicates?: boolean;
  // NOTE: what an empty list says before anything is typed, instead of "Nothing found".
  emptyHint?: string;
  // NOTE: what the list with nothing typed depends on besides the text: while it is on screen, a change
  // of the key reads it again (fazer-ai/projects#1480).
  emptyKey?: string;
  maxLength?: number;
  // NOTE: what a pick is made on when the picker outlives it (the task, the kind of link): the same
  // option picked for another one is another pick.
  about?: string;
  // NOTE: for a caller that takes one answer: another option picked while the first is being saved is
  // dropped, instead of being saved after it.
  onePick?: boolean;
  // NOTE: for tests, which pin the pending window (or the loading rows) by its condition instead of
  // racing the 300ms on a loaded machine. Callers leave it alone.
  revealLoadingAfterMs?: number;
}) {
  const portalContainer = usePortalContainer();
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [options, setOptions] = useState<PickerOption[] | null>(null);
  // NOTE: the request the options on screen answer. While a newer one loads, the old list stays (no
  // flicker), but offering to create what was typed has to wait: the old list cannot say whether
  // the new text already exists.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  // NOTE: fazer-ai/projects#1496. What is being saved, first, and what was picked meanwhile, saved one
  // after the other. Each keeps what the click meant, and is saved also once the picker closed or left
  // the screen.
  const saves = useRef<{ key: string; save: () => Promise<void> }[]>([]);
  // NOTE: the last load failed: said in the list, so an answer that never came does not read as "no
  // such thing" beside the offer to create it.
  const [failed, setFailed] = useState(false);
  // NOTE: which opening a create was sent from. Its text is read-only until the answer, and an answer
  // that comes after the picker closed leaves a later opening alone.
  const opening = useRef(0);
  const [held, setHeld] = useState<{ notice: PickerNotice } | null>(null);
  const notice =
    typeof held?.notice === "function" ? held.notice() : (held?.notice ?? null);
  const [creatingIn, setCreatingIn] = useState<number | null>(null);
  const seq = useRef(0);
  const listId = useId();
  const limitId = useId();
  const loadRef = useRef(load);
  loadRef.current = load;
  const text = query.trim();
  const request = requestOf(text, emptyKey);
  const onScreen = useRef({ options, active, loadedFor });
  onScreen.current = { options, active, loadedFor };

  useEffect(() => {
    if (!open) return;
    const mine = ++seq.current;
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        loadRef
          .current(text, controller.signal)
          .then((next) => {
            if (mine !== seq.current) return;
            const before = onScreen.current;
            setOptions(next);
            setFailed(false);
            setLoadedFor(request);
            // NOTE: the same list read again keeps the active option, or its place once it left.
            const again = text === "" && before.loadedFor?.startsWith(EMPTY);
            const held = before.options?.[before.active]?.id;
            const index = next.findIndex((option) => option.id === held);
            setActive(
              !again
                ? 0
                : index >= 0
                  ? index
                  : Math.max(0, Math.min(before.active, next.length - 1)),
            );
          })
          .catch(() => {
            if (mine !== seq.current) return;
            setOptions([]);
            setFailed(true);
            setLoadedFor(request);
          });
      },
      text ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => {
      clearTimeout(timer);
      // NOTE: a load still in flight when the picker closes must not change the box while it fades
      // out (fazer-ai/projects#237: measured on the old code, a late load refilled it mid-fade).
      seq.current++;
      controller.abort();
    };
  }, [open, text, request]);

  const atLimit = maxLength !== undefined && query.length >= maxLength;
  const exact = options?.some(
    (o) => o.label.toLowerCase() === text.toLowerCase(),
  );
  const canCreate =
    !!onCreate &&
    text !== "" &&
    loadedFor === request &&
    (createDuplicates || !exact);
  const count = (options?.length ?? 0) + (canCreate ? 1 : 0);
  const said = text === "" && notice !== null;
  const saidAlone = said && options !== null && count === 0 && !failed;
  // NOTE: the picker's three states (Codex r2 on #241), pending, shown and closing, are
  // useLoadOnOpen's. Only `live` acts: a row clicked as the box fades out must not toggle or create
  // anything.
  const { slow, live, contentProps, revealClassName } = useLoadOnOpen({
    open,
    loaded: options !== null,
    revealLoadingAfterMs,
  });

  const enqueue = (key: string, action: () => Promise<void>): boolean => {
    const queue = saves.current;
    const saving = queue.length > 0;
    if (saving && (onePick || queue.some((other) => other.key === key)))
      return false;
    // NOTE: a pick still waiting is the person's who made it, not of whoever signed in since.
    const stillMadeBy = submittedBy();
    queue.push({
      key,
      save: async () => {
        stillMadeBy();
        await action();
      },
    });
    if (!saving) void saveAll(queue);
    return true;
  };
  const saveAll = async (queue: typeof saves.current) => {
    setBusy(true);
    for (let next = queue[0]; next; next = queue[0]) {
      // NOTE: a failure is the caller's to say, and does not hold the next one.
      await Promise.allSettled([next.save()]);
      queue.shift();
    }
    setBusy(false);
  };

  const choose = (index: number) => {
    // NOTE: `options` deliberately keeps showing the PREVIOUS query's results while a new one
    // debounces and loads (no flicker, see the NOTE on `loadedFor` above), but that means they are
    // also still on screen, and selectable, through that whole window. Typing "bob" while "Alice"
    // is still showing and pressing Enter before the new response landed picked Alice, not bob's
    // eventual match (round 19 review, the same family as `TaskSearchBox`'s own fix). Selection has
    // to wait for `loadedFor` to catch up to the CURRENT query, exactly like `canCreate` already does.
    // NOTE: the list with nothing typed read again (fazer-ai/projects#1487) is no other query: its rows
    // are still what the person meant, so one is picked at once. One linked meanwhile stays linked, as
    // the row on its way out offers no undo.
    if (!live) return;
    const option = options?.[index];
    if (loadedFor !== request) {
      const reread = text === "" && loadedFor?.startsWith(EMPTY);
      if (!reread || !option || selectedIds.has(option.id)) return;
    }
    if (option) {
      const select = !selectedIds.has(option.id);
      enqueue(JSON.stringify([about, "pick", option.id]), () =>
        onToggle(option, select),
      );
    } else if (canCreate && index === (options?.length ?? 0) && onCreate) {
      const from = opening.current;
      const queued = enqueue(
        JSON.stringify([about, "create", text]),
        async () => {
          let after: Awaited<ReturnType<typeof onCreate>>;
          try {
            after = await onCreate(text);
          } finally {
            setCreatingIn((now) => (now === from ? null : now));
          }
          if (from !== opening.current) return;
          if (after === "keep") return;
          setQuery("");
          setHeld(after ?? null);
        },
      );
      if (queued) setCreatingIn(from);
    }
  };

  // NOTE: a double click is one pick: its second click would undo it, or pick the option that took its
  // place in the list meanwhile.
  const click = (event: MouseEvent, index: number) => {
    if (event.detail <= 1) choose(index);
  };

  // NOTE: the focus stays in the search field (aria-activedescendant), so nothing scrolls the list to
  // the option the arrows reach unless this does. Only the keyboard moves it: a hovered option is
  // already in view.
  // At either end the list goes flush to that end, padding and a section heading included:
  // `nearest` stopped at the option's own edge, 4px short of the top and of the bottom (the
  // holdout on #241). The create row is the last option, so it gets the bottom too.
  const moveTo = (index: number) => {
    setActive(index);
    const list = document.getElementById(listId);
    if (list && index === 0) list.scrollTop = 0;
    else if (list && index === count - 1) list.scrollTop = list.scrollHeight;
    // NOTE: on a very short window the box around the list scrolls too.
    document
      .getElementById(optionId(index))
      ?.scrollIntoView({ block: "nearest" });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && count > 0) {
      event.preventDefault();
      moveTo((active + 1) % count);
    } else if (event.key === "ArrowUp" && count > 0) {
      event.preventDefault();
      moveTo((active - 1 + count) % count);
    } else if (event.key === "Enter") {
      event.preventDefault();
      // NOTE: a held Enter acts once, not on each option that takes the place of the one before.
      if (!event.repeat) choose(active);
    }
  };

  const detail = canCreate ? createDetail?.(text) : undefined;
  const optionId = (index: number) => `${listId}-${index}`;

  return (
    // NOTE: fazer-ai/projects#237. The box keeps one size on screen. It is shown only once its first
    // options landed (or after LOADING_REVEAL_MS): a box drawn while loading was one line tall, and
    // near the bottom edge, where it opens above the trigger, growing into the list moved its top
    // edge by the whole list (measured 396 -> 178 px at 1280x560). And it keeps its list through the
    // exit animation, reset on the next open instead: clearing it on close collapsed the box into
    // the loading line at full opacity and the same jump ran backwards.
    // Only the SHOWING waits. Radix holds it open from the first click, so a second click, Escape,
    // an outside click or the focus moving away close it while it is still loading, and it never
    // shows up later on its own (Codex r1 on #241).
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (next && !open) {
          opening.current++;
          setFailed(false);
          setHeld(null);
          setQuery("");
          setOptions(null);
          setLoadedFor(null);
          setActive(0);
        }
        setOpen(next);
      }}
    >
      <PopoverPrimitive.Trigger asChild>{trigger}</PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          align="start"
          sideOffset={4}
          aria-label={title}
          {...{ [CAPTURES_ESCAPE_ATTR]: "true" }}
          // NOTE: transparent and not hit-testable until ready, but laid out at its loading size
          // (as tall as the list can get), so Radix places it where the list will be. The search
          // field stays focusable meanwhile, so typing ahead works and Escape is the picker's.
          {...contentProps}
          className={cn(
            // NOTE: on a short window the list gives up its height, never the search field. With no more
            // to give up (320x160, a 400% zoom), the box scrolls.
            POPOVER_MAX_HEIGHT,
            "z-(--z-popover) flex w-72 max-w-[calc(100vw-2rem)] flex-col overflow-y-auto rounded-lg border border-border bg-bg-secondary shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
            revealClassName,
          )}
        >
          <input
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={count > 0 ? optionId(active) : undefined}
            aria-label={title}
            aria-describedby={atLimit ? limitId : undefined}
            placeholder={t("task.picker.search", "Search")}
            value={query}
            maxLength={maxLength}
            readOnly={creatingIn !== null && creatingIn === opening.current}
            // NOTE: the attribute stops typing and a paste; the cut also holds for a value set by script.
            onChange={(e) => setQuery(e.target.value.slice(0, maxLength))}
            onKeyDown={onKeyDown}
            className="shrink-0 border-b border-border bg-transparent px-3 py-2 text-sm text-text-primary outline-none placeholder:text-text-placeholder"
          />
          {atLimit && (
            <p
              id={limitId}
              role="status"
              className="shrink-0 border-b border-border px-3 py-1.5 text-xs text-text-muted"
            >
              {t("task.picker.maxLength", "Up to {{max}} characters.", {
                max: maxLength,
              })}
            </p>
          )}
          {/* NOTE: with nothing to list under it, the notice (which says to type the next one) stands
              alone, without the hint repeating it. */}
          {said && (
            <p
              role="status"
              className={cn(
                "shrink-0 px-3 py-1.5 text-xs wrap-break-word text-text-muted",
                { "border-b border-border": !saidAlone },
              )}
            >
              {notice}
            </p>
          )}
          <div
            id={listId}
            role="listbox"
            aria-label={title}
            aria-multiselectable="true"
            aria-busy={busy || options === null}
            // NOTE: once the loading rows were shown (a slow first load), the list keeps their height
            // until the picker closes: a short or empty answer would otherwise shrink the box, and
            // above the trigger its top edge would drop by the difference (Codex r2 on #241). A height
            // and not a minimum, which would not give way on a short window.
            // It gives way down to one whole row with the padding around it. A row scrolled into sight
            // keeps that padding too (its scroll margin), so the highlight never touches an edge.
            className={cn("max-h-64 overflow-y-auto", {
              "h-64": slow,
              "min-h-10 p-1": !saidAlone,
            })}
          >
            {options === null ? (
              // NOTE: seen only when the first load is slow (LOADING_REVEAL_MS), and as tall as the
              // list can get, so a long list replaces it without the box changing size or side.
              <div className="flex h-62 flex-col gap-2 px-2 py-1.5">
                <p className="sr-only">{t("common.loading", "Loading...")}</p>
                {LOADING_ROWS.map((row) => (
                  <Skeleton key={row} className="h-5 w-full" />
                ))}
              </div>
            ) : failed ? (
              <p role="alert" className="px-2 py-1.5 text-sm text-error">
                {t("task.picker.failed", "Could not search")}
              </p>
            ) : count === 0 && !saidAlone ? (
              // NOTE: fazer-ai/projects#1343. A search that found nothing is an empty state, in the narrow
              // variant at the popover's row spacing. What the list says before anything is typed is a
              // hint, and stays a line.
              <div role="status">
                {text === "" && emptyHint ? (
                  <p className="px-2 py-1.5 text-sm text-text-muted">
                    {emptyHint}
                  </p>
                ) : (
                  <EmptyState
                    inline
                    icon={SearchX}
                    title={t("task.picker.empty", "Nothing found")}
                    className="px-2 py-1.5"
                  />
                )}
              </div>
            ) : null}
            {runsOf(options ?? []).map((run) => {
              const renderOption = (option: PickerOption, offset: number) => {
                const index = run.start + offset;
                const selected = selectedIds.has(option.id);
                return (
                  // biome-ignore lint/a11y/useFocusableInteractive: the combobox input keeps the focus (aria-activedescendant)
                  <div
                    key={option.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={selected}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(event) => click(event, index)}
                    onKeyDown={() => undefined}
                    // NOTE: motion, not entry: a row the arrows scroll under a resting pointer gets a
                    // mouseenter of its own and took the active option back from the keys (#246).
                    onMouseMove={() => setActive(index)}
                    className={cn(
                      "flex scroll-m-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                      {
                        // NOTE: the avatar badge's ring follows the highlight (fazer-ai/projects#337).
                        "bg-bg-hover text-text-primary [--avatar-badge-fill:var(--color-bg-secondary)] [--avatar-ring:var(--color-bg-hover)]":
                          index === active,
                        "text-text-secondary": index !== active,
                      },
                    )}
                  >
                    {option.leading}
                    <span className="min-w-0 flex-1">
                      {/* NOTE: the hint keeps its place beside a title too long for the row: it is what
                          tells two options with the same title apart. */}
                      <span className="flex items-baseline gap-2">
                        <span className="truncate">{option.label}</span>
                        {option.hint && (
                          <span className="max-w-1/2 shrink-0 truncate text-xs text-text-muted">
                            <span className="sr-only"> </span>
                            {option.hint}
                          </span>
                        )}
                      </span>
                      {option.trailing && (
                        <span className="block truncate text-xs text-text-muted">
                          <span className="sr-only"> </span>
                          {option.trailing}
                        </span>
                      )}
                    </span>
                    <Check
                      aria-hidden="true"
                      className={cn("h-4 w-4 shrink-0 text-accent", {
                        invisible: !selected,
                      })}
                    />
                  </div>
                );
              };
              if (!run.section) return run.options.map(renderOption);
              const headingId = `${listId}-section-${run.start}`;
              return (
                // biome-ignore lint/a11y/useSemanticElements: inside a listbox the ARIA child is role="group"; a <fieldset> is a form control grouping, not a listbox group
                <div key={headingId} role="group" aria-labelledby={headingId}>
                  <div
                    id={headingId}
                    role="presentation"
                    className="px-2 pt-1.5 pb-0.5 text-2xs font-medium tracking-wide text-text-muted uppercase"
                  >
                    {run.section}
                  </div>
                  {run.options.map(renderOption)}
                </div>
              );
            })}
            {canCreate && (
              // biome-ignore lint/a11y/useFocusableInteractive: the combobox input keeps the focus (aria-activedescendant)
              <div
                id={optionId(options?.length ?? 0)}
                role="option"
                aria-selected={false}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(event) => click(event, options?.length ?? 0)}
                onKeyDown={() => undefined}
                onMouseMove={() => setActive(options?.length ?? 0)}
                className={cn(
                  "flex scroll-m-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                  {
                    "bg-bg-hover text-text-primary":
                      active === (options?.length ?? 0),
                    "text-text-secondary": active !== (options?.length ?? 0),
                  },
                )}
              >
                <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">
                    {createLabel?.(text) ?? text}
                  </span>
                  {detail && (
                    <span className="block text-xs wrap-break-word text-text-muted">
                      <span className="sr-only"> </span>
                      {detail}
                    </span>
                  )}
                </span>
              </div>
            )}
          </div>
          {/* NOTE: fazer-ai/projects#211. The sections are visual; a screen reader hears the total
              across all of them, once the results for what was typed have landed. */}
          <div role="status" className="sr-only">
            {options !== null && loadedFor === request && !failed
              ? t("task.picker.count", "{{count}} results", {
                  count: options.length,
                })
              : ""}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
