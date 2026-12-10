import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { type ReactElement, type ReactNode, useState } from "react";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { cn } from "@/client/lib/utils";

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
  // NOTE: fazer-ai/projects#412. While disabled the Root is told `open={false}`, so Radix asks to open
  // on a focus but never reports the close that follows (its controlled value was already false), and
  // the request stayed here: enabled again after the focus had left, the tooltip showed on nothing (the
  // bell's, behind a discard confirmation). Disabled forgets any request to open.
  if (disabled && open) setOpen(false);
  return (
    <TooltipPrimitive.Root open={open && !disabled} onOpenChange={setOpen}>
      <TooltipPrimitive.Trigger asChild={asChild}>
        {children}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal container={portalContainer}>
        <TooltipPrimitive.Content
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
          )}
        >
          {content}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
