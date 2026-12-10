import { Search, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/client/components/Input";
import { Tooltip } from "@/client/components/Tooltip";
import { FILTER_TEXT_MAX_LENGTH } from "@/shared/filter-dsl";

// The board's search as an icon that opens into its field (#81). A search in effect is never
// hidden: with any text the field stays open, so a `?q=` link opens showing what filters the list.
// It folds back only when empty, on Escape (focus returns to the button) or when it loses the focus.
export function ToolbarSearch({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  // NOTE: named for what it does to this board, not "Search tasks": the header's global search
  // already carries that name, and two controls with one name are one control to a screen reader.
  const label = t("board.filters.search", "Filter this list");
  const [expanded, setExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const refocusButton = useRef(false);
  const open = expanded || value !== "";

  // NOTE: whether a pointer is pressed anywhere on the page, for the blur below.
  const pointerDown = useRef(false);
  useEffect(() => {
    const down = () => {
      pointerDown.current = true;
    };
    const up = () => {
      pointerDown.current = false;
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
    };
  }, []);

  // NOTE: an empty field folds when it loses the focus, but a blur from a press folds only after
  // that press's click (R8 review): folding at pointerdown slid Display, the next control in the
  // toolbar, out from under the pointer, and the click that followed landed on nothing. The fold
  // runs on the click itself, from the window, so after the control's own handler; a release with
  // no click (a drag away) folds on the next tick instead. A blur with no pointer pressed (Tab, say)
  // folds at once. Still unfocused by then, or it stays.
  const foldAfterBlur = () => {
    const fold = () => {
      window.removeEventListener("click", fold);
      if (document.activeElement !== inputRef.current) setExpanded(false);
    };
    if (!pointerDown.current) {
      fold();
      return;
    }
    const afterPress = () => {
      document.removeEventListener("pointerup", afterPress, true);
      document.removeEventListener("pointercancel", afterPress, true);
      window.addEventListener("click", fold);
      setTimeout(fold, 0);
    };
    document.addEventListener("pointerup", afterPress, true);
    document.addEventListener("pointercancel", afterPress, true);
  };

  useEffect(() => {
    if (!open && refocusButton.current) {
      refocusButton.current = false;
      buttonRef.current?.focus();
    }
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    // NOTE: the first Escape clears, the next one folds: an Escape never throws away a search AND
    // hides the field in one go.
    if (value !== "") {
      // NOTE: expanded first: a field opened by a `?q=` link is open only because of its text, and
      // clearing it would otherwise unmount the field under the focus, sending it to the body.
      setExpanded(true);
      onChange("");
      return;
    }
    refocusButton.current = true;
    setExpanded(false);
  };

  if (!open) {
    return (
      <Tooltip content={label}>
        <button
          ref={buttonRef}
          type="button"
          aria-label={label}
          aria-expanded={false}
          onClick={() => setExpanded(true)}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary transition-colors hover:bg-bg-tertiary hover:text-text-primary"
        >
          <Search className="h-4 w-4" aria-hidden="true" />
        </button>
      </Tooltip>
    );
  }

  return (
    // NOTE: up to 14rem where there is room, and it gives way first as the board's panel narrows (a
    // phone, or a desktop window beside a wide sidebar), down to a width that still takes a word,
    // so opening it never pushes Display out of the panel. The large shrink weight is what makes it
    // give way before "only mine" (see the toolbar in TaskBoard.tsx).
    <div className="relative flex h-8 max-w-56 min-w-24 shrink-[10000] grow basis-56 items-center">
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute left-2 z-10 h-3.5 w-3.5 text-text-muted"
      />
      <Input
        ref={inputRef}
        type="search"
        autoFocus={expanded}
        value={value}
        // NOTE: a field in use is expanded in its own right, not only because of its text: one a
        // `?q=` link opened, emptied by typing, stayed open only while the text lasted and then
        // folded under the focus, sending it and the next keystrokes to the body (holdout FAIL).
        // Emptying the field never folds it; Escape on an empty field or a blur does.
        onFocus={() => setExpanded(true)}
        onChange={(event) => {
          setExpanded(true);
          onChange(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (value === "") foldAfterBlur();
        }}
        aria-label={label}
        placeholder={t("board.filters.searchPlaceholder", "Filter this list")}
        // NOTE: round 26 review (r39 review-loop) — the filter DSL's own `text` op refuses anything
        // past `FILTER_TEXT_MAX_LENGTH` (a task title allows up to 500 characters, well past it);
        // this stops a paste from ever reaching `boardFilter` with too much text, matching the
        // same clamp `parseBoardQuery` applies to a `?q=` read straight off the URL.
        maxLength={FILTER_TEXT_MAX_LENGTH}
        className="pr-7 pl-7 [&::-webkit-search-cancel-button]:hidden"
      />
      {value !== "" && (
        <button
          type="button"
          onClick={() => {
            setExpanded(true);
            onChange("");
            inputRef.current?.focus();
          }}
          aria-label={t("board.filters.clearSearch", "Clear search")}
          className="absolute right-1 z-10 inline-flex h-5 w-5 items-center justify-center rounded text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
