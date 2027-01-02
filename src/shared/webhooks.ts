import type { ACTIVITY_ACTIONS } from "@/shared/activity";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). What a webhook can be told about: the actions the
// `/changes` feed gives for tasks and projects, by the same names, less the ones nobody would call news
// (the manual order, one person's reminders, who follows what). `tests/shared/webhooks.test.ts` fails on
// an action of theirs that is in neither list, so a new one is decided here.
export const WEBHOOK_EVENTS = [
  "task.created",
  "task.updated",
  "task.completed",
  "task.reopened",
  "task.rolled",
  "task.moved",
  "task.assigned",
  "task.unassigned",
  "task.deleted",
  "task.restored",
  "task.purged",
  "task.merged",
  "task.unmerged",
  "task.merged_here",
  "task.unmerged_here",
  "task.attachment_added",
  "task.attachment_removed",
  "task.attachment_restored",
  "recurrence.set",
  "recurrence.removed",
  "comment.created",
  "comment.updated",
  "comment.deleted",
  "comment.reacted",
  "comment.unreacted",
  "review.requested",
  "review.approved",
  "review.changes_requested",
  "review.canceled",
  "review.cleared",
  "project.created",
  "project.updated",
  "project.moved",
  "project.merged",
  "project.deleted",
  "project.archived",
  "project.unarchived",
  "project.member_added",
  "project.member_removed",
  "project.access_changed",
] as const satisfies readonly (
  | (typeof ACTIVITY_ACTIONS)["TASK"][number]
  | (typeof ACTIVITY_ACTIONS)["PROJECT"][number]
)[];

export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export const ACTIONS_WITHOUT_WEBHOOK = [
  "task.reordered",
  "reminder.added",
  "reminder.removed",
  "reminder.updated",
  "review.reminded",
  "review.nudged",
  "subscription.added",
  "subscription.removed",
] as const;

export const WEBHOOK_TEST_EVENT = "webhook.test";

export const WEBHOOKS_PER_PERSON = 10;
export const WEBHOOK_URL_MAX_LENGTH = 2_000;
export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_HISTORY_DAYS = 30;

// NOTE: how long after each failed attempt the next one goes out. One attempt more than there are waits.
export const WEBHOOK_RETRY_SECONDS = [
  30,
  2 * 60,
  10 * 60,
  30 * 60,
  2 * 3_600,
  6 * 3_600,
  12 * 3_600,
] as const;
export const WEBHOOK_ATTEMPTS = WEBHOOK_RETRY_SECONDS.length + 1;

// NOTE: what went wrong in an attempt. `not_visible`: nothing was sent, because the person can no longer
// see what it was about.
export const WEBHOOK_ATTEMPT_ERRORS = [
  "status",
  "redirect",
  "timeout",
  "network",
  "certificate",
  "address_refused",
  "address_unknown",
  "not_visible",
] as const;
export type WebhookAttemptError = (typeof WEBHOOK_ATTEMPT_ERRORS)[number];

// NOTE: why a webhook an agent created no longer sends.
export const WEBHOOK_STOPS = [
  "api_key_ended",
  "connection_ended",
  "agent_deactivated",
] as const;
export type WebhookStop = (typeof WEBHOOK_STOPS)[number];
