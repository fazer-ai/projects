import { Bell, CheckCheck } from "lucide-react";
import { type Ref, useState } from "react";
import { useTranslation } from "react-i18next";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { NotificationItem } from "@/client/components/notifications/NotificationItem";
import { NotificationSettingsLink } from "@/client/components/notifications/NotificationSettingsLink";
import { PanelLink } from "@/client/components/notifications/PanelLink";
import { useOpenNotification } from "@/client/components/notifications/useOpenNotification";
import { usePortalContainer } from "@/client/components/PortalContainer";
import * as PopoverPrimitive from "@/client/components/RadixPopover";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import { Tooltip } from "@/client/components/Tooltip";
import {
  useNotifications,
  useNotificationsLive,
} from "@/client/contexts/NotificationsContext";
import { useLoadOnOpen } from "@/client/hooks/useLoadOnOpen";
import { useResource } from "@/client/hooks/useResource";
import {
  fetchNotifications,
  markNotificationsRead,
  type Notification,
} from "@/client/lib/notifications";
import { cn } from "@/client/lib/utils";

export const BELL_PANEL_LIMIT = 8;
const BADGE_MAX = 99;
const LOADING_ROWS = [0, 1, 2, 3, 4, 5, 6, 7];

// NOTE: The header's way into the Inbox: the live unread count on a bell, and a panel with the most
// recent notifications, "mark all read", the link to the whole page and, when some unread ones are
// older than the panel reaches, how many and a link to them. The count is the server's
// (`NotificationsContext`); the panel only loads while it is open.
export function NotificationBell({
  revealLoadingAfterMs,
}: {
  // NOTE: for tests, as in PickerPopover. Callers leave it alone.
  revealLoadingAfterMs?: number;
} = {}) {
  const portalContainer = usePortalContainer();
  const { t } = useTranslation();
  const { unread } = useNotifications();
  const [open, setOpen] = useState(false);
  // NOTE: the holdout verifier on #404. Closing the list hands the focus back to the bell, and its
  // tooltip opened on that focus, so the next Escape closed the tooltip instead of the task panel
  // around it. Quiet until the focus or the pointer leaves the bell.
  const [quiet, setQuiet] = useState(false);
  const label = t("inbox.title", "Inbox");
  const count = unread ?? 0;
  const badge = count > BADGE_MAX ? `${BADGE_MAX}+` : String(count);
  const name =
    count > 0
      ? t("inbox.bellUnread", "{{label}}, {{count}} unread", { label, count })
      : label;
  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuiet(true);
      }}
    >
      <Tooltip content={label} disabled={open || quiet}>
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            aria-label={name}
            onBlur={() => setQuiet(false)}
            onPointerLeave={() => setQuiet(false)}
            className="relative inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border-hover bg-bg-tertiary text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary data-[state=open]:bg-bg-hover data-[state=open]:text-text-primary"
          >
            <Bell className="h-4 w-4" aria-hidden="true" />
            {count > 0 && (
              <span
                aria-hidden="true"
                data-testid="notification-badge"
                className="absolute -top-1.5 -right-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-accent-solid px-1 text-2xs leading-none font-semibold text-accent-foreground"
              >
                {badge}
              </span>
            )}
          </button>
        </PopoverPrimitive.Trigger>
      </Tooltip>
      <PopoverPrimitive.Portal container={portalContainer}>
        <BellPanel
          open={open}
          label={label}
          unread={count}
          onNavigate={() => {
            // NOTE: Codex r3 on #404. A close by navigation hands the focus back too.
            setOpen(false);
            setQuiet(true);
          }}
          revealLoadingAfterMs={revealLoadingAfterMs}
        />
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

// NOTE: fazer-ai/projects#243. The panel renders the popover's content itself, because the list it
// loads decides when the content shows (useLoadOnOpen): drawn as it opened, it showed the loading
// rows (345px tall) and shrank into one notification (146px) or grew into eight (512px) a moment
// later. It mounts with each opening, so every opening loads afresh, and stays through the exit
// animation with what it showed. `ref` is the Portal's: Radix finds the node it waits on for the exit
// animation through it, and without it the panel was removed at once.
function BellPanel({
  ref,
  open,
  label,
  unread,
  onNavigate,
  revealLoadingAfterMs,
}: {
  ref?: Ref<HTMLDivElement>;
  open: boolean;
  label: string;
  unread: number;
  onNavigate: () => void;
  revealLoadingAfterMs?: number;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  // NOTE: newest first, in a fixed order (fazer-ai/projects#655): with the unread ones first (#228) a
  // notification just read jumped below every unread one on the next reread, and out of the panel
  // past eight unread. Reading one changes how it looks, never where it is; the unread ones older
  // than the eight are counted in the footer instead, which is what #228 needed.
  const list = useResource(
    () => fetchNotifications({ limit: BELL_PANEL_LIMIT, grouped: true }),
    [],
  );
  // NOTE: from the list's own answer, so the count and the rows are one reading of the Inbox.
  const unreadOutside = list.data
    ? list.data.unread -
      list.data.data.filter((item) => item.readAt === null).length
    : 0;
  const { invalidate } = useNotificationsLive(list.reload);
  const openNotification = useOpenNotification();
  const [marking, setMarking] = useState(false);
  const { slow, live, contentProps, revealClassName } = useLoadOnOpen({
    open,
    loaded: !list.loading,
    revealLoadingAfterMs,
  });

  const markAll = async () => {
    // NOTE: Radix puts the focus in the panel as it opens, on this button, while the panel may still
    // be out of sight; an Enter there must not act on what nobody has seen.
    if (!live) return;
    setMarking(true);
    try {
      await markNotificationsRead({ all: true });
      await invalidate();
    } catch {
      showToast(
        t("inbox.markFailed", "Could not mark the notifications as read"),
        "error",
      );
    } finally {
      setMarking(false);
    }
  };
  const onOpen = (notification: Notification) => {
    onNavigate();
    openNotification(notification);
  };

  return (
    <PopoverPrimitive.Content
      ref={ref}
      align="end"
      sideOffset={6}
      collisionPadding={8}
      aria-label={label}
      {...contentProps}
      className={cn(
        "z-(--z-dropdown) flex max-h-[min(32rem,calc(100dvh-5rem))] w-[min(24rem,calc(100vw-1rem))] flex-col overflow-hidden rounded-lg border border-border-hover bg-bg-secondary shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
        revealClassName,
        // NOTE: once the loading rows showed, the panel keeps its full height until it closes: any
        // answer, none or eight, then fits without the panel changing size.
        { "h-[min(32rem,calc(100dvh-5rem))]": slow },
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <h2 className="text-sm font-semibold text-text-primary">
          {t("inbox.title", "Inbox")}
        </h2>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={markAll}
            disabled={unread === 0 || marking}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-50"
          >
            <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
            {t("inbox.markAllRead", "Mark all read")}
          </button>
          <NotificationSettingsLink live={live} onNavigate={onNavigate} />
        </div>
      </div>
      <div
        className={cn("min-h-0 flex-1 overflow-y-auto p-1", {
          "overflow-hidden": list.loading,
        })}
      >
        <DataBoundary
          // NOTE: the loading rows, and their announcement, only once the wait ran out; before
          // that the panel is out of sight and an answer may still beat the indicator.
          loading={list.loading && slow}
          // NOTE: a retry after a failure that came before the loading rows (Codex r2 on #247). The
          // latch keeps the panel on screen, so the retry shows its progress on the error's own
          // Retry, at the panel's size: switching to the loading rows here would change it.
          retrying={list.loading && !!list.error}
          skeleton={
            <div className="flex flex-col">
              {LOADING_ROWS.map((row) => (
                <div key={row} className="flex items-start gap-3 px-3 py-2">
                  <Skeleton className="h-6 w-6 shrink-0" />
                  <div className="flex flex-1 flex-col gap-1.5">
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-4 w-full" />
                  </div>
                </div>
              ))}
            </div>
          }
          error={!!list.error}
          errorStatus={list.error?.status}
          onRetry={list.reload}
          isEmpty={list.data?.data.length === 0}
          empty={
            <EmptyState
              icon={Bell}
              title={t("inbox.emptyTitle", "Nothing here")}
              description={t(
                "inbox.emptyDescription",
                "Mentions, assignments, comments on what you follow and reminders show up here.",
              )}
            />
          }
        >
          <ul className="flex flex-col">
            {list.data?.data.map((notification) => (
              <li key={notification.id}>
                <NotificationItem
                  notification={notification}
                  onOpen={onOpen}
                  compact
                />
              </li>
            ))}
          </ul>
        </DataBoundary>
      </div>
      <div className="flex items-stretch border-t border-border">
        <PanelLink
          to="/inbox"
          live={live}
          onNavigate={onNavigate}
          className="flex-1 px-3 py-2 text-center text-sm text-accent"
        >
          {t("inbox.seeAll", "See all notifications")}
        </PanelLink>
        {unreadOutside > 0 && (
          <PanelLink
            to="/inbox?show=unread"
            live={live}
            onNavigate={onNavigate}
            className="shrink-0 border-l border-border px-3 py-2 text-center text-sm font-medium text-text-primary"
          >
            {t("inbox.moreUnread", "{{count}} more unread", {
              count: unreadOutside,
            })}
          </PanelLink>
        )}
      </div>
    </PopoverPrimitive.Content>
  );
}
