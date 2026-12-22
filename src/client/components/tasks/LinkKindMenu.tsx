import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import {
  ArrowDownLeft,
  ArrowLeftFromLine,
  ArrowRightFromLine,
  ArrowUpRight,
  Check,
  ChevronDown,
  ClipboardCopy,
  ClipboardPaste,
  CopyCheck,
  CopyX,
  CornerDownRight,
  Link2,
  ListTree,
  type LucideIcon,
  OctagonPause,
  OctagonX,
} from "lucide-react";
import { useId, useRef } from "react";
import { menuContentCls, menuItemCls } from "@/client/components/menu-classes";
import { usePortalContainer } from "@/client/components/PortalContainer";
import { useOutsideCloseFocus } from "@/client/hooks/useOutsideCloseFocus";
import type { LinkKind } from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";

// NOTE: one icon per kind, the two directions of a pair from the same family. Exhaustive, so a kind
// the API learns fails `tsc` here until it has its own.
const LINK_KIND_ICONS: Record<LinkKind, LucideIcon> = {
  RELATED: Link2,
  BLOCKS: OctagonX,
  BLOCKED_BY: OctagonPause,
  SUBTASK_OF: CornerDownRight,
  PARENT_OF: ListTree,
  PRECEDES: ArrowRightFromLine,
  FOLLOWS: ArrowLeftFromLine,
  DUPLICATE_OF: CopyX,
  DUPLICATED_BY: CopyCheck,
  REFERENCES: ArrowUpRight,
  REFERENCED_BY: ArrowDownLeft,
  // NOTE: by the arrow each one draws: into the clipboard for a copy taken from another task, out of
  // it for one made to another.
  COPIED_FROM: ClipboardCopy,
  COPIED_TO: ClipboardPaste,
};

export function LinkKindIcon({
  kind,
  className,
}: {
  kind: LinkKind;
  className?: string;
}) {
  // NOTE: a server newer than this client can answer a kind it does not know.
  const Icon = LINK_KIND_ICONS[kind] ?? Link2;
  return (
    <Icon
      data-link-icon={kind}
      className={cn("h-4 w-4 shrink-0", className)}
      aria-hidden="true"
    />
  );
}

// The kind of link about to be added. A menu and not the native select, whose options cannot carry
// an icon.
export function LinkKindMenu({
  label,
  kinds,
  value,
  kindLabel,
  onChange,
}: {
  label: string;
  kinds: readonly LinkKind[];
  value: LinkKind;
  kindLabel: (kind: LinkKind) => string;
  onChange: (kind: LinkKind) => void;
}) {
  const portalContainer = usePortalContainer();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const outsideFocus = useOutsideCloseFocus(triggerRef);
  const labelId = useId();
  const valueId = useId();
  return (
    <DropdownMenuPrimitive.Root modal={false}>
      <DropdownMenuPrimitive.Trigger
        ref={triggerRef}
        aria-labelledby={`${labelId} ${valueId}`}
        className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border-hover bg-bg-tertiary px-2.5 text-sm text-text-primary transition-colors outline-none focus-visible:border-border-focus focus-visible:ring-2 focus-visible:ring-accent-soft"
      >
        <span id={labelId} hidden>
          {label}
        </span>
        <LinkKindIcon kind={value} className="text-text-muted" />
        <span id={valueId}>{kindLabel(value)}</span>
        <ChevronDown
          className="h-4 w-4 shrink-0 text-text-muted"
          aria-hidden="true"
        />
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          onPointerDownOutside={outsideFocus.onPointerDownOutside}
          onCloseAutoFocus={outsideFocus.onCloseAutoFocus}
          className={cn(
            menuContentCls
              .replace("z-(--z-dropdown)", "z-(--z-popover)")
              .replace("overflow-hidden", "overflow-x-hidden overflow-y-auto"),
            "max-h-(--radix-dropdown-menu-content-available-height) min-w-52",
          )}
        >
          <DropdownMenuPrimitive.RadioGroup
            value={value}
            onValueChange={(next) => onChange(next as LinkKind)}
          >
            {kinds.map((kind) => (
              <DropdownMenuPrimitive.RadioItem
                key={kind}
                value={kind}
                data-kind={kind}
                className={menuItemCls}
              >
                <LinkKindIcon kind={kind} />
                <span className="flex-1">{kindLabel(kind)}</span>
                <span className="flex w-3.5 justify-center">
                  <DropdownMenuPrimitive.ItemIndicator>
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  </DropdownMenuPrimitive.ItemIndicator>
                </span>
              </DropdownMenuPrimitive.RadioItem>
            ))}
          </DropdownMenuPrimitive.RadioGroup>
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}
