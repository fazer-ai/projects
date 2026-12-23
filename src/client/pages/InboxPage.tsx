import type { TFunction } from "i18next";
import {
  Archive,
  Bell,
  BellDot,
  Check,
  CheckCheck,
  Inbox as InboxIcon,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import { Button } from "@/client/components/Button";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { NotificationItem } from "@/client/components/notifications/NotificationItem";
import { NotificationSettingsLink } from "@/client/components/notifications/NotificationSettingsLink";
import { useOpenNotification } from "@/client/components/notifications/useOpenNotification";
import { PageContainer } from "@/client/components/PageContainer";
import { SegmentedControl } from "@/client/components/SegmentedControl";
import { Select } from "@/client/components/Select";
import { useToast } from "@/client/components/Toast";
import {
  useBugReportsEnabled,
  useInstanceOperator,
} from "@/client/contexts/AuthContext";
import { useNotificationsLive } from "@/client/contexts/NotificationsContext";
import { useInboxList } from "@/client/hooks/useInboxList";
import { useOfflineScreen } from "@/client/hooks/useOfflineScreen";
import {
  archiveNotifications,
  markNotificationsRead,
  type Notification,
} from "@/client/lib/notifications";
import {
  NOTIFICATION_EVENT_KINDS,
  type NotificationEventKind,
  offeredKinds,
} from "@/shared/notifications";

export { INBOX_PAGE_SIZE } from "@/client/hooks/useInboxList";

const SHOW_VALUES = ["unread", "all", "archived"] as const;
type Show = (typeof SHOW_VALUES)[number];

// NOTE: exhaustive over the kinds a person can filter by (fazer-ai/projects#278), so a kind added to
// `NOTIFICATION_EVENT_KINDS` without a name here fails `tsc` instead of showing its key.
function kindFilterLabel(kind: NotificationEventKind, t: TFunction): string {
  switch (kind) {
    case "mention":
      return t("inbox.filter.mention", "Mentions");
    case "assignment":
      return t("inbox.filter.assignment", "Assignments");
    case "agent_created":
      return t("inbox.filter.agent_created", "Created by agents");
    case "comment":
      return t("inbox.filter.comment", "Comments");
    case "reminder":
      return t("inbox.filter.reminder", "Reminders");
    case "review":
      return t("inbox.filter.review", "Reviews");
    case "bug_report":
      return t("inbox.filter.bug_report", "Bug reports");
    case "bug_report_update":
      return t("inbox.filter.bug_report_update", "Updates on my reports");
    case "merged":
      return t("inbox.filter.merged", "Merged tasks");
    default:
      kind satisfies never;
      return t("inbox.filter.other", "Other notifications");
  }
}

function parseShow(value: string | null): Show {
  return SHOW_VALUES.includes(value as Show) ? (value as Show) : "all";
}

// NOTE: any kind the Inbox knows. The page keeps it only when this person is offered it
// (`offeredKinds`, fazer-ai/projects#1251).
function parseKind(value: string | null): NotificationEventKind | undefined {
  return NOTIFICATION_EVENT_KINDS.includes(value as NotificationEventKind)
    ? (value as NotificationEventKind)
    : undefined;
}

// NOTE: The Inbox (fazer-ai/projects#88): the person's notifications, newest first, filtered by unread
// or archived and by kind, with the filters in the address so a refresh or a shared link keeps them.
// Opening an item marks it read and opens the task; each row also marks read or archives on its own.
export function InboxPage() {
  useOfflineScreen(true);
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [params, setParams] = useSearchParams();
  const show = parseShow(params.get("show"));
  const kindFilters = offeredKinds(useInstanceOperator() ? "ADMIN" : "USER", {
    bugReports: useBugReportsEnabled(),
  });
  // NOTE: fazer-ai/projects#1251. A kind this person is no longer offered (a saved link to bug reports
  // after a demotion, or with the reports off) reads as all kinds, so the select and the list agree.
  const asked = parseKind(params.get("kind"));
  const kind = asked && kindFilters.includes(asked) ? asked : undefined;
  // NOTE: fazer-ai/projects#974. Paged by cursor, the next page added below the rows on screen
  // (`useInboxList`).
  const list = useInboxList({
    unread: show === "unread",
    archived: show === "archived",
    kind,
  });
  const { invalidate } = useNotificationsLive(list.reload);
  const openNotification = useOpenNotification();
  const [busy, setBusy] = useState(false);

  const setFilter = (key: "show" | "kind", value: string | undefined) => {
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  };

  const run = async (write: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    try {
      await write();
      await invalidate();
    } catch {
      showToast(failure, "error");
    } finally {
      setBusy(false);
    }
  };
  const markFailed = t(
    "inbox.markFailed",
    "Could not mark the notifications as read",
  );
  const markRead = (notification: Notification) =>
    run(() => markNotificationsRead({ ids: [notification.id] }), markFailed);
  const archive = (notification: Notification) =>
    run(
      () => archiveNotifications([notification.id]),
      t("inbox.archiveFailed", "Could not archive the notification"),
    );

  const page = list.page;
  // NOTE: the unread count of the kind on screen, the whole one with no kind (fazer-ai/projects#228):
  // filtered to mentions it said "Unread (12)" next to two rows, and "Mark all read" marked every
  // kind. Both follow the filter now; the bell keeps the whole count.
  const unread = page?.kindUnread ?? 0;
  const rows = list.rows;
  return (
    <PageContainer size="narrow" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-text-primary">
          {t("inbox.title", "Inbox")}
        </h1>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={() =>
              run(
                () =>
                  markNotificationsRead(
                    kind ? { all: true, kinds: [kind] } : { all: true },
                  ),
                markFailed,
              )
            }
            disabled={unread === 0 || busy}
          >
            <CheckCheck className="h-4 w-4" aria-hidden="true" />
            {t("inbox.markAllRead", "Mark all read")}
          </Button>
          <NotificationSettingsLink />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl<Show>
          aria-label={t("inbox.show", "Show")}
          value={show}
          onChange={(value) =>
            setFilter("show", value === "all" ? undefined : value)
          }
          options={[
            {
              value: "all",
              label: t("inbox.showAll", "All"),
              icon: InboxIcon,
            },
            {
              value: "unread",
              label: t("inbox.showUnread", "Unread"),
              icon: BellDot,
              count: unread > 0 ? unread : undefined,
            },
            {
              value: "archived",
              label: t("inbox.showArchived", "Archived"),
              icon: Archive,
            },
          ]}
        />
        <div className="w-full sm:w-56">
          <Select
            aria-label={t("inbox.kind", "Kind")}
            value={kind ?? ""}
            onChange={(event) =>
              setFilter("kind", event.target.value || undefined)
            }
          >
            <option value="">{t("inbox.allKinds", "All kinds")}</option>
            {kindFilters.map((value) => (
              <option key={value} value={value}>
                {kindFilterLabel(value, t)}
              </option>
            ))}
          </Select>
        </div>
      </div>
      <DataBoundary
        loading={list.loading}
        error={list.error !== null}
        errorStatus={list.error?.status}
        onRetry={list.reload}
        retrying={list.retrying}
        isEmpty={rows.length === 0}
        empty={
          <EmptyState
            icon={Bell}
            title={
              show === "unread"
                ? t("inbox.emptyUnreadTitle", "All caught up")
                : t("inbox.emptyTitle", "Nothing here")
            }
            description={t(
              "inbox.emptyDescription",
              "Mentions, assignments, comments on what you follow and reminders show up here.",
            )}
          />
        }
      >
        <ul className="flex flex-col divide-y divide-border rounded-lg border border-border">
          {rows.map((notification) => (
            <li
              key={notification.id}
              className="flex flex-col gap-1 p-1 sm:flex-row sm:items-center"
            >
              <div className="min-w-0 flex-1">
                <NotificationItem
                  notification={notification}
                  onOpen={openNotification}
                />
              </div>
              <div className="flex shrink-0 items-center justify-end gap-1 self-end px-2 pb-1 sm:w-72 sm:self-center sm:pb-0">
                {notification.readAt === null && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => markRead(notification)}
                    disabled={busy}
                  >
                    <Check className="h-4 w-4" aria-hidden="true" />
                    {t("inbox.markRead", "Mark read")}
                  </Button>
                )}
                {notification.archivedAt === null && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => archive(notification)}
                    disabled={busy}
                  >
                    <Archive className="h-4 w-4" aria-hidden="true" />
                    {t("inbox.archive", "Archive")}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
        {list.hasMore && (
          <div className="flex justify-center">
            <Button
              variant="secondary"
              size="sm"
              onClick={() =>
                list
                  .loadMore()
                  .catch(() =>
                    showToast(
                      t(
                        "inbox.loadMoreFailed",
                        "Could not load more notifications",
                      ),
                      "error",
                    ),
                  )
              }
              loading={list.loadingMore}
            >
              {t("inbox.loadMore", "Load more")}
            </Button>
          </div>
        )}
      </DataBoundary>
    </PageContainer>
  );
}
