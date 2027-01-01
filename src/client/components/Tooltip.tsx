import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  type FocusEvent,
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
import { isShown, useTriggerShown } from "@/client/hooks/useTriggerShown";
import { cn } from "@/client/lib/utils";

// NOTE: TOOLTIP_OPEN in @radix-ui/react-tooltip, not exported; tests/client/components/TriggerGone.test.tsx
// fails if it stops closing a tooltip through Radix.
const CLOSE_TOOLTIPS = "tooltip.open";

// NOTE: #1208. Marks every tooltip's content, so one can tell whether another tooltip is open; a
// closed one still fading out stays mounted with `data-state="closed"`, and one turned off is "off" (two
// turned off in one commit would each close alone, and neither through Radix, #1210), and neither counts.
const TOOLTIP_CONTENT = "data-tooltip-content";

interface TooltipBaseProps {
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  // Overrides the default `max-w-xs` (e.g. a wider box for a rich tooltip).
  contentClassName?: string;
  // NOTE: keeps the trigger mounted but never opens. For a control that needs a tooltip in one state
  // only (the sidebar collapsed): swapping between a wrapped and a bare trigger remounts the element
  // and drops keyboard focus to <body>.
  disabled?: boolean;
}

// NOTE: fazer-ai/projects#1252, from fullstack-master#750 (collab#1362), and #1203. Radix keeps on the trigger that a pointer move opened the
// tooltip until a pointerleave, and a trigger hidden under a pointer that did not move never gets
// one, so its first hover once shown again would do nothing (a row's actions shown on hover, when
// the list reorders). It is told the pointer left by a pointerout whose related target is its
// parent: React then fires the leave on the trigger alone, and the row around it, whose hover state
// shows its actions, sees nothing.
// The event carries where the pointer last moved: a listener on the document that tracks the
// pointer (the user menu's submenu, which closes on a focus outside depending on it) would otherwise
// read it at (0, 0).
function tellLeft(el: HTMLElement, at: { x: number; y: number } | null) {
  el.dispatchEvent(
    new window.PointerEvent("pointerout", {
      bubbles: true,
      pointerType: "mouse",
      relatedTarget: el.parentElement,
      clientX: at?.x ?? 0,
      clientY: at?.y ?? 0,
    }),
  );
}

// NOTE: when `asChild` is true (default), children is passed directly as the
// trigger via Radix Slot, which requires a single ReactElement. When `asChild`
// is false, children is wrapped by Radix Trigger, so any ReactNode is fine. The
// discriminated union below surfaces that constraint at the type level instead
// of at runtime.
//
// CHILDREN IS REQUIRED, and used to be optional: a `<Tooltip content=… />` with
// nothing inside rendered its own `?` button. That made a tooltip look exactly
// like the help affordance while being a different thing, and one that no
// phone can open, since a Radix tooltip has no touch route in (see Popover.tsx).
// Help behind a `?` is `HelpPopover`; a tooltip LABELS something that is already
// on screen, so it always has a child to label. See docs/help-and-tooltips.md.
//
// NOTE: `content` is a plain string (rendered with whitespace-pre-wrap, so "\n"
// breaks lines) or JSX for a structured tooltip.
type TooltipProps =
  | (TooltipBaseProps & {
      content: ReactNode;
      asChild?: true;
      children: ReactElement;
    })
  | (TooltipBaseProps & {
      content: ReactNode;
      asChild: false;
      children: ReactNode;
    });

// NOTE: when asChild=true (default), Radix Slot clones `children` and merges
// props — including `className`. If the cloned child receives a function
// className (e.g. `<NavLink className={({ isActive }) => ...}>`), Slot
// stringifies it during the merge and the serialized function ends up in the
// rendered `class` attribute. If you hit that, wrap the child in a plain
// `<span>` so Slot clones the span instead; the inner component keeps its own
// className semantics. See Sidebar.tsx.
export function Tooltip({
  content,
  children,
  side = "top",
  align = "center",
  sideOffset = 6,
  asChild = true,
  contentClassName,
  disabled = false,
}: TooltipProps) {
  const portalContainer = usePortalContainer();
  // NOTE: always controlled, so `disabled` can flip without Radix switching between controlled and
  // uncontrolled.
  const [open, setOpen] = useState(false);
  // NOTE: review r1 of #1211. Enabled and opened again before the microtask below runs, the content
  // is its own and fresh, so the stale close stands down.
  const still = useRef(false);
  still.current = disabled && open;
  // NOTE: fazer-ai/projects#412 and #1203. Disabled, the trigger keeps its element but Radix never
  // hears it (a default prevented before Radix's own handler skips it): a request to open would
  // close any other open tooltip and, refused here, leave one behind for when it is enabled again
  // (the bell's, shown on nothing behind a discard confirmation).
  const unheard = disabled
    ? (e: FocusEvent<HTMLElement>) => e.preventDefault()
    : undefined;
  // NOTE: fazer-ai/projects#1252, from fullstack-master#741. Closed when the trigger stops being shown, or it would sit in the top left corner.
  // The close goes through Radix, by the event a Radix tooltip dispatches on the document when it
  // opens and that every open one closes on (CLOSE_TOOLTIPS), so the provider starts its skip-delay
  // timer as on any close and the next tooltip waits its delay again, whether the trigger is hidden
  // or out of the page. Not a synthetic scroll: an idle detector listening for scroll on the
  // window would count it as someone at the keyboard. The state is set too, in case a Radix release
  // renames the event.
  // A trigger the caller took out (no `children` left) also gets a fresh Radix trigger: Radix keeps
  // on it that a pointer move opened the tooltip until a pointerleave, which a removed element never
  // sends, and the button that comes back would ignore its first hover. Only then: a child component
  // that renders nothing by its own state keeps its identity, since a new key would remount it and
  // reset that state.
  const [generation, setGeneration] = useState(0);
  const childGone = useRef(false);
  childGone.current = children == null || children === false;
  const box = useRef<HTMLDivElement>(null);
  const held = useRef(false);
  const armedAt = useRef<{ x: number; y: number } | null>(null);
  const watched = useTriggerShown(
    open,
    (el) => {
      document.dispatchEvent(new CustomEvent(CLOSE_TOOLTIPS));
      setOpen(false);
      if (held.current && el?.isConnected) tellLeft(el, armedAt.current);
      if (!el?.isConnected && childGone.current) setGeneration((g) => g + 1);
    },
    box,
  );
  // NOTE: fullstack-master#750. Whether Radix holds that a move opened it, mirrored, with the element it was set
  // on: set by a move, cleared by a pointerleave. While it is held, a trigger that loses its box is
  // told the pointer left: on the close above when the tooltip is open, and by a check every frame
  // when it is closed (the open delay, an Escape with the pointer resting on the trigger), which
  // also drops a pending open. A move on a trigger that is not shown asks Radix for nothing (a
  // default prevented before Radix's own handler skips it): with another tooltip open the provider
  // skips the delay, and the refused open would close that one. Replaced by another element while
  // the mark is held, the old one is already out of the page when React clears its ref, so the new
  // one is told instead: the mark lives on the Radix trigger, not on the element, and it would keep
  // the new one from opening on its first hover. The cost is a leave on the new element, which the
  // pointer may be over until it moves. Taken out for a frame or more and rendered again later, the
  // leave is owed until an element is back to take it (review r2 of #751). A move the child
  // canceled never reached Radix, so it sets nothing.
  const [armed, setArmed] = useState(false);
  held.current = armed;
  const armedOn = useRef<HTMLElement | null>(null);
  const owed = useRef(false);
  const disarm = useCallback(() => {
    armedOn.current = null;
    held.current = false;
    setArmed(false);
  }, []);
  const trigger = useCallback(
    (node: HTMLElement | null) => {
      const last = armedOn.current;
      if (node && (owed.current || (last && node !== last))) {
        owed.current = false;
        tellLeft(node, armedAt.current);
      }
      watched(node);
    },
    [watched],
  );
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    if (e.defaultPrevented) return;
    if (disabled) {
      e.preventDefault();
      return;
    }
    if (!isShown(e.currentTarget)) e.preventDefault();
    else if (e.pointerType !== "touch") {
      armedOn.current = e.currentTarget;
      armedAt.current = { x: e.clientX, y: e.clientY };
      setArmed(true);
    }
  };
  // NOTE: #1203. Turned off while open, or while a hover waits out its delay, it lets go through
  // Radix as a trigger that stops being shown does: an open one closes by CLOSE_TOOLTIPS, so the
  // provider starts its skip-delay timer and the next tooltip waits its delay again, and a held
  // pointer is told it left, which drops the open Radix still has pending; that open would fire the
  // same event and close another tooltip.
  useLayoutEffect(() => {
    if (!disabled) return;
    if (open) {
      document.dispatchEvent(new CustomEvent(CLOSE_TOOLTIPS));
      // NOTE: #1208. An open that commits together with turning it off mounts the content only on
      // the portal's next render, and Radix adds the content's close listener in a passive effect of
      // that one, so the event above reached nobody. React flushes both before a microtask runs, so
      // the close is asked again then. The event closes every open tooltip, so with another one open
      // (one opened in that same commit; a closed one fading out does not count) this one closes
      // alone, and the provider follows the other one, whose own close starts its skip-delay.
      queueMicrotask(() => {
        if (!still.current) return;
        const other = document.querySelector(
          `[${TOOLTIP_CONTENT}="on"]:not([data-state="closed"])`,
        );
        if (other) setOpen(false);
        else document.dispatchEvent(new CustomEvent(CLOSE_TOOLTIPS));
      });
    }
    const node = armedOn.current;
    if (!held.current || !node) return;
    if (node.isConnected) tellLeft(node, armedAt.current);
    disarm();
  }, [disabled, open, disarm]);
  useEffect(() => {
    const node = armedOn.current;
    if (!armed || open || !node) return;
    let frame = 0;
    const check = () => {
      if (isShown(node)) {
        frame = requestAnimationFrame(check);
        return;
      }
      if (node.isConnected) tellLeft(node, armedAt.current);
      // NOTE: fazer-ai/projects#1696. With no child left there is nobody to tell, and the open Radix
      // still has pending would fire and close another tooltip: a fresh Radix root drops it.
      else if (childGone.current) setGeneration((g) => g + 1);
      else owed.current = true;
      disarm();
    };
    frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }, [armed, open, disarm]);
  return (
    <TooltipPrimitive.Root key={generation} open={open} onOpenChange={setOpen}>
      <TooltipPrimitive.Trigger
        asChild={asChild}
        ref={trigger}
        onPointerMove={onPointerMove}
        onPointerLeave={disarm}
        onFocus={unheard}
      >
        {children}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal container={portalContainer}>
        <TooltipPrimitive.Content
          ref={box}
          {...{ [TOOLTIP_CONTENT]: disabled ? "off" : "on" }}
          side={side}
          align={align}
          sideOffset={sideOffset}
          collisionPadding={8}
          // NOTE: `whitespace-pre-wrap break-words` + a max width instead of
          // `whitespace-nowrap`: a nowrap tooltip grows past the viewport on any
          // sentence-length hint, and collision padding cannot save a box that is
          // wider than the screen.
          className={cn(
            "z-(--z-tooltip) rounded-md border border-border bg-bg-primary px-2.5 py-1.5 text-xs break-words whitespace-pre-wrap text-text-primary shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0",
            contentClassName ?? "max-w-xs",
            // NOTE: #1210, from fullstack-master#925. Turned off, it never shows: an open that lands in the same
            // commit as the switch mounts the content until the close above, and its exit animation
            // would show it fading; `display: none` also makes Radix drop it with no animation.
            { hidden: disabled },
          )}
        >
          {content}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
