import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import { Link2, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { useTranslation } from "react-i18next";
import { usePortalContainer } from "@/client/components/PortalContainer";
import {
  menuContentCls,
  menuItemBaseCls,
} from "@/client/components/projects/ProjectMenu";
import { useOutsideCloseFocus } from "@/client/hooks/useOutsideCloseFocus";
import { cn } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#340. Every comment's "⋯": "Copy link" for anyone who reads it, Edit and
// Delete for whoever may (the author, as before; the server stays the judge). Reacting is the row
// under the comment's, not this menu's (fazer-ai/projects#474). Edit and Delete run
// once the menu has handed the focus back to its trigger, or the editor's autofocus and the
// confirmation's focus would be pulled back out of them (the same race `ProjectMenu` waits out).
export function CommentMenu({
  mine,
  onCopyLink,
  onEdit,
  onDelete,
  editable = true,
}: {
  mine: boolean;
  // NOTE: false while a tick of the comment is on the wire (fazer-ai/projects#454): an edit started
  // then would begin from a body the tick is changing.
  editable?: boolean;
  // NOTE: none for a comment still waiting to be sent: its link would name an id the server never
  // gives it (Codex r94 on #438).
  onCopyLink?: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const portalContainer = usePortalContainer();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const outsideFocus = useOutsideCloseFocus(triggerRef);
  const pendingRef = useRef<(() => void) | null>(null);
  const later = (run: () => void) => () => {
    pendingRef.current = run;
  };
  const item = (
    icon: typeof Link2,
    label: string,
    onSelect: () => void,
    danger = false,
  ): ReactNode => {
    const Icon = icon;
    return (
      <DropdownMenuPrimitive.Item
        onSelect={onSelect}
        className={cn(menuItemBaseCls, {
          "text-error": danger,
          "text-text-secondary data-[highlighted]:text-text-primary": !danger,
        })}
      >
        <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span className="flex-1">{label}</span>
      </DropdownMenuPrimitive.Item>
    );
  };
  // NOTE: a comment still waiting to be sent has nothing to offer (Codex r102 on #438).
  if (!mine && !onCopyLink) return null;
  return (
    <DropdownMenuPrimitive.Root modal={false}>
      <DropdownMenuPrimitive.Trigger asChild ref={triggerRef}>
        <button
          type="button"
          aria-label={t("task.comments.actions", "Comment actions")}
          className="ml-auto rounded p-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover data-[state=open]:text-text-primary"
        >
          <MoreHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          align="end"
          sideOffset={4}
          collisionPadding={8}
          className={cn(menuContentCls, "min-w-44")}
          onPointerDownOutside={outsideFocus.onPointerDownOutside}
          onCloseAutoFocus={() => {
            outsideFocus.onCloseAutoFocus();
            const run = pendingRef.current;
            pendingRef.current = null;
            if (run) setTimeout(run, 0);
          }}
        >
          {onCopyLink &&
            item(Link2, t("task.comments.copyLink", "Copy link"), onCopyLink)}
          {mine &&
            editable &&
            item(
              Pencil,
              t("task.comments.edit", "Edit comment"),
              later(onEdit),
            )}
          {mine &&
            item(
              Trash2,
              t("task.comments.delete", "Delete comment"),
              later(onDelete),
              true,
            )}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}
