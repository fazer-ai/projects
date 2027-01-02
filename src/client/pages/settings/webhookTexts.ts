import type { TFunction } from "i18next";
import type { api } from "@/client/lib/api";
import {
  WEBHOOK_EVENTS,
  WEBHOOK_TEST_EVENT,
  type WebhookAttemptError,
  type WebhookEvent,
  type WebhookStop,
} from "@/shared/webhooks";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). What the webhook screens say, in one place.

type Listed = Awaited<ReturnType<typeof api.api.v1.webhooks.get>>["data"];
export type Webhook = Extract<
  NonNullable<Listed>,
  { data: unknown }
>["data"][number];

// t('webhooks.events.task.created', 'Created')
// t('webhooks.events.task.updated', 'Changed')
// t('webhooks.events.task.completed', 'Completed')
// t('webhooks.events.task.reopened', 'Reopened')
// t('webhooks.events.task.rolled', 'Repeated, with new dates')
// t('webhooks.events.task.moved', 'Moved to another project')
// t('webhooks.events.task.assigned', 'Assigned to someone')
// t('webhooks.events.task.unassigned', 'Someone unassigned')
// t('webhooks.events.task.deleted', 'Moved to the trash')
// t('webhooks.events.task.restored', 'Restored from the trash')
// t('webhooks.events.task.purged', 'Deleted for good')
// t('webhooks.events.task.merged', 'Merged into another')
// t('webhooks.events.task.unmerged', 'Merge undone')
// t('webhooks.events.task.merged_here', 'Received another task')
// t('webhooks.events.task.unmerged_here', 'Gave back a merged task')
// t('webhooks.events.task.attachment_added', 'File attached')
// t('webhooks.events.task.attachment_removed', 'File removed')
// t('webhooks.events.task.attachment_restored', 'File restored')
// t('webhooks.events.recurrence.set', 'Recurrence set')
// t('webhooks.events.recurrence.removed', 'Recurrence removed')
// t('webhooks.events.comment.created', 'Written')
// t('webhooks.events.comment.updated', 'Edited')
// t('webhooks.events.comment.deleted', 'Deleted')
// t('webhooks.events.comment.reacted', 'Reaction added')
// t('webhooks.events.comment.unreacted', 'Reaction removed')
// t('webhooks.events.review.requested', 'Requested')
// t('webhooks.events.review.approved', 'Approved')
// t('webhooks.events.review.changes_requested', 'Changes requested')
// t('webhooks.events.review.canceled', 'Canceled')
// t('webhooks.events.review.cleared', 'Closed with the task')
// t('webhooks.events.project.created', 'Created')
// t('webhooks.events.project.updated', 'Changed')
// t('webhooks.events.project.moved', 'Moved in the tree')
// t('webhooks.events.project.merged', 'Merged into another')
// t('webhooks.events.project.deleted', 'Deleted')
// t('webhooks.events.project.archived', 'Archived')
// t('webhooks.events.project.unarchived', 'Unarchived')
// t('webhooks.events.project.member_added', 'Member added')
// t('webhooks.events.project.member_removed', 'Member removed')
// t('webhooks.events.project.access_changed', 'Who can see it changed')
export const eventText = (t: TFunction, event: string) =>
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
  t(`webhooks.events.${event}`);

// t('webhooks.groups.task', 'Tasks')
// t('webhooks.groups.comment', 'Comments')
// t('webhooks.groups.review', 'Reviews')
// t('webhooks.groups.project', 'Projects')
const GROUPS = ["task", "comment", "review", "project"] as const;
export const EVENT_GROUPS = GROUPS.map((id) => ({
  id,
  events: WEBHOOK_EVENTS.filter((event) => groupOf(event) === id),
}));

// NOTE: an event of no group of its own (`recurrence.*`) is a task's.
function groupOf(event: string): (typeof GROUPS)[number] {
  return GROUPS.find((group) => event.startsWith(`${group}.`)) ?? "task";
}

export const groupText = (t: TFunction, group: string) =>
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above EVENT_GROUPS
  t(`webhooks.groups.${group}`);

// t('webhooks.subjects.task', 'Task')
// t('webhooks.subjects.comment', 'Comment')
// t('webhooks.subjects.review', 'Review')
// t('webhooks.subjects.project', 'Project')
// NOTE: an event out of its group ("Created" of what?), for the history and the list of a webhook.
export function fullEventText(
  t: TFunction,
  event: WebhookEvent | typeof WEBHOOK_TEST_EVENT,
): string {
  if (event === WEBHOOK_TEST_EVENT) return t("webhooks.testEvent", "Test");
  return t("webhooks.fullEvent", "{{subject}}: {{event}}", {
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
    subject: t(`webhooks.subjects.${groupOf(event)}`),
    event: eventText(t, event).toLocaleLowerCase(),
  });
}

// t('webhooks.stops.api_key_ended', 'It stopped because the key that created it was revoked or expired.')
// t('webhooks.stops.connection_ended', 'It stopped because the connection of the app that created it was removed or expired.')
// t('webhooks.stops.agent_deactivated', 'It stopped because the agent that created it was deactivated.')
export const stopText = (t: TFunction, stop: WebhookStop) =>
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
  t(`webhooks.stops.${stop}`);

// t('webhooks.errors.redirect', 'The address answered with a redirect, which is not followed')
// t('webhooks.errors.timeout', 'No answer in 10 seconds')
// t('webhooks.errors.network', 'Could not connect')
// t('webhooks.errors.certificate', 'The certificate of the address is not valid')
// t('webhooks.errors.address_refused', 'The address leads to a private network')
// t('webhooks.errors.address_unknown', 'The name of the address does not exist')
// t('webhooks.errors.not_visible', 'Not sent: you can no longer see what it is about')
export function attemptText(
  t: TFunction,
  attempt: { status: number | null; error: WebhookAttemptError | null },
): string {
  if (attempt.error === null || attempt.error === "status")
    return t("webhooks.answered", "Answered {{status}}", {
      status: attempt.status,
    });
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above
  return t(`webhooks.errors.${attempt.error}`);
}

export const projectText = (t: TFunction, webhook: Webhook) =>
  webhook.project === null
    ? t("webhooks.everyProject", "All projects")
    : (webhook.project.title ??
      t("webhooks.hiddenProject", "A project you can no longer see"));
