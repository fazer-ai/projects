import {
  type KeyboardEvent,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/client/components/Input";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import { CAPTURES_ESCAPE_ATTR } from "@/client/lib/keyboard";
import { POPOVER_MAX_HEIGHT } from "@/client/lib/popoverHeight";
import { cn } from "@/client/lib/utils";
import { fold, type QuickAddMatch } from "@/shared/quick-add";

// The quick add's line (fazer-ai/projects#1075): a plain input with what the parser read
// highlighted behind its own letters, `#`/`@`/`!`/`+` completion, and Backspace right after a highlight
// turning that piece back into title text.
// NOTE: the highlight is a mirror under a transparent input, with the same font, padding and border,
// scrolled with it: an input cannot style ranges of its own text, and a contenteditable would give
// up the native caret, IME and autofill behavior the rest of the form relies on.

export interface QuickAddSuggestion {
  id: string;
  // What replaces the `#query`, `@query`, `!query` or `+query` being typed, sigil included.
  insert: string;
  label: string;
  hint?: string;
  leading?: ReactNode;
  // A second line under the label (whose agent an agent is).
  trailing?: ReactNode;
}

export interface QuickAddQuery {
  sigil: "#" | "@" | "!" | "+";
  // Index of the sigil.
  start: number;
  // The caret.
  end: number;
  text: string;
}

// NOTE: the `#`, `@` or `+` word the caret sits at the end of. They may hold spaces (project titles,
// people's names and labels do), so each runs from the last sigil that starts a word.
export function queryAt(text: string, caret: number): QuickAddQuery | null {
  const before = text.slice(0, caret);
  // NOTE: up to four words, so a person is found by their full name ("@Lídia Nog"); a trailing
  // space closes it until the next letter, and words that match no one simply show no list.
  const at =
    /(?<![\p{L}\p{N}_.@-])@([\p{L}\p{N}._-]*(?: [\p{L}\p{N}._-]+){0,3})$/u.exec(
      before,
    );
  if (at) {
    return { sigil: "@", start: at.index, end: caret, text: at[1] ?? "" };
  }
  // NOTE: a name of up to two words ("do now"). A number is the whole level already.
  // Before the `#`, whose text takes spaces and would hold the mark ("#Finance !u").
  const bang = /(?<![^\s(])!((?:\p{L}+(?: \p{L}*)?)?)$/u.exec(before);
  if (bang) {
    return { sigil: "!", start: bang.index, end: caret, text: bang[1] ?? "" };
  }
  // NOTE: before the `#` for the same reason.
  const plus = /(?<![^\s(])\+((?:[^\s+#@!][^+#@\n]{0,99})?)$/u.exec(before);
  if (plus) {
    return /\s{2}|\s$/u.test(plus[1] ?? "")
      ? null
      : { sigil: "+", start: plus.index, end: caret, text: plus[1] ?? "" };
  }
  const hash = /(?<![\p{L}\p{N}_#&])#((?:\p{L}[^#@\n]{0,40})?)$/u.exec(before);
  if (hash && !/\s{2}|\s$/u.test(hash[1] ?? "")) {
    return { sigil: "#", start: hash.index, end: caret, text: hash[1] ?? "" };
  }
  return null;
}

export function QuickAddInput({
  value,
  onChange,
  matches,
  onReject,
  suggest,
  onPick,
  onPasteText,
  label,
  placeholder,
  errorMessage,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  matches: readonly QuickAddMatch[];
  // A highlighted piece the person wants back as plain text.
  onReject: (match: QuickAddMatch) => void;
  suggest: (query: QuickAddQuery) => QuickAddSuggestion[];
  // Told which row a completion inserted, so the caller keeps that row and not a name match.
  onPick?: (suggestion: QuickAddSuggestion, query: QuickAddQuery) => void;
  // Told of a paste before it lands, with the selection it would replace; true keeps it out of the line.
  onPasteText?: (text: string, start: number, end: number) => boolean;
  label: string;
  placeholder: string;
  errorMessage?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  // Where the caret goes once the text a pick wrote is on screen.
  const caretAfterPick = useRef<number | null>(null);
  const listId = useId();
  const hintId = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const portalContainer = usePortalContainer();

  const query = caret === null ? null : queryAt(value, caret);
  const queryKey = query ? `${query.start}:${query.text}` : null;
  const suggestions =
    query && queryKey !== dismissed ? suggest(query).slice(0, 6) : [];
  const open = suggestions.length > 0;
  const activeIndex = Math.min(active, Math.max(0, suggestions.length - 1));

  const activate = (index: number) => {
    setActive(index);
    document
      .getElementById(`${listId}-${index}`)
      ?.scrollIntoView({ block: "nearest" });
  };

  const syncScroll = () => {
    const input = inputRef.current;
    const mirror = mirrorRef.current;
    if (input && mirror) mirror.scrollLeft = input.scrollLeft;
  };
  const syncCaret = () => {
    const input = inputRef.current;
    if (!input) return;
    setCaret(
      input.selectionStart === input.selectionEnd ? input.selectionStart : null,
    );
    syncScroll();
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: the mirror follows every new value.
  useLayoutEffect(syncScroll, [value, matches]);
  // NOTE: in the same commit as the text, and not in the next frame: a letter typed in between would
  // land first and the caret would jump back over it.
  const placeCaret = () => {
    const at = caretAfterPick.current;
    if (at === null) return;
    caretAfterPick.current = null;
    inputRef.current?.setSelectionRange(at, at);
    syncCaret();
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: the text a pick wrote.
  useLayoutEffect(placeCaret, [value]);
  // NOTE: typing makes the first option active again, so a list the arrows scrolled goes back to it.
  // After the render and not in the handler: the options that come in above would push it down.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the list goes back on every new value.
  useLayoutEffect(() => {
    const list = document.getElementById(listId);
    if (list) list.scrollTop = 0;
  }, [value]);

  const pick = (suggestion: QuickAddSuggestion) => {
    if (!query) return;
    const next = `${value.slice(0, query.start)}${suggestion.insert} ${value
      .slice(query.end)
      .replace(/^\s+/, "")}`;
    caretAfterPick.current = query.start + suggestion.insert.length + 1;
    onChange(next);
    onPick?.(suggestion, query);
    setActive(0);
    if (next === value) placeCaret();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // NOTE: a plain Shift+Enter is the form's, with the list open too (fazer-ai/projects#1556).
    const opensDescription =
      event.key === "Enter" &&
      event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey;
    if (open && !opensDescription) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        activate(
          (activeIndex + step + suggestions.length) % suggestions.length,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const suggestion = suggestions[activeIndex];
        if (suggestion) {
          event.preventDefault();
          pick(suggestion);
          return;
        }
      }
      if (event.key === "Escape") {
        // NOTE: closes the list, not the modal (CAPTURES_ESCAPE_ATTR on the wrapper); the next
        // Escape reaches the modal.
        event.preventDefault();
        setDismissed(queryKey);
        return;
      }
    }
    if (event.key === "Backspace") {
      const input = event.currentTarget;
      const at = input.selectionStart;
      if (at === null || at !== input.selectionEnd) return;
      // NOTE: as in Todoist: the first Backspace right after a highlight keeps those words as
      // text instead of deleting a letter; the next one deletes as usual.
      const match = matches.find(
        (m) =>
          m.end === at || (m.end === at - 1 && /\s/.test(value[at - 1] ?? "")),
      );
      if (match) {
        event.preventDefault();
        onReject(match);
        // NOTE: the list of the word just kept as text closes too, so the next Enter does not
        // pick the same row back.
        setDismissed(queryKey);
      }
    }
  };

  return (
    <PopoverPrimitive.Root
      open={open}
      // NOTE: fazer-ai/projects#1252. Its anchor hidden or taken out, the list closes the way
      // Escape closes it, so no row it no longer shows is picked by Enter.
      onOpenChange={(next) => {
        if (!next) setDismissed(queryKey);
      }}
    >
      <div
        className="relative"
        {...{ [CAPTURES_ESCAPE_ATTR]: open ? "true" : undefined }}
      >
        <PopoverPrimitive.Anchor asChild>
          <div className="relative">
            <div
              ref={mirrorRef}
              aria-hidden="true"
              className="pointer-events-none absolute top-0 right-0 left-0 flex h-8 items-center overflow-hidden rounded-md border border-transparent bg-bg-tertiary px-2.5 text-sm whitespace-pre text-transparent"
            >
              <span>
                {segments(value, matches).map((segment) =>
                  segment.match ? (
                    <mark
                      key={segment.start}
                      data-kind={segment.match.kind}
                      className="rounded-sm bg-accent-soft text-transparent shadow-[0_0_0_1px_var(--color-accent-soft)]"
                    >
                      {segment.text}
                    </mark>
                  ) : (
                    <span key={segment.start}>{segment.text}</span>
                  ),
                )}
              </span>
            </div>
            <Input
              ref={inputRef}
              value={value}
              onChange={(event) => {
                onChange(event.target.value);
                setActive(0);
                setDismissed(null);
                setCaret(
                  event.target.selectionStart === event.target.selectionEnd
                    ? event.target.selectionStart
                    : null,
                );
              }}
              onPaste={(event) => {
                const { selectionStart, selectionEnd } = event.currentTarget;
                if (
                  onPasteText?.(
                    event.clipboardData.getData("text/plain"),
                    selectionStart ?? value.length,
                    selectionEnd ?? value.length,
                  )
                )
                  event.preventDefault();
              }}
              onKeyDown={onKeyDown}
              onKeyUp={syncCaret}
              onClick={syncCaret}
              onSelect={syncCaret}
              onScroll={syncScroll}
              onBlur={() => setCaret(null)}
              onFocus={syncCaret}
              autoFocus
              autoComplete="off"
              role="combobox"
              aria-label={label}
              aria-expanded={open}
              aria-controls={open ? listId : undefined}
              aria-autocomplete="list"
              aria-activedescendant={
                open ? `${listId}-${activeIndex}` : undefined
              }
              aria-describedby={hintId}
              placeholder={placeholder}
              errorMessage={errorMessage}
              disabled={disabled}
              className="relative bg-transparent"
            />
          </div>
        </PopoverPrimitive.Anchor>
        <p id={hintId} className="sr-only">
          {t(
            "quickCapture.hint",
            "Dates, times and repetitions written in plain words are read as you type, and so are # for a project, @ for a person, ! for a priority and + for a label. Backspace right after a highlighted part keeps it as text.",
          )}
        </p>
      </div>
      {/* NOTE: in a portal, over the modal's footer, rather than clipped by the modal's scrolling
          body; the input keeps the focus (aria-activedescendant). */}
      <PopoverPrimitive.Portal container={portalContainer}>
        <PopoverPrimitive.Content
          asChild
          side="bottom"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <div
            id={listId}
            role="listbox"
            aria-label={
              query?.sigil === "#"
                ? t("quickCapture.suggestions.projects", "Projects")
                : query?.sigil === "!"
                  ? t("task.fields.priority", "Priority")
                  : query?.sigil === "+"
                    ? t("task.labels.pick", "Labels")
                    : t("quickCapture.suggestions.people", "People")
            }
            className={cn(
              POPOVER_MAX_HEIGHT,
              "z-(--z-popover) flex w-(--radix-popover-trigger-width) max-w-[calc(100vw-2rem)] flex-col gap-0.5 overflow-y-auto rounded-lg border border-border bg-bg-secondary p-1 shadow-lg",
            )}
          >
            {suggestions.map((suggestion, index) => (
              <div
                key={suggestion.id}
                id={`${listId}-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === activeIndex}
                // NOTE: mousedown, not click: a click would blur the input first and lose the caret.
                onMouseDown={(event) => {
                  event.preventDefault();
                  pick(suggestion);
                }}
                onMouseMove={() => setActive(index)}
                className={cn(
                  "flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm",
                  {
                    // NOTE: the avatar badge's ring follows the highlight, as in the pickers.
                    "bg-bg-hover text-text-primary [--avatar-badge-fill:var(--color-bg-secondary)] [--avatar-ring:var(--color-bg-hover)]":
                      index === activeIndex,
                    "text-text-secondary": index !== activeIndex,
                  },
                )}
              >
                {suggestion.leading}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">
                    {suggestion.label}
                    {suggestion.hint && (
                      <span className="ml-2 text-xs text-text-muted">
                        <span className="sr-only"> </span>
                        {suggestion.hint}
                      </span>
                    )}
                  </span>
                  {suggestion.trailing && (
                    <span className="block truncate text-xs text-text-muted">
                      <span className="sr-only"> </span>
                      {suggestion.trailing}
                    </span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

interface Segment {
  start: number;
  text: string;
  match?: QuickAddMatch;
}

function segments(text: string, matches: readonly QuickAddMatch[]): Segment[] {
  const out: Segment[] = [];
  let cursor = 0;
  for (const match of [...matches].sort((a, b) => a.start - b.start)) {
    if (match.start < cursor || match.end > text.length) continue;
    if (match.start > cursor)
      out.push({ start: cursor, text: text.slice(cursor, match.start) });
    out.push({
      start: match.start,
      text: text.slice(match.start, match.end),
      match,
    });
    cursor = match.end;
  }
  if (cursor < text.length)
    out.push({ start: cursor, text: text.slice(cursor) });
  return out;
}

// NOTE: suggestions rank a name that starts with the query above one that only contains it.
export function rankByQuery<T>(
  items: readonly T[],
  query: string,
  names: (item: T) => string[],
): T[] {
  const q = fold(query).trim();
  if (q === "") return [...items];
  const scored = items
    .map((item) => {
      const folded = names(item).map((name) => fold(name));
      const score = folded.some((name) => name.startsWith(q))
        ? 0
        : folded.some((name) => name.includes(q))
          ? 1
          : 2;
      return { item, score };
    })
    .filter(({ score }) => score < 2);
  return scored.sort((a, b) => a.score - b.score).map(({ item }) => item);
}
