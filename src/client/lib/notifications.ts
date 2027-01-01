import type { TFunction } from "i18next";
import type { AttemptKind } from "@/api/lib/attempt-window";
import { api } from "@/client/lib/api";
import type { LanguageCode } from "@/client/lib/languages";
import { reviewVerb } from "@/client/lib/reviews";
import { idempotencyHeaders, unwrap } from "@/client/lib/tasks";
import { formatDate } from "@/client/lib/utils";
import { formatDecimalBytes } from "@/shared/bytes";
import {
  NOTIFICATIONS_WRITE_MAX_IDS,
  type NotificationKindName,
} from "@/shared/notifications";
import { storageDidNotFit } from "@/shared/storage-thresholds";

// The client's side of the notification API (fazer-ai/projects#88): the Inbox, its unread count,
// and the preferences. Types come from the Eden treaty (docs/eden-treaty.md).

type Ok<T> = Exclude<NonNullable<T>, { error: string }>;

export type NotificationsPage = Ok<
  Awaited<ReturnType<typeof api.api.v1.notifications.get>>["data"]
>;
export type Notification = NotificationsPage["data"][number];
export type NotificationGroup = NonNullable<Notification["group"]>;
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
    bugReportUpdate?: Notification["bugReportUpdate"];
    storage?: Notification["storage"];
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
    case "bug_report_update":
      return bugReportUpdateVerb(notification.bugReportUpdate, t);
    case "merged":
      return t("inbox.kinds.merged", "merged a task you follow into this one");
    case "storage_threshold":
      if (notification.storage && storageDidNotFit(notification.storage))
        return t(
          "inbox.kinds.storage_threshold.didNotFit",
          "An attachment did not fit in the storage",
        );
      return (notification.storage?.threshold ?? 0) >= 100
        ? t("inbox.kinds.storage_threshold.full", "Storage is full")
        : t("inbox.kinds.storage_threshold.reached", {
            threshold: notification.storage?.threshold ?? 0,
            defaultValue: "Storage at {{threshold}}%",
          });
    case "auth_burst":
      return t("inbox.kinds.auth_burst", "Many sign-in attempts");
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
  timeZone: string,
): string | null {
  const request = notification.exportRequest;
  if (!request) return null;
  if (request.reason === "deletion" && request.deletionDueAt)
    return t(
      "inbox.exportRequest.targetDeletion",
      "Export my Pessoal before deletion on {{date}}",
      { date: formatDate(request.deletionDueAt, locale, timeZone) },
    );
  return t("inbox.exportRequest.target", "Export my Pessoal");
}

// NOTE: fazer-ai/projects#843. The use when the threshold was reached, in numbers.
export function storageTarget(
  notification: Pick<Notification, "storage">,
  t: TFunction,
  locale: string,
): string | null {
  const { storage } = notification;
  if (!storage) return null;
  return t("inbox.storage.target", "{{used}} of {{allowed}} in use", {
    used: formatDecimalBytes(storage.usedBytes, locale),
    allowed: formatDecimalBytes(storage.allowedBytes, locale),
  });
}

function attemptKindLabel(kind: AttemptKind, t: TFunction): string {
  switch (kind) {
    case "signup_code":
      return t("inbox.authBurst.kinds.signupCode", "sign-up requested");
    case "signup":
      return t("inbox.authBurst.kinds.signup", "sign-up refused");
    case "sign_in_code":
      return t("inbox.authBurst.kinds.signInCode", "sign-in code requested");
    case "sign_in_code_use":
      return t("inbox.authBurst.kinds.signInCodeUse", "sign-in code refused");
    case "login":
      return t("inbox.authBurst.kinds.login", "login refused");
    case "password_reset_code":
      return t(
        "inbox.authBurst.kinds.passwordResetCode",
        "password reset requested",
      );
    case "password_reset":
      return t("inbox.authBurst.kinds.passwordReset", "password reset refused");
  }
}

// NOTE: fazer-ai/projects#1671. One address made many attempts: which one, then how many of each kind, the
// commonest first, and between when.
export function authBurstTarget(
  notification: Pick<Notification, "authBurst">,
  t: TFunction,
): string | null {
  const { authBurst } = notification;
  return authBurst
    ? t("inbox.authBurst.target", "From {{ip}}", { ip: authBurst.ip })
    : null;
}

export function authBurstDetail(
  notification: Pick<Notification, "authBurst">,
  t: TFunction,
  locale: string,
  timeZone: string,
): string | null {
  const { authBurst } = notification;
  if (!authBurst) return null;
  const kinds = (Object.entries(authBurst.kinds) as [AttemptKind, number][])
    .sort(([, a], [, b]) => b - a)
    .map(([kind, n]) => `${attemptKindLabel(kind, t)} (${n})`);
  return t("inbox.authBurst.detail", {
    attempts: authBurst.attempts,
    kinds: new Intl.ListFormat(locale).format(kinds),
    when: new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone,
    }).formatRange(new Date(authBurst.since), new Date(authBurst.until)),
    defaultValue: "{{attempts}} attempts: {{kinds}}. {{when}}",
  });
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

// NOTE: fazer-ai/projects#1374. What the team did with a report of the person's own, as the line's first
// words. The status leads when it moved; a reply that came with it is the line under it.
function bugReportUpdateVerb(
  update: Notification["bugReportUpdate"] | undefined,
  t: TFunction,
): string {
  if (!update)
    return t(
      "inbox.kinds.bug_report_update.other",
      "News on a problem you reported",
    );
  const { id, status, version } = update;
  if (!status)
    return t("inbox.kinds.bug_report_update.reply", {
      id,
      defaultValue: "Report #{{id}}: new reply",
    });
  if (status === "resolved" && version)
    return t("inbox.kinds.bug_report_update.resolved", {
      id,
      version,
      defaultValue: "Report #{{id}}: fixed in version {{version}}",
    });
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments in BugReportDetails.tsx
  const label = t(`bugReports.status.${status}`);
  return t("inbox.kinds.bug_report_update.status", {
    id,
    // NOTE: a status is named with a capital on its badge; after "Report #4:" it is not a first word.
    status: label.charAt(0).toLocaleLowerCase() + label.slice(1),
    defaultValue: "Report #{{id}}: {{status}}",
  });
}

// NOTE: and what its line names: how the reply starts, said to be one when the status leads, or the
// start of the report when only the status moved. A reply may be images alone, with no text to quote.
export function bugReportUpdateTarget(
  notification: Pick<Notification, "bugReportUpdate">,
  t: TFunction,
): string | null {
  const update = notification.bugReportUpdate;
  if (!update) return null;
  if (!update.reply)
    return (
      update.excerpt ??
      t("inbox.bugReport.target", "Bug report #{{id}}", { id: update.id })
    );
  if (!update.excerpt)
    return t("inbox.bugReportUpdate.imageReply", "Reply with an image");
  return update.status
    ? t("inbox.bugReportUpdate.reply", {
        text: update.excerpt,
        defaultValue: "Reply: {{text}}",
      })
    : update.excerpt;
}

export interface NotificationQuery {
  unread?: boolean;
  kind?: NotificationKindName;
  archived?: boolean;
  ids?: readonly string[];
  unreadFirst?: boolean;
  // NOTE: fazer-ai/projects#1350. One row per task, with the notifications it holds in `group`.
  grouped?: boolean;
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
        ...(query.grouped ? { grouped: "true" } : {}),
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
  const counts = unwrap(await api.api.v1.notifications.counts.get());
  // NOTE: a replica from before fazer-ai/projects#1350 (a rolling update) answers `unread` alone.
  return (counts.unreadGrouped as number | undefined) ?? counts.unread;
}

// NOTE: every notification a row stands for: what opening it, its dot and Archive act on.
export function rowIds(row: Pick<Notification, "id" | "group">): string[] {
  return row.group?.ids ?? [row.id];
}

// NOTE: fazer-ai/projects#1350. The Inbox row a notification is in, for what opens one from outside the list
// (a push, an OS notification): the notification alone when the row cannot be read.
export async function withGroup(item: Notification): Promise<Notification> {
  try {
    const { data } = await fetchNotifications({
      ids: [item.id],
      grouped: true,
      limit: 1,
    });
    return data.find((row) => rowIds(row).includes(item.id)) ?? item;
  } catch {
    return item;
  }
}

// NOTE: one write per row, or it comes back as several, each with its own instant.
async function inBatches(
  ids: string[],
  write: (ids: string[]) => Promise<{ updated: number; unread: number }>,
): Promise<{ updated: number; unread: number }> {
  let result = await write(ids.slice(0, NOTIFICATIONS_WRITE_MAX_IDS));
  for (
    let at = NOTIFICATIONS_WRITE_MAX_IDS;
    at < ids.length;
    at += NOTIFICATIONS_WRITE_MAX_IDS
  ) {
    const next = await write(ids.slice(at, at + NOTIFICATIONS_WRITE_MAX_IDS));
    result = { updated: result.updated + next.updated, unread: next.unread };
  }
  return result;
}

export async function markNotificationsRead(
  target: { ids: string[] } | { all: true; kinds?: NotificationKindName[] },
): Promise<{ updated: number; unread: number }> {
  const write = async (body: typeof target) =>
    unwrap(
      await api.api.v1.notifications.read.post(body, idempotencyHeaders()),
    );
  return "ids" in target
    ? inBatches(target.ids, (ids) => write({ ids }))
    : write(target);
}

export async function markNotificationsUnread(
  ids: string[],
): Promise<{ updated: number; unread: number }> {
  return inBatches(ids, async (batch) =>
    unwrap(
      await api.api.v1.notifications.unread.post(
        { ids: batch },
        idempotencyHeaders(),
      ),
    ),
  );
}

export async function archiveNotifications(
  ids: string[],
): Promise<{ updated: number; unread: number }> {
  return inBatches(ids, async (batch) =>
    unwrap(
      await api.api.v1.notifications.archive.post(
        { ids: batch },
        idempotencyHeaders(),
      ),
    ),
  );
}

export async function fetchPreferences(): Promise<NotificationPreferences> {
  return unwrap(await api.api.v1.me["notification-preferences"].get());
}

// NOTE: fazer-ai/projects#1377. The language chosen on a screen is also the one of the person's emails,
// and of what their agents write into a task in the app's words (fazer-ai/projects#1375). One save at a
// time, so the last choice is the one kept. The screen has already changed, and a save that fails
// leaves only those two in the previous language, so it is not an error to show.
let savingLocale: Promise<void> = Promise.resolve();
export function saveLocale(locale: LanguageCode): Promise<void> {
  savingLocale = savingLocale.then(async () => {
    try {
      await patchPreferences({ locale });
    } catch (error) {
      console.warn("Could not save the language", error);
    }
  });
  return savingLocale;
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
