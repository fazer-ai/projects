import type { NotificationKind } from "@/../generated/prisma/client";
import type { AttemptKind } from "@/api/lib/attempt-window";
import { requestLocale, translate } from "@/api/lib/i18n";
import { formatDecimalBytes } from "@/shared/bytes";
import { REVIEW_EVENTS } from "@/shared/notifications";
import { storageDidNotFit } from "@/shared/storage-thresholds";

// NOTE: What a push says (fazer-ai/projects#705), in the locale `translate` answers in (the
// delivery runs it under the subscription's, `inLocale`). The same sentences the Inbox and the tab
// notification of fazer-ai/projects#186 use, kept in the API's catalog because the push is written on
// the server: the title is the task's or the project's, the body who did what, and the excerpt of
// the comment or the mention on a line of its own.

type Party = { handle: string; name: string | null } | null | undefined;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function label(party: Party): string | null {
  if (!party) return null;
  return party.name?.trim() || `@${party.handle}`;
}

function partyOf(value: unknown): Party {
  const { handle, name } = record(value);
  return typeof handle === "string"
    ? { handle, name: typeof name === "string" ? name : null }
    : null;
}

function reviewVerb(review: Record<string, unknown>): string {
  const event = REVIEW_EVENTS.find((each) => each === review.event);
  const approver = label(partyOf(review.approver));
  const requester = label(partyOf(review.requestedBy));
  switch (event) {
    case undefined:
    case "requested":
      return translate("push.kinds.review.requested", "asked for your review");
    case "approved":
      return translate("push.kinds.review.approved", "approved your request");
    case "returned":
      return translate(
        "push.kinds.review.returned",
        "approved your request and returned the task to you",
      );
    case "changes_requested":
      return translate(
        "push.kinds.review.changes_requested",
        "asked for changes",
      );
    case "canceled":
      return translate(
        "push.kinds.review.canceled",
        "canceled the review request",
      );
    case "no_longer_needed":
      return translate(
        "push.kinds.review.no_longer_needed",
        "closed the task, so your review is no longer needed",
      );
    case "reminder":
      return requester
        ? translate(
            "push.kinds.review.reminderOf",
            "{{person}} is still waiting on your review",
            { person: requester },
          )
        : translate(
            "push.kinds.review.reminder",
            "Still waiting on your review",
          );
    case "stalled":
      return approver
        ? translate(
            "push.kinds.review.stalledWith",
            "Your review request is still waiting with {{person}}",
            { person: approver },
          )
        : translate(
            "push.kinds.review.stalled",
            "Your review request is still waiting",
          );
    case "nudged":
      return translate(
        "push.kinds.review.nudged",
        "is asking again for your review",
      );
    case "access_lost":
      return approver
        ? translate(
            "push.kinds.review.access_lostOf",
            "Review request over: {{person}} can no longer see the task",
            { person: approver },
          )
        : translate(
            "push.kinds.review.access_lost",
            "Review request over: the approver can no longer see the task",
          );
    default:
      event satisfies never;
      return translate("push.kinds.review.other", "updated a review request");
  }
}

function verb(
  kind: NotificationKind,
  payload: Record<string, unknown>,
): string {
  switch (kind) {
    case "mention":
      return translate("push.kinds.mention", "mentioned you");
    case "assignment":
      return translate("push.kinds.assignment", "assigned you a task");
    case "agent_created":
      return translate("push.kinds.agent_created", "created a task for you");
    case "comment":
      return translate("push.kinds.comment", "commented");
    case "reminder":
      return translate("push.kinds.reminder", "Reminder");
    case "review":
      return reviewVerb(record(payload.review));
    case "merged":
      return translate(
        "push.kinds.merged",
        "merged a task you follow into this one",
      );
    // NOTE: fazer-ai/projects#1251. Its push is written whole by `pushText`, never from a verb.
    case "bug_report":
      return translate("push.kinds.bug_report.title", "New bug report");
    // NOTE: fazer-ai/projects#1374. Written whole by `pushText` too.
    case "bug_report_update":
      return translate(
        "push.kinds.bug_report_update.title",
        "News on a problem you reported",
      );
    // NOTE: fazer-ai/projects#979. Never pushed (it is not a preference), but named all the same.
    case "export_request":
      return translate(
        "push.kinds.export_request",
        "asked you to export your Pessoal",
      );
    // NOTE: fazer-ai/projects#843. The push says the numbers under it (`storageText`).
    case "storage_threshold":
      return storageText(payload).title;
    // NOTE: fazer-ai/projects#1671. Written whole by `pushText` too.
    case "auth_burst":
      return burstTitle(payload);
    default:
      kind satisfies never;
      return translate("push.kinds.other", "sent you a notification");
  }
}

// NOTE: fazer-ai/projects#843. The organization's storage reached a threshold: how full it is, the use in
// numbers and what happens at the limit, the same words by push and by email.
export function storageText(payload: Record<string, unknown>): {
  title: string;
  usage: string;
  consequence: string;
} {
  const storage = record(payload.storage);
  const locale = requestLocale();
  const full = storage.threshold === 100;
  const didNotFit = storageDidNotFit({
    threshold: Number(storage.threshold ?? 0),
    usedBytes: Number(storage.usedBytes ?? 0),
    allowedBytes: Number(storage.allowedBytes ?? 0),
  });
  return {
    title: didNotFit
      ? translate(
          "push.kinds.storage_threshold.didNotFit",
          "An attachment did not fit in the storage",
        )
      : full
        ? translate("push.kinds.storage_threshold.full", "Storage is full")
        : translate(
            "push.kinds.storage_threshold.title",
            "Storage at {{threshold}}%",
            { threshold: Number(storage.threshold ?? 0) },
          ),
    usage: translate(
      "push.kinds.storage_threshold.usage",
      "{{used}} of {{allowed}} in use.",
      {
        used: formatDecimalBytes(Number(storage.usedBytes ?? 0), locale),
        allowed: formatDecimalBytes(Number(storage.allowedBytes ?? 0), locale),
      },
    ),
    consequence: didNotFit
      ? translate(
          "push.kinds.storage_threshold.refusingLarger",
          "Attachments larger than the room left are refused. Nothing was deleted.",
        )
      : full
        ? translate(
            "push.kinds.storage_threshold.refusing",
            "New attachments are refused until there is room. Nothing was deleted.",
          )
        : translate(
            "push.kinds.storage_threshold.willRefuse",
            "At 100%, new attachments are refused. Nothing is deleted.",
          ),
  };
}

function burstTitle(payload: Record<string, unknown>): string {
  return translate(
    "push.kinds.auth_burst.title",
    "Many sign-in attempts from {{ip}}",
    { ip: String(payload.ip) },
  );
}

function attemptKindName(kind: AttemptKind): string {
  switch (kind) {
    case "signup_code":
      return translate(
        "push.kinds.auth_burst.kinds.signup_code",
        "sign-up requested",
      );
    case "signup":
      return translate("push.kinds.auth_burst.kinds.signup", "sign-up refused");
    case "sign_in_code":
      return translate(
        "push.kinds.auth_burst.kinds.sign_in_code",
        "sign-in code requested",
      );
    case "sign_in_code_use":
      return translate(
        "push.kinds.auth_burst.kinds.sign_in_code_use",
        "sign-in code refused",
      );
    case "login":
      return translate("push.kinds.auth_burst.kinds.login", "login refused");
    case "password_reset_code":
      return translate(
        "push.kinds.auth_burst.kinds.password_reset_code",
        "password reset requested",
      );
    case "password_reset":
      return translate(
        "push.kinds.auth_burst.kinds.password_reset",
        "password reset refused",
      );
  }
}

// NOTE: fazer-ai/projects#1671. All of it, since an operator who turned the web off for this kind reads
// it nowhere else.
function burstDetails(payload: Record<string, unknown>) {
  const burst = payload as unknown as {
    attempts: number;
    kinds: Partial<Record<AttemptKind, number>>;
    since: string;
    until: string;
    timeZone: string;
  };
  const kinds = Object.entries(burst.kinds)
    .sort(([, a], [, b]) => b - a)
    .map(([kind, n]) => `${attemptKindName(kind as AttemptKind)} (${n})`);
  return {
    attempts: burst.attempts,
    kinds: new Intl.ListFormat(requestLocale()).format(kinds),
    when: new Intl.DateTimeFormat(requestLocale(), {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: burst.timeZone,
      timeZoneName: "short",
    }).formatRange(new Date(burst.since), new Date(burst.until)),
  };
}

// NOTE: fazer-ai/projects#1377. Who did what, the first line of the push's body and of each entry of
// a notification email.
export function eventLine(row: {
  kind: NotificationKind;
  payload: Record<string, unknown>;
  actor: Party;
}): string {
  const what = verb(row.kind, row.payload);
  const actor = label(row.actor);
  return actor ? `${actor} ${what}` : what;
}

export function pushText(row: {
  kind: NotificationKind;
  payload: Record<string, unknown>;
  actor: Party;
}): { title: string; body: string } {
  // NOTE: fazer-ai/projects#1251. A bug report's push says only that one arrived, never what it says:
  // a report may carry personal data, and a push shows on a lock screen.
  if (row.kind === "bug_report") {
    return {
      title: translate("push.kinds.bug_report.title", "New bug report"),
      body: translate(
        "push.kinds.bug_report.body",
        "Open it in the Admin to read it.",
      ),
    };
  }
  // NOTE: fazer-ai/projects#1374. The same for the answer to one's own report: neither the reply nor
  // the status, which may have moved again by the time it is read.
  if (row.kind === "bug_report_update") {
    return {
      title: translate(
        "push.kinds.bug_report_update.title",
        "News on a problem you reported",
      ),
      body: translate("push.kinds.bug_report_update.body", "Open it to read."),
    };
  }
  if (row.kind === "auth_burst") {
    return {
      title: burstTitle(row.payload),
      body: translate(
        "push.kinds.auth_burst.body",
        "{{attempts}} attempts: {{kinds}}. {{when}}",
        burstDetails(row.payload),
      ),
    };
  }
  if (row.kind === "storage_threshold") {
    const { title, usage, consequence } = storageText(row.payload);
    return { title, body: `${usage} ${consequence}` };
  }
  const task = record(row.payload.task);
  const project = record(row.payload.project);
  const title =
    (typeof task.title === "string" && task.title) ||
    (typeof project.title === "string" && project.title) ||
    translate("push.notifications", "Notifications");
  const line = eventLine(row);
  const excerpt =
    typeof row.payload.excerpt === "string" ? row.payload.excerpt.trim() : "";
  return { title, body: excerpt ? `${line}\n${excerpt}` : line };
}
