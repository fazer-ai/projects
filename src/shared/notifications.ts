// The vocabulary of notifications, shared by the API (the dispatcher, the preferences, the Inbox
// routes) and the screens that show and configure them (fazer-ai/projects#88).

// NOTE: The events a person chooses channels for, in the order the preferences screen lists them.
export const NOTIFICATION_EVENT_KINDS = [
  "mention",
  "assignment",
  "agent_created",
  "comment",
  "reminder",
  // NOTE: fazer-ai/projects#259: everything about a review request (asked of me, answered, no
  // longer needed), told apart by `review.event` on the notification.
  "review",
  // NOTE: fazer-ai/projects#1241: a task you followed was merged into another, which you now follow.
  "merged",
  // NOTE: fazer-ai/projects#1251 (template #762): someone sent a bug report ("Report a problem", from
  // the screen or over MCP). Only an instance operator (`users.role` ADMIN) is told, and only while
  // bug reports are on (`offeredKinds`), so nobody else is offered the preference or the filter.
  "bug_report",
  // NOTE: fazer-ai/projects#1374 (template #982): the team answered a bug report of the person's own, or
  // moved its status. Offered to everyone, only while bug reports are on.
  "bug_report_update",
  // NOTE: fazer-ai/projects#843: the organization's storage is filling up. Offered to its owners and
  // admins, only while it has a limit.
  "storage_threshold",
  // NOTE: fazer-ai/projects#1671: one address made many sign-in attempts. Only an instance operator is told.
  "auth_burst",
] as const;

export type NotificationEventKind = (typeof NOTIFICATION_EVENT_KINDS)[number];

// NOTE: fazer-ai/projects#1251. Kinds only an instance operator ever receives: the preferences, the
// Inbox's filters and the tab notifications list them for nobody else.
export const OPERATOR_ONLY_KINDS: readonly NotificationEventKind[] = [
  "bug_report",
  "auth_burst",
];

const BUG_REPORT_KINDS: readonly NotificationEventKind[] = [
  "bug_report",
  "bug_report_update",
];

export function offeredKinds(
  role: string | null | undefined,
  // NOTE: `storage` is whether the person is told of the storage of the organization they are in: an
  // owner or admin of one with a limit (fazer-ai/projects#843).
  features: { bugReports: boolean; storage: boolean },
): NotificationEventKind[] {
  return NOTIFICATION_EVENT_KINDS.filter((kind) => {
    if (BUG_REPORT_KINDS.includes(kind) && !features.bugReports) return false;
    if (kind === "storage_threshold" && !features.storage) return false;
    return role === "ADMIN" || !OPERATOR_ONLY_KINDS.includes(kind);
  });
}

// NOTE: fazer-ai/projects#1377. The kinds with an email switch in the preferences: all but
// `bug_report`, whose emails are the destinations an operator sets in the Admin, and `auth_burst`.
export type EmailKind = Exclude<
  NotificationEventKind,
  "bug_report" | "auth_burst"
>;

export const EMAIL_KINDS: readonly EmailKind[] =
  NOTIFICATION_EVENT_KINDS.filter(
    (kind): kind is EmailKind => kind !== "bug_report" && kind !== "auth_burst",
  );

export function hasEmail(kind: NotificationEventKind): kind is EmailKind {
  return (EMAIL_KINDS as readonly string[]).includes(kind);
}

// NOTE: fazer-ai/projects#1377. The kinds emailed from a notification row. `bug_report_update` is the
// other one: the bug reports send its emails themselves (fazer-ai/projects#1374).
export type NotificationEmailKind = Exclude<EmailKind, "bug_report_update">;

export function isNotificationEmailKind(
  kind: string,
): kind is NotificationEmailKind {
  return (
    kind !== "bug_report_update" &&
    (EMAIL_KINDS as readonly string[]).includes(kind)
  );
}

// NOTE: fazer-ai/projects#979: every kind the Inbox can list. `export_request` (an owner or admin asks
// the members to export their own Pessoal) is not an event a person chooses channels for: it always
// reaches the web Inbox and never Web Push, so the preferences and the Inbox's filters leave it out.
export const NOTIFICATION_KINDS = [
  ...NOTIFICATION_EVENT_KINDS,
  "export_request",
] as const;

// NOTE: fazer-ai/projects#1350. How many notifications one write takes. A row of the grouped Inbox is read
// or archived by one write, whose instant keeps it one row, so this is far above what a task gathers.
export const NOTIFICATIONS_WRITE_MAX_IDS = 5000;

export type NotificationKindName = (typeof NOTIFICATION_KINDS)[number];

// NOTE: fazer-ai/projects#259: which event of a review request a `review` notification is about,
// written on the activity by the reviews service and read back by the Inbox and the bell.
export const REVIEW_EVENTS = [
  "requested",
  "approved",
  // NOTE: fazer-ai/projects#336: approved on a request that gives the task back (`onApprove:
  // "return"`), to whoever asked; `approved` is the one that completed it.
  "returned",
  "changes_requested",
  "canceled",
  "no_longer_needed",
  "access_lost",
  // NOTE: the request sits: `reminder` to the approver and `stalled` to whoever asked, from the
  // planner, and `nudged` to the approver when whoever asked says so by hand ("Cobrar").
  "reminder",
  "stalled",
  "nudged",
] as const;

export type ReviewEvent = (typeof REVIEW_EVENTS)[number];

// NOTE: `push` is Web Push (fazer-ai/projects#705): off for every event until the person turns it on.
export const NOTIFICATION_CHANNELS = ["web", "push"] as const;
export type NotificationChannelName = (typeof NOTIFICATION_CHANNELS)[number];

// NOTE: what a browser that turns push on starts with when the person has no event on push yet, the
// same two the tab notifications of fazer-ai/projects#186 offer first.
export const DEFAULT_PUSH_KINDS: readonly NotificationEventKind[] = [
  "reminder",
  "mention",
];

// NOTE: fazer-ai/projects#1350. The tag of the OS notifications about one task, by push or raised by a tab:
// a later one takes the place of the one still on screen. By the organization's slug, since a task's
// number repeats across organizations.
export function taskNotificationTag(slug: string | null, task: string): string {
  return slug ? `task-${slug}-${task}` : `task-${task}`;
}
