import type { TFunction } from "i18next";
import { api } from "@/client/lib/api";
import { reviewVerb } from "@/client/lib/reviews";
import { idempotencyHeaders, unwrap } from "@/client/lib/tasks";
import { formatDate } from "@/client/lib/utils";
import type { NotificationKindName } from "@/shared/notifications";

// The client's side of the notification API (fazer-ai/projects#88): the Inbox, its unread count,
// and the preferences. Types come from the Eden treaty (docs/eden-treaty.md).

type Ok<T> = Exclude<NonNullable<T>, { error: string }>;

export type NotificationsPage = Ok<
  Awaited<ReturnType<typeof api.api.v1.notifications.get>>["data"]
>;
export type Notification = NotificationsPage["data"][number];
export type NotificationPreferences = Ok<
  Awaited<
    ReturnType<(typeof api.api.v1.me)["notification-preferences"]["get"]>
  >["data"]
>;
export type PreferencesPatch = NonNullable<
  Parameters<(typeof api.api.v1.me)["notification-preferences"]["patch"]>[0]
>;

// NOTE: what a notification says its actor did, for the Inbox, the bell and the OS notification
// alike. Exhaustive over the kinds the API sends (fazer-ai/projects#278): a kind it learns to send
// without a sentence here fails `tsc`, and a kind this client does not know reads as a neutral
// sentence, never as the kind's name.
export function notificationVerb(
  notification: {
    kind: Notification["kind"];
    review: Parameters<typeof reviewVerb>[0];
  },
  t: TFunction,
): string {
  const kind = notification.kind;
  switch (kind) {
    case "mention":
      return t("inbox.kinds.mention", "mentioned you");
    case "assignment":
      return t("inbox.kinds.assignment", "assigned you a task");
    case "agent_created":
      return t("inbox.kinds.agent_created", "created a task for you");
    case "comment":
      return t("inbox.kinds.comment", "commented");
    case "reminder":
      return t("inbox.kinds.reminder", "Reminder");
    case "review":
      return reviewVerb(notification.review, t);
    case "export_request":
      return t(
        "inbox.kinds.export_request",
        "asked you to export your Pessoal",
      );
    case "bug_report":
      return t("inbox.kinds.bug_report", "New bug report");
    case "merged":
      return t("inbox.kinds.merged", "merged a task you follow into this one");
    default:
      kind satisfies never;
      return t("inbox.kinds.other", "sent you a notification");
  }
}

// NOTE: fazer-ai/projects#979. What a request to export one's Pessoal opens, as its line's name: it
// names no task or project. When the organization's deletion sent it, the line says by when.
export function exportRequestTarget(
  notification: Pick<Notification, "exportRequest">,
  t: TFunction,
  locale: string,
): string | null {
  const request = notification.exportRequest;
  if (!request) return null;
  if (request.reason === "deletion" && request.deletionDueAt)
    return t(
      "inbox.exportRequest.targetDeletion",
      "Export my Pessoal before deletion on {{date}}",
      { date: formatDate(request.deletionDueAt, locale) },
    );
  return t("inbox.exportRequest.target", "Export my Pessoal");
}

// NOTE: fazer-ai/projects#1251. What a new bug report's line names: the start of the report, which the
// server sends only to whoever can read the reports now, or its number for anyone else.
export function bugReportTarget(
  notification: Pick<Notification, "bugReport">,
  t: TFunction,
): string | null {
  const report = notification.bugReport;
  if (!report) return null;
  return (
    report.excerpt ??
    t("inbox.bugReport.target", "Bug report #{{id}}", { id: report.id })
  );
}

export interface NotificationQuery {
  unread?: boolean;
  kind?: NotificationKindName;
  archived?: boolean;
  ids?: readonly string[];
  unreadFirst?: boolean;
  limit?: number;
  offset?: number;
  // NOTE: fazer-ai/projects#974. Read below this id (the next page), or from the newest down to it.
  before?: string;
  through?: string;
}

export async function fetchNotifications(
  query: NotificationQuery = {},
  signal?: AbortSignal,
): Promise<NotificationsPage> {
  return unwrap(
    await api.api.v1.notifications.get({
      query: {
        ...(query.unread ? { unread: "true" } : {}),
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.archived ? { archived: "true" } : {}),
        ...(query.ids ? { ids: query.ids.join(",") } : {}),
        ...(query.unreadFirst ? { unreadFirst: "true" } : {}),
        ...(query.limit ? { limit: query.limit } : {}),
        ...(query.offset ? { offset: query.offset } : {}),
        ...(query.before ? { before: query.before } : {}),
        ...(query.through ? { through: query.through } : {}),
      } as never,
      ...(signal ? { fetch: { signal } } : {}),
    }),
  );
}

export async function fetchUnreadCount(): Promise<number> {
  return unwrap(await api.api.v1.notifications.counts.get()).unread;
}

export async function markNotificationsRead(
  target: { ids: string[] } | { all: true; kinds?: NotificationKindName[] },
): Promise<{ updated: number; unread: number }> {
  return unwrap(
    await api.api.v1.notifications.read.post(target, idempotencyHeaders()),
  );
}

export async function archiveNotifications(
  ids: string[],
): Promise<{ updated: number; unread: number }> {
  return unwrap(
    await api.api.v1.notifications.archive.post({ ids }, idempotencyHeaders()),
  );
}

export async function fetchPreferences(): Promise<NotificationPreferences> {
  return unwrap(await api.api.v1.me["notification-preferences"].get());
}

export async function patchPreferences(
  patch: PreferencesPatch,
): Promise<NotificationPreferences> {
  return unwrap(
    await api.api.v1.me["notification-preferences"].patch(
      patch,
      idempotencyHeaders(),
    ),
  );
}
