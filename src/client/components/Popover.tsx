import * as PopoverPrimitive from "@radix-ui/react-popover";
import {
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { useOutsideCloseFocus } from "@/client/hooks/useOutsideCloseFocus";
import { useTriggerShown } from "@/client/hooks/useTriggerShown";
import { useTakesEscapeUnderToast } from "@/client/lib/keyboard";
import { cn } from "@/client/lib/utils";

interface PopoverProps {
  // A plain string (blank lines become paragraphs, see renderContent) or rich JSX.
  content: ReactNode;
  // NOTE: always required. A popover is opened deliberately, so the thing that
  // opens it has to be something the caller chose to be clickable.
  children: ReactElement;
  // NOTE: the box's own accessible name. Radix renders the content as
  // `role="dialog"` and names it nothing, so without this a screen reader
  // announces "dialog" and every help box on a page is the same unnamed one.
  // The trigger's name does not carry over: `aria-controls` points at the box,
  // it does not name it.
  label?: string;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  contentClassName?: string;
  // NOTE: fazer-ai/projects#384. Also open while the trigger has a keyboard focus (`:focus-visible`),
  // as a tooltip does, and close when it leaves, unless a click or Enter pinned it: for a box that
  // only says what its trigger abbreviates (an exact time), which a keyboard user should not have to
  // press for.
  openOnFocus?: boolean;
}

// NOTE: how long the box survives after the pointer leaves. It exists for the
// gap between the trigger and the box (`sideOffset`), which the pointer has to
// cross to reach the text: without it, the content closes underneath a pointer
// that is on its way there.
const CLOSE_DELAY_MS = 140;

// NOTE: how much of the trigger has to be in view for its box to stay open (see `leftView`).
const VISIBLE_RATIO = 0.01;

// NOTE: a string `content` is split on blank lines and rendered as paragraphs.
// The alternative was to make every caller pass JSX, which puts markup in the
// translation catalogue, where a translator cannot see it and a lint rule cannot
// check it. A blank line is something a catalogue holds natively.
//
// The gap has to beat the LEADING, not merely exist: `leading-relaxed` already
// puts ~9px between two lines of the same paragraph, so a smaller paragraph gap
// makes the break invisible and the paragraphs read as one block again.
function renderContent(content: ReactNode): ReactNode {
  if (typeof content !== "string") return content;
  const paragraphs = content
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length <= 1) {
    return <p className="break-words whitespace-pre-wrap">{content}</p>;
  }
  return (
    <div className="space-y-3">
      {paragraphs.map((p) => (
        <p key={p} className="break-words whitespace-pre-wrap">
          {p}
        </p>
      ))}
    </div>
  );
}

// NOTE: the counterpart to `Tooltip`, for content the user has to be able to
// READ rather than glance at. The two are not interchangeable, and the line
// between them is not a matter of taste: see docs/help-and-tooltips.md.
//
// A Radix tooltip cannot be opened on a touch device. Measured in
// `@radix-ui/react-tooltip@1.2.16`, three handlers close every route in:
// `onPointerMove` returns early for `pointerType === "touch"`, `onPointerDown`
// raises the flag that `onFocus` then consults before opening, and `onClick`
// closes. A tap fires pointerdown → focus → click in that order, so the flag is
// already up when focus arrives. The sidebar has a mobile drawer (`md:hidden`),
// so that is not a hypothetical viewport.
//
// THIS ONE OPENS THREE WAYS, and the three are one behaviour rather than a
// desktop mode and a touch mode: a click (which every input method produces,
// tap and Enter/Space included), and, for a fine pointer only, hovering, which
// is the cheap glance a tooltip was good for. The difference between the two is
// what happens when the pointer leaves: a hovered box follows the pointer away,
// a clicked one stays until it is dismissed, so the text can be read slowly,
// selected and copied.
//
// Hover never takes focus. Moving the mouse across a form would otherwise pull
// focus out of the field being filled, which is the one thing a passing glance
// must not do.
export function Popover({
  content,
  children,
  label,
  side = "bottom",
  align = "start",
  sideOffset = 6,
  contentClassName,
  openOnFocus = false,
}: PopoverProps) {
  const portalContainer = usePortalContainer();
  const [open, setOpen] = useState(false);
  // NOTE: opened deliberately (click, Enter, tap) rather than by a pointer
  // passing over. Kept in a ref because the pointer handlers read it from inside
  // timers, where a state value would be the one captured when the timer was
  // armed.
  const pinned = useRef(false);
  // NOTE: whether the close now arriving came from the TRIGGER's own click.
  // Radix reports the trigger click, Escape and an outside click through the
  // same `onOpenChange(false)`, and only the first of those may pin: without
  // this flag, Escape on a box the pointer merely hovered open took the pin
  // branch and left it on screen, which is the opposite of what Escape means.
  const fromTrigger = useRef(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const outsideFocus = useOutsideCloseFocus(triggerRef);

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  useEffect(() => cancelClose, [cancelClose]);

  // NOTE: fazer-ai/projects#1252, from fullstack-master#741. A box open (pinned too) closes when its
  // trigger stops being shown (taken out of the page, replaced, or under a `display: none`), or it
  // would sit in the top left corner; the trigger that comes back finds it closed and unpinned. A
  // trigger still shown but scrolled out of view by a scroller of its own is #1005's, below.
  const box = useRef<HTMLDivElement>(null);
  const dismiss = () => {
    cancelClose();
    pinned.current = false;
    setOpen(false);
  };
  const watched = useTriggerShown(open, dismiss, box);
  // NOTE: fazer-ai/projects#1366. Escape closes the box, not a toast raised over it.
  const escapeUnderToast = useTakesEscapeUnderToast(dismiss);
  const trigger = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerRef.current = node;
      watched(node);
    },
    [watched],
  );

  // NOTE: fazer-ai/projects#1005. The box is placed beside its trigger, and when a scroller of its own
  // (a table rolled sideways on a phone, the task panel's body) took the trigger out of view, it
  // stayed over whatever took the trigger's place. It closes instead, pinned or not, as the tooltip
  // it replaced did, and without its exit animation: Radix's `hideWhenDetached` only hid it, and a
  // hidden or fading box is still the top dismissable layer, so the first Escape went to it instead
  // of to the panel around it (Codex r1 and r2 on #1007). Closing, rather than keeping a pin to show
  // again when the trigger returns, leaves no box anywhere that is open and not on screen, which is
  // what every dismissal path (a click, a swipe, Escape, the focus moving) assumes (Codex r2 and r3).
  // Whether the trigger is in view is an IntersectionObserver's answer, which counts every ancestor
  // that clips it; a trigger showing less than `VISIBLE_RATIO` of itself, an edge contact included,
  // is out, and the same value is the observer's threshold, so crossing it is always reported.
  // happy-dom's observer never answers, so there the trigger is always in view.
  const [leftView, setLeftView] = useState(false);
  useLayoutEffect(() => {
    if (open) setLeftView(false);
  }, [open]);
  useEffect(() => {
    const trigger = triggerRef.current;
    if (!open || !trigger || typeof IntersectionObserver === "undefined") {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry || entry.intersectionRatio >= VISIBLE_RATIO) return;
        pinned.current = false;
        cancelClose();
        setLeftView(true);
        setOpen(false);
      },
      { threshold: VISIBLE_RATIO },
    );
    observer.observe(trigger);
    return () => observer.disconnect();
  }, [open, cancelClose]);

  const openOnHover = useCallback(
    (e: PointerEvent) => {
      // NOTE: coarse pointers get nothing here: a tap emits pointerenter too,
      // and opening on it would race the click that follows: the box would open
      // on enter and toggle shut on click.
      if (e.pointerType === "touch") return;
      cancelClose();
      setOpen(true);
    },
    [cancelClose],
  );

  const closeOnLeave = useCallback(
    (e: PointerEvent) => {
      if (e.pointerType === "touch" || pinned.current) return;
      cancelClose();
      closeTimer.current = setTimeout(() => setOpen(false), CLOSE_DELAY_MS);
    },
    [cancelClose],
  );

  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        const byTrigger = fromTrigger.current;
        fromTrigger.current = false;
        if (next) {
          pinned.current = true;
          cancelClose();
          setOpen(true);
          return;
        }
        // NOTE: a close from the TRIGGER, on a box that a hover had opened, is
        // the click that pins it: otherwise the gesture that lets somebody READ
        // the text is the one that takes it away. Every other close (Escape,
        // outside click, a second click on the trigger) dismisses.
        if (byTrigger && !pinned.current) {
          pinned.current = true;
          // NOTE: the close timer a preceding `pointerleave` armed is still
          // running, and pinning does not disarm it on its own. Reachable: tab
          // to the trigger, hover it (opens), move the pointer away (arms the
          // timer), press Enter inside 140ms. The box would pin and then vanish,
          // and `pinned` would stay true on a closed box, after which the next
          // hover opens a box that `closeOnLeave` refuses to close.
          cancelClose();
          return;
        }
        pinned.current = false;
        setOpen(false);
      }}
    >
      <PopoverPrimitive.Trigger
        asChild
        ref={trigger}
        onPointerEnter={openOnHover}
        onPointerLeave={closeOnLeave}
        onFocus={
          openOnFocus
            ? (event) => {
                // NOTE: a click focuses the trigger too, and opens it on its own; only a keyboard
                // focus opens here. An engine that cannot match the selector opens either way.
                let keyboard = true;
                try {
                  keyboard = event.currentTarget.matches(":focus-visible");
                } catch {}
                if (!keyboard) return;
                cancelClose();
                setOpen(true);
              }
            : undefined
        }
        onBlur={
          openOnFocus
            ? () => {
                if (pinned.current) return;
                cancelClose();
                setOpen(false);
              }
            : undefined
        }
        // NOTE: runs BEFORE Radix's own handler (it composes ours first), so the
        // flag is set by the time `onOpenToggle` reports the close.
        onClick={() => {
          fromTrigger.current = true;
        }}
      >
        {children}
      </PopoverPrimitive.Trigger>
      {!leftView && (
        <PopoverPrimitive.Portal container={portalContainer}>
          <PopoverPrimitive.Content
            ref={box}
            side={side}
            align={align}
            sideOffset={sideOffset}
            collisionPadding={8}
            aria-label={label}
            {...escapeUnderToast}
            onPointerEnter={cancelClose}
            onPointerLeave={closeOnLeave}
            // NOTE: only a box opened deliberately records the press: one a hover opened never had
            // the focus to give back.
            onPointerDownOutside={(event) => {
              if (pinned.current) outsideFocus.onPointerDownOutside(event);
            }}
            // NOTE: FOCUS NEVER ENTERS THE BOX, however it was opened, and this is
            // the opposite of what a dialog usually wants. Radix hands `FocusScope`
            // a hard-coded `loop: true` even on the non-modal branch that sets
            // `trapped: false`, and `loop` alone is enough to arm the Tab handler
            // (`if (!loop && !trapped) return`). Our help is prose, so the scope
            // finds no tabbable candidate, focuses its own container, and from
            // there every Tab and Shift+Tab is `preventDefault`ed: a keyboard user
            // who opened the help with Enter could not get back to the form except
            // by guessing Escape. Read in @radix-ui/react-focus-scope's
            // handleKeyDown.
            //
            // The trigger keeps focus instead, which is the ordinary non-modal
            // disclosure: Radix still puts `aria-expanded` and `aria-controls` on
            // it, the box is named (see `label`), and Escape reaches it from
            // anywhere because DismissableLayer listens on the document.
            onOpenAutoFocus={(e) => e.preventDefault()}
            // NOTE: and it must not move focus on the way out either. Radix's
            // non-modal close focuses the trigger unless the event is defaulted
            // away, so a box that merely followed the pointer would, 140ms after
            // the pointer left, pull focus out of the field being typed into and
            // onto the `?`. Nothing to restore, either: focus never left where it
            // was. The one exception is a press on an empty area closing a box
            // opened deliberately: the browser's blur took the focus off the
            // trigger, and `useOutsideCloseFocus` hands it back.
            onCloseAutoFocus={(e) => {
              outsideFocus.onCloseAutoFocus();
              e.preventDefault();
            }}
            className={cn(
              // NOTE: the width is capped by the VIEWPORT as well as by the
              // design: a fixed 24rem is most of a 375px screen once collision
              // padding is taken out, and a box wider than the screen cannot be
              // rescued by collision handling. `text-sm`, not the `text-xs` a
              // tooltip uses: this box exists to be READ, and 24rem at 14px lands
              // around 50 characters a line, inside the measure prose wants.
              "z-(--z-tooltip) w-max max-w-[min(24rem,calc(100vw-2rem))] rounded-md border border-border bg-bg-primary px-3.5 py-3 text-sm leading-relaxed text-text-primary shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0",
              contentClassName,
            )}
          >
            {renderContent(content)}
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      )}
    </PopoverPrimitive.Root>
  );
}
