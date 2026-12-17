import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { cn } from "@/client/lib/utils";

// NOTE: TOOLTIP_OPEN in @radix-ui/react-tooltip, not exported. An open tooltip closes on it through
// Radix's own close, which is what starts the provider's skip-delay timer.
const CLOSE_TOOLTIPS = "tooltip.open";

// NOTE: #1208. Marks every tooltip's content, so one can tell whether another tooltip is open; a
// closed one still fading out stays mounted with `data-state="closed"`, and one turned off is "off" (two
// turned off in one commit would each close alone, and neither through Radix, #1210), and neither counts.
const TOOLTIP_CONTENT = "data-tooltip-content";

// NOTE: #1203, from fullstack-master#921. Radix keeps a pending hover open, and the mark that a
// pointer move opened the tooltip, until a pointerleave. A pointerout whose related target is the
// trigger's parent makes React fire the leave on the trigger alone.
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
  const trigger = useRef<HTMLButtonElement | null>(null);
  const movedAt = useRef<{ x: number; y: number } | null>(null);
  // NOTE: review r1 of #1211. Enabled and opened again before the microtask below runs, the content
  // is its own and fresh, so the stale close stands down.
  const still = useRef(false);
  still.current = disabled && open;
  // NOTE: fazer-ai/projects#412 and #1203. Disabled, the trigger asks Radix for nothing (a default
  // prevented before Radix's own handler skips it): a request to open would close any other open
  // tooltip and, refused here, leave one behind for when it is enabled again (the bell's, shown on
  // nothing behind a discard confirmation). Turned off while open, it closes through Radix, so the
  // provider starts its skip-delay timer and the next tooltip waits its delay again; a hover still
  // waiting out its delay is told the pointer left, which drops the open Radix has pending, an open
  // that would close another tooltip when it fires.
  const unheard = disabled
    ? (e: FocusEvent<HTMLElement>) => e.preventDefault()
    : undefined;
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    if (disabled) e.preventDefault();
    else if (!e.defaultPrevented && e.pointerType !== "touch")
      movedAt.current = { x: e.clientX, y: e.clientY };
  };
  useLayoutEffect(() => {
    if (!disabled) return;
    if (open) {
      document.dispatchEvent(new CustomEvent(CLOSE_TOOLTIPS));
      // NOTE: an open that commits together with turning it off mounts the content only on the
      // portal's next render, and Radix adds the content's close listener in a passive effect of
      // that one; React flushes both before a microtask runs, so the close is asked again then.
      // The event closes every open tooltip, so with another one opened in that same commit (#1208)
      // this one closes alone: the provider then follows the other one, whose own close starts its
      // skip-delay.
      queueMicrotask(() => {
        if (!still.current) return;
        const other = document.querySelector(
          `[${TOOLTIP_CONTENT}="on"]:not([data-state="closed"])`,
        );
        if (other) setOpen(false);
        else document.dispatchEvent(new CustomEvent(CLOSE_TOOLTIPS));
      });
    }
    const node = trigger.current;
    if (movedAt.current && node?.isConnected) tellLeft(node, movedAt.current);
    movedAt.current = null;
  }, [disabled, open]);
  return (
    <TooltipPrimitive.Root open={open} onOpenChange={setOpen}>
      <TooltipPrimitive.Trigger
        ref={trigger}
        asChild={asChild}
        onFocus={unheard}
        onPointerMove={onPointerMove}
        onPointerLeave={() => {
          movedAt.current = null;
        }}
      >
        {children}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal container={portalContainer}>
        <TooltipPrimitive.Content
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
            // NOTE: #1210, from fullstack-master#925. Turned off, it never shows: an open that lands in
            // the same commit as the switch mounts the content until the close, and its exit animation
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
