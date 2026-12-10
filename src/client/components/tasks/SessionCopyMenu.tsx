import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu";
import {
  ChevronDown,
  type Copy,
  Folder,
  Hash,
  Settings,
  Terminal,
  Trash2,
} from "lucide-react";
import { type MouseEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { buttonClasses } from "@/client/components/Button";
import { useLeaveModal } from "@/client/components/Modal";
import { usePortalContainer } from "@/client/components/PortalContainer";
import {
  menuContentCls,
  menuItemBaseCls,
  menuItemCls,
} from "@/client/components/projects/ProjectMenu";
import { useToast } from "@/client/components/Toast";
import { useOutsideCloseFocus } from "@/client/hooks/useOutsideCloseFocus";
import { cn } from "@/client/lib/utils";

// NOTE: a long folder makes a tall preview, so the menu fits the room Radix measured and scrolls, and
// the actions below the preview stay reachable on a phone. The shared menu's `overflow-hidden` is
// swapped, not overridden: a class added after it would not win, since Tailwind orders the rules.
const scrollingMenuCls = `${menuContentCls.replace("overflow-hidden", "overflow-x-hidden overflow-y-auto")} max-h-(--radix-dropdown-menu-content-available-height) max-w-(--radix-dropdown-menu-content-available-width)`;

// NOTE: the chevron beside the row's main action (fazer-ai/projects#1042): each value of the session
// on its own (the command, the folder, the id), and the way to where the command is changed. The
// main button keeps copying what it copied before.
export function SessionCopyMenu({
  command,
  cwd,
  sessionId,
  clientLabel,
  heading,
  previews = [],
  onRemove,
  footer,
}: {
  command: string | null;
  cwd: string | null;
  sessionId: string;
  clientLabel: string;
  heading?: string | null;
  previews?: readonly string[];
  onRemove?: () => void;
  footer?: string;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const portalContainer = usePortalContainer();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const outsideFocus = useOutsideCloseFocus(triggerRef);
  const pendingRef = useRef<(() => void) | null>(null);
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const leave = useLeaveModal();
  // NOTE: both links leave for another page, so inside the task panel they go through
  // `useLeaveModal`, which asks first when the panel holds a draft (docs/unsaved-changes.md), as
  // the person card's link does. The menu closes first and the navigation runs once it has. A
  // modified click (a new tab) is the browser's.
  const leaveTo = (to: string) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    pendingRef.current = () => leave(() => navigate(to));
    setOpen(false);
  };
  const copy = async (value: string, done: string) => {
    try {
      await navigator.clipboard.writeText(value);
      showToast(done, "success");
    } catch {
      showToast(t("common.copyFailed", "Could not copy"), "error");
    }
  };
  const item = (icon: typeof Copy, label: string, onSelect: () => void) => {
    const Icon = icon;
    return (
      <DropdownMenuPrimitive.Item onSelect={onSelect} className={menuItemCls}>
        <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />
        <span className="flex-1">{label}</span>
      </DropdownMenuPrimitive.Item>
    );
  };
  return (
    <DropdownMenuPrimitive.Root
      modal={false}
      open={open}
      onOpenChange={setOpen}
    >
      <DropdownMenuPrimitive.Trigger asChild ref={triggerRef}>
        <button
          type="button"
          aria-label={t(
            "task.agentSessions.moreCopy",
            "More ways to copy the {{client}} session",
            { client: clientLabel },
          )}
          className={cn(
            buttonClasses("secondary", "sm"),
            "rounded-l-none border-l-0 px-1.5 data-[state=open]:bg-bg-hover",
          )}
        >
          <ChevronDown aria-hidden="true" />
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal container={portalContainer}>
        <DropdownMenuPrimitive.Content
          align="start"
          sideOffset={4}
          collisionPadding={8}
          // NOTE: a long folder makes a tall preview: the menu fits the room Radix measured and
          // scrolls, so the actions below it stay reachable on a phone.
          className={scrollingMenuCls}
          onPointerDownOutside={outsideFocus.onPointerDownOutside}
          onCloseAutoFocus={() => {
            outsideFocus.onCloseAutoFocus();
            const run = pendingRef.current;
            pendingRef.current = null;
            if (run) setTimeout(run, 0);
          }}
        >
          {heading && (
            <div className="max-w-80 px-2 pt-1.5 text-sm font-medium break-words text-text-primary sm:max-w-96">
              {heading}
            </div>
          )}
          {previews.length > 0 && (
            <>
              <div className="flex max-w-80 flex-col gap-1 px-2 py-1.5 font-mono text-xs break-all whitespace-pre-wrap text-text-secondary select-text sm:max-w-96">
                {previews.map((line) => (
                  <span key={line}>{line}</span>
                ))}
              </div>
              <DropdownMenuPrimitive.Separator className="my-1 h-px bg-border" />
            </>
          )}
          {command !== null &&
            item(
              Terminal,
              t("task.agentSessions.copyCommandItem", "Copy command"),
              () =>
                void copy(
                  command,
                  t("task.agentSessions.copiedCommand", "Command copied"),
                ),
            )}
          {cwd &&
            item(
              Folder,
              t("task.agentSessions.copyFolderItem", "Copy folder"),
              () =>
                void copy(
                  cwd,
                  t("task.agentSessions.copiedFolder", "Folder copied"),
                ),
            )}
          {item(
            Hash,
            t("task.agentSessions.copyIdItem", "Copy session ID"),
            () =>
              void copy(
                sessionId,
                t("task.agentSessions.copiedId", "Session ID copied"),
              ),
          )}
          <DropdownMenuPrimitive.Separator className="my-1 h-px bg-border" />
          <DropdownMenuPrimitive.Item asChild className={menuItemCls}>
            <Link to="/settings/agents" onClick={leaveTo("/settings/agents")}>
              <Settings aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="flex-1">
                {t("task.agentSessions.editCommand", "Edit my command")}
              </span>
            </Link>
          </DropdownMenuPrimitive.Item>
          {onRemove && (
            <DropdownMenuPrimitive.Item
              onSelect={() => {
                pendingRef.current = onRemove;
              }}
              className={cn(menuItemBaseCls, "text-error")}
            >
              <Trash2 aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span className="flex-1">
                {t("task.agentSessions.removeItem", "Remove from this task")}
              </span>
            </DropdownMenuPrimitive.Item>
          )}
          {footer && (
            <DropdownMenuPrimitive.Separator className="my-1 h-px bg-border" />
          )}
          {/* NOTE: at the bottom, whose agent the session is and when it was last seen, as text: a link to
              the agent's page was cut as something nobody would use (Gabriel, 03/12/2026). */}
          {footer && (
            <div className="px-2 py-1 text-xs text-text-muted">{footer}</div>
          )}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}
