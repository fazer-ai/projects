import { Search } from "lucide-react";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import { Tooltip } from "@/client/components/Tooltip";
import { TaskSearchField } from "@/client/components/tasks/TaskSearchField";
import { LOADING_REVEAL_MS } from "@/client/hooks/useLoadOnOpen";
import { useShortcut } from "@/client/hooks/useShortcut";
import { escapeIsCaptured } from "@/client/lib/keyboard";

// NOTE: whether the header's box is on screen. It is hidden by a container query (`@xl/header`),
// which only the browser resolves, so the question is asked of the element at the moment `/` is
// pressed. `checkVisibility` is the precise reading; the client rects are the fallback.
function isShown(element: HTMLElement): boolean {
  if (typeof element.checkVisibility === "function") {
    return element.checkVisibility();
  }
  return element.getClientRects().length > 0;
}

// The text search in the header (`/` focuses it): `POST /tasks/search` with the `text` filter, and
// Enter opens the chosen task over the current view. Where the header is too narrow for the box
// (fazer-ai/projects#972), an icon takes its place and opens the same search in a popover under it,
// as the bell opens the Inbox, and `/` opens that popover.
export function TaskSearchBox({
  revealLoadingAfterMs = LOADING_REVEAL_MS,
}: {
  // NOTE: for tests, as in PickerPopover. Callers leave it alone.
  revealLoadingAfterMs?: number;
} = {}) {
  const { t } = useTranslation();
  const portalContainer = usePortalContainer();
  const inlineRef = useRef<HTMLInputElement>(null);
  const popoverRef = useRef<HTMLInputElement>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  // NOTE: as on the bell (#404): closing hands the focus back to the icon, and its tooltip would
  // open on that focus. Quiet until the focus or the pointer leaves the icon.
  const [quiet, setQuiet] = useState(false);
  const label = t("search.label", "Search tasks");

  useShortcut("/", () => {
    const inline = inlineRef.current;
    if (inline && isShown(inline)) inline.focus();
    else onOpenChange(true);
  });

  // NOTE: the text of each place, as typed (Codex r2 and r3 on #983). It is one search shown in two
  // places, so what the popover ends with (typed, cleared by Escape, or cleared by choosing a
  // result) is what the box holds after it closes, and what the box holds is where the popover
  // starts.
  const inlineQuery = useRef("");
  const popoverQuery = useRef("");
  const [inlineSeed, setInlineSeed] = useState<{ text: string } | null>(null);
  const closePopover = useCallback(() => {
    setInlineSeed({ text: popoverQuery.current });
    setPopoverOpen(false);
  }, []);

  const onOpenChange = (next: boolean) => {
    if (next) {
      popoverQuery.current = inlineQuery.current;
      // NOTE: the box stays mounted, hidden, while the popover shows the search: it holds its text
      // without searching (Codex r6 on #983), or each live change would fetch its query too.
      setInlineSeed({ text: inlineQuery.current });
      setPopoverOpen(true);
    } else {
      closePopover();
      setQuiet(true);
    }
  };

  // NOTE: the box showing or hiding as the header crosses @xl. Widening while the popover is open
  // (a rotated phone, a collapsed sidebar) hides the icon and shows the box: the popover closes and
  // the focus goes to the box, not to the icon nobody can see, with what was typed in the popover.
  // Narrowing hides the box with whatever it holds, which then waits without searching, as any text
  // the box holds out of sight does. The box resizes to or from nothing, which is what the observer
  // hears.
  const handoff = useRef(false);
  const popoverOpenRef = useRef(popoverOpen);
  popoverOpenRef.current = popoverOpen;
  useEffect(() => {
    const inline = inlineRef.current;
    if (!inline) return;
    let shown = isShown(inline);
    const observer = new ResizeObserver(() => {
      const now = isShown(inline);
      if (now === shown) return;
      shown = now;
      if (now && popoverOpenRef.current) {
        handoff.current = true;
        closePopover();
      } else if (!now) {
        setInlineSeed({ text: inlineQuery.current });
      }
    });
    observer.observe(inline);
    return () => observer.disconnect();
  }, [closePopover]);

  return (
    <>
      <TaskSearchField
        inputRef={inlineRef}
        className="relative hidden w-full max-w-xs min-w-40 @xl/header:block"
        revealLoadingAfterMs={revealLoadingAfterMs}
        seed={inlineSeed}
        onQueryChange={(text) => {
          inlineQuery.current = text;
        }}
      />
      <PopoverPrimitive.Root open={popoverOpen} onOpenChange={onOpenChange}>
        <Tooltip
          content={
            <span className="flex items-center gap-2">
              {label}
              <kbd className="rounded border border-border px-1 font-mono text-2xs">
                {"/"}
              </kbd>
            </span>
          }
          disabled={popoverOpen || quiet}
        >
          <PopoverPrimitive.Trigger asChild>
            <button
              type="button"
              aria-label={label}
              aria-keyshortcuts="/"
              // NOTE: styled from `aria-expanded`, not `data-state`: the tooltip around the trigger
              // writes its own `data-state` over the popover's (Codex r8 on #983).
              onBlur={() => setQuiet(false)}
              onPointerLeave={() => setQuiet(false)}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border-hover bg-bg-tertiary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary aria-expanded:bg-bg-hover aria-expanded:text-text-primary @xl/header:hidden"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
            </button>
          </PopoverPrimitive.Trigger>
        </Tooltip>
        <PopoverPrimitive.Portal container={portalContainer}>
          <PopoverPrimitive.Content
            align="end"
            sideOffset={8}
            collisionPadding={8}
            aria-label={label}
            // NOTE: Escape with the results open closes the results, as in the header's box; the
            // next one closes the popover.
            onEscapeKeyDown={(event) => {
              if (escapeIsCaptured(event)) event.preventDefault();
              // NOTE: Escape with no results open clears the search, as in the header's box. Radix
              // hears it before the field does (capture phase), so the clearing happens here,
              // ahead of `closePopover` (Codex r4 on #983).
              else popoverQuery.current = "";
            }}
            // NOTE: the focus lands in the box with the caret after the text it may carry from the
            // header (Codex r12 on #983): Radix's own autofocus selects it all, and the next key
            // would replace the search instead of continuing it.
            onOpenAutoFocus={(event) => {
              const box = popoverRef.current;
              if (!box) return;
              event.preventDefault();
              box.focus();
              box.setSelectionRange(box.value.length, box.value.length);
            }}
            onCloseAutoFocus={(event) => {
              if (!handoff.current) return;
              handoff.current = false;
              event.preventDefault();
              inlineRef.current?.focus();
            }}
            // NOTE: the results' ceiling: the list's usual 20rem, or what is left under the box on
            // screen (the room Radix measured below the icon, less the box, its gap and the
            // popover's padding and border), whichever is smaller.
            style={
              {
                "--search-list-max":
                  "min(calc(var(--spacing) * 80), calc(var(--radix-popover-content-available-height) - var(--spacing) * 14 - 2px))",
              } as CSSProperties
            }
            className="z-(--z-dropdown) w-[min(24rem,calc(100vw-1rem))] rounded-lg border border-border-hover bg-bg-secondary p-2 shadow-lg"
          >
            <TaskSearchField
              inputRef={popoverRef}
              className="w-full"
              revealLoadingAfterMs={revealLoadingAfterMs}
              onChoose={closePopover}
              initialQuery={popoverQuery.current}
              onQueryChange={(text) => {
                popoverQuery.current = text;
              }}
              stacked
            />
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </>
  );
}
