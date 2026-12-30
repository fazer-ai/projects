import type { TFunction } from "i18next";
import { History } from "lucide-react";
import { useTranslation } from "react-i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import { EmptyState } from "@/client/components/EmptyState";
import { EventTime } from "@/client/components/EventTime";
import { Skeleton } from "@/client/components/Skeleton";
import { useMe } from "@/client/contexts/MeContext";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useResource } from "@/client/hooks/useResource";
import { describeRecurrence } from "@/client/lib/recurrenceText";
import { calendarDateIn, shortDate, todayIn } from "@/client/lib/taskDates";
import { fetchActivity, type TaskActivity } from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";
import type { TaskFeedAction } from "@/shared/activity";

const KNOWN_FIELDS = [
  "title",
  "description",
  "priority",
  "statusId",
  "startAt",
  "dueAt",
  "allDay",
  "timezone",
  "assigneeIds",
  "labelIds",
  "projectId",
] as const;

type KnownField = (typeof KNOWN_FIELDS)[number];

function isKnownField(key: string): key is KnownField {
  return (KNOWN_FIELDS as readonly string[]).includes(key);
}

// NOTE: the fields a `task.updated` changed, in words. `mentionUserIds` follows the description and
// is not a change a person made, so it is not listed on its own.
export function changedFields(
  activity: Pick<TaskActivity, "after">,
): KnownField[] {
  const after = activity.after;
  if (!after || typeof after !== "object") return [];
  return Object.keys(after).filter(isKnownField);
}

function fieldLabel(field: KnownField, t: TFunction): string {
  switch (field) {
    case "title":
      return t("task.activity.field.title", "title");
    case "description":
      return t("task.activity.field.description", "description");
    case "priority":
      return t("task.activity.field.priority", "priority");
    case "statusId":
      return t("task.activity.field.statusId", "status");
    case "startAt":
      return t("task.activity.field.startAt", "start");
    case "dueAt":
      return t("task.activity.field.dueAt", "due date");
    case "allDay":
      return t("task.activity.field.allDay", "all day");
    case "timezone":
      return t("task.activity.field.timezone", "timezone");
    case "assigneeIds":
      return t("task.activity.field.assigneeIds", "assignees");
    case "labelIds":
      return t("task.activity.field.labelIds", "labels");
    case "projectId":
      return t("task.activity.field.projectId", "project");
    default:
      field satisfies never;
      return t("task.activity.field.other", "another field");
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

// NOTE: null when the API names nobody: the account was erased, or the server is older than the page.
function personName(person: unknown): string | null {
  const { name, handle } = record(person);
  if (typeof name === "string" && name.trim() !== "") return name;
  return typeof handle === "string" ? `@${handle}` : null;
}

// NOTE: `taskTimezone` is only for `previousDueAt`/`nextDueAt` (a recurring task's roll): both are
// whole-day dates stored as the TASK's own local noon (docs/data-model.md), so their calendar date
// must be read in the task's own zone, exactly like `TaskDateChip`/`TaskDatesField`/`useTaskActions`
// already do, never the viewer's. Reading them in the viewer's zone instead reports a different day
// whenever the two zones disagree by enough (an activity feed review finding). Every other date
// here (`row.at`, an absolute instant of when the activity happened) legitimately uses the viewer's
// own zone, unaffected by this.
export function useDescribeActivity(
  taskTimezone: string,
): (activity: TaskActivity) => string {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const day = (iso: unknown) =>
    typeof iso === "string"
      ? shortDate(
          calendarDateIn(iso, taskTimezone),
          i18n.language,
          todayIn(timezone),
        )
      : "?";
  return (activity) => {
    const meta = record(activity.meta);
    const after = record(activity.after);
    // NOTE: fazer-ai/projects#736 and #1636. Whom the action was done to, and whether that is who did it.
    const name = personName(meta.person);
    const whom = name ?? t("task.activity.someone", "someone");
    // An erased account shares its row with its agents, so with nobody named the two may be different.
    const onThemselves =
      name !== null &&
      typeof meta.userId === "string" &&
      meta.userId === activity.actor?.id;
    // NOTE: exhaustive over what the API records on a task (fazer-ai/projects#278): an action added
    // to `ACTIVITY_ACTIONS.TASK` without a case here fails `tsc` at the `satisfies never`. The
    // cast is what the row may be, not what it is: an action this client does not know (a newer
    // API, a retired action still in the table) falls to the neutral sentence, never the identifier.
    const action = activity.action as TaskFeedAction;
    switch (action) {
      case "task.created":
        return t("task.activity.created", "created the task");
      case "task.updated": {
        const fields = changedFields(activity).map((field) =>
          fieldLabel(field, t),
        );
        return fields.length > 0
          ? t("task.activity.updated", "changed {{fields}}", {
              fields: fields.join(", "),
            })
          : t("task.activity.updatedOther", "changed the task");
      }
      case "task.completed":
        return t("task.activity.completed", "completed the task");
      case "task.reopened":
        return meta.undoneRoll
          ? t("task.activity.undoneRoll", "undid the last completion")
          : t("task.activity.reopened", "reopened the task");
      case "task.rolled":
        return t(
          "task.activity.rolled",
          "completed the {{previous}} occurrence; next on {{next}}",
          {
            previous: day(meta.previousDueAt),
            next: day(meta.nextDueAt),
          },
        );
      case "task.moved":
        return t("task.activity.moved", "moved the task to another project");
      case "task.deleted":
        return t("task.activity.deleted", "deleted the task");
      case "task.restored":
        return t("task.activity.restored", "restored the task from the trash");
      // NOTE: a purged task has no panel to show this in; it reaches only `/changes`.
      case "task.purged":
        return t("task.activity.purged", "deleted the task for good");
      case "task.assigned":
        if (onThemselves)
          return t("task.activity.assignedSelf", "took the task");
        return name
          ? t("task.activity.assignedTo", "assigned the task to {{name}}", {
              name,
            })
          : t("task.activity.assigned", "assigned someone");
      case "task.unassigned":
        if (onThemselves)
          return t("task.activity.unassignedSelf", "left the assignees");
        return name
          ? t(
              "task.activity.unassignedFrom",
              "removed {{name}} from the assignees",
              { name },
            )
          : t("task.activity.unassigned", "removed an assignee");
      case "task.reordered":
        return t("task.activity.reordered", "reordered the task");
      case "recurrence.set":
        return t(
          "task.activity.recurrenceSet",
          "set the recurrence to {{spec}}",
          {
            spec:
              typeof after.rrule === "string"
                ? describeRecurrence(
                    {
                      rrule: after.rrule,
                      mode:
                        after.mode === "FROM_COMPLETION"
                          ? "FROM_COMPLETION"
                          : "CALENDAR",
                      offsetDays:
                        typeof after.offsetDays === "number"
                          ? after.offsetDays
                          : 0,
                      timezone:
                        typeof after.timezone === "string"
                          ? after.timezone
                          : undefined,
                    },
                    t,
                    i18n.language,
                  )
                : String(after.shorthand ?? ""),
          },
        );
      case "recurrence.removed":
        return t("task.activity.recurrenceRemoved", "stopped the recurrence");
      case "comment.created":
        return t("task.activity.commented", "commented");
      case "comment.updated":
        return t("task.activity.commentEdited", "edited a comment");
      case "comment.deleted":
        return t("task.activity.commentDeleted", "deleted a comment");
      // NOTE: the route leaves reactions out of a task's history (fazer-ai/projects#407); these reach
      // only `/changes`.
      case "comment.reacted":
        return t("task.activity.commentReacted", "reacted to a comment");
      case "comment.unreacted":
        return t("task.activity.commentUnreacted", "removed a reaction");
      case "task.attachment_added":
        return t("task.activity.attachmentAdded", "attached {{name}}", {
          name: String(meta.fileName ?? "?"),
        });
      case "task.attachment_removed":
        return t(
          "task.activity.attachmentRemoved",
          "removed the attachment {{name}}",
          { name: String(meta.fileName ?? "?") },
        );
      case "task.attachment_restored":
        return t(
          "task.activity.attachmentRestored",
          "restored the attachment {{name}}",
          { name: String(meta.fileName ?? "?") },
        );
      // NOTE: fazer-ai/projects#1241. A merge, on both tasks, and its undo. The other task is named
      // by its number (`meta.intoId` on the source, `meta.sourceNumber` on the target).
      case "task.merged":
        return t("task.activity.merged", "merged this task into #{{number}}", {
          number: String(after.mergedIntoId ?? meta.intoId ?? "?"),
        });
      case "task.unmerged":
        return t(
          "task.activity.unmerged",
          "undid the merge of this task into #{{number}}",
          { number: String(meta.intoId ?? "?") },
        );
      case "task.merged_here":
        return t(
          "task.activity.mergedHere",
          "merged #{{number}} into this task",
          {
            number: String(meta.sourceNumber ?? "?"),
          },
        );
      case "task.unmerged_here":
        return t(
          "task.activity.unmergedHere",
          "undid the merge of #{{number}} into this task",
          { number: String(meta.sourceNumber ?? "?") },
        );
      case "reminder.added":
        return t("task.activity.reminderAdded", "added a reminder");
      case "reminder.removed":
        return t("task.activity.reminderRemoved", "removed a reminder");
      case "reminder.updated":
        return t("task.activity.reminderUpdated", "changed a reminder");
      case "review.requested":
        return name
          ? t(
              "task.activity.reviewRequestedOf",
              "asked {{name}} for a review",
              { name },
            )
          : t("task.activity.reviewRequested", "asked for a review");
      // NOTE: what the approval did (`meta.effect`, fazer-ai/projects#336): completed the task, or
      // gave it back open to whoever asked. A row from before it was recorded only says approved.
      case "review.approved":
        return meta.effect === "return"
          ? t(
              "task.activity.reviewApprovedReturned",
              "approved and returned the task to whoever asked",
            )
          : meta.effect === "complete"
            ? t(
                "task.activity.reviewApprovedCompleted",
                "approved and completed the task",
              )
            : t("task.activity.reviewApproved", "approved the review request");
      case "review.changes_requested":
        return t("task.activity.reviewChangesRequested", "asked for changes");
      case "review.canceled":
        return t("task.activity.reviewCanceled", "canceled the review request");
      // NOTE: a request ended by something else than an answer: the approver no longer sees the
      // task, or it no longer needs a review (`meta.event`, the one the notification carries; a
      // row with none is the latter, as the API records every other ending).
      case "review.cleared":
        return meta.event === "access_lost"
          ? t(
              "task.activity.reviewAccessLost",
              "ended the review request: the approver can no longer see the task",
            )
          : t(
              "task.activity.reviewCleared",
              "ended the review request, no longer needed",
            );
      case "review.reminded":
        return meta.event === "stalled"
          ? t(
              "task.activity.reviewRemindedRequester",
              "told whoever asked that the review request is still waiting",
            )
          : meta.event === "reminder"
            ? name
              ? t(
                  "task.activity.reviewRemindedPerson",
                  "reminded {{name}} of the review request",
                  { name },
                )
              : t(
                  "task.activity.reviewRemindedApprover",
                  "reminded the approver of the review request",
                )
            : t(
                "task.activity.reviewReminded",
                "sent a reminder of the review request",
              );
      case "review.nudged":
        return name
          ? t(
              "task.activity.reviewNudgedPerson",
              "nudged {{name}} about the review",
              { name },
            )
          : t("task.activity.reviewNudged", "nudged the approver");
      // NOTE: fazer-ai/projects#736. Only when someone did it to another person, whom the API names here.
      case "subscription.added":
        return t(
          "task.activity.followerAdded",
          "added {{name}} as a follower",
          { name: whom },
        );
      case "subscription.removed":
        return t(
          "task.activity.followerRemoved",
          "removed {{name}} from the followers",
          { name: whom },
        );
      default:
        action satisfies never;
        return t("task.activity.unknown", "updated the task");
    }
  };
}

// NOTE: fazer-ai/projects#1636. A write that changed only the assignees also records one activity per person,
// which says who: the line about the field would repeat it.
function onlyAssignees(row: TaskActivity): boolean {
  if (row.action !== "task.updated") return false;
  const fields = Object.keys(record(row.after));
  return fields.length === 1 && fields[0] === "assigneeIds";
}

// The task's history, newest first (`GET /tasks/:id/activity`). `taskTimezone` is the task's OWN
// zone (see `useDescribeActivity`'s note), not the viewer's.
// NOTE: fazer-ai/projects#337. Who acted, by name as in comments and the Inbox. The avatar beside
// it is decorative, so for an agent the text read out also says whose it is, with the task rows'
// wording.
function ActorName({ actor }: { actor: NonNullable<TaskActivity["actor"]> }) {
  const { t } = useTranslation();
  const name = actor.name?.trim() || `@${actor.handle}`;
  if (!actor.owner) return name;
  return (
    <>
      <span aria-hidden="true">{name}</span>
      <span className="sr-only">
        {t("task.row.agentOf", "{{name}} ({{owner}}'s agent)", {
          name,
          owner: actor.owner.name ?? actor.owner.handle,
        })}
      </span>
    </>
  );
}

export function TaskActivityFeed({
  taskId,
  taskTimezone,
}: {
  taskId: string;
  taskTimezone: string;
}) {
  const { t } = useTranslation();
  const describe = useDescribeActivity(taskTimezone);
  const activity = useResource(() => fetchActivity(taskId), [taskId]);
  useTasksLive(activity.reload, {
    attachmentsOf: taskId,
    commentsOf: taskId,
  });

  if (activity.loading) {
    return (
      <div role="status" className="flex flex-col gap-2">
        <span className="sr-only">{t("common.loading", "Loading...")}</span>
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  }
  if (activity.error && !activity.data) {
    return (
      <p role="alert" className="text-sm text-error">
        {errorMessage(
          t,
          activity.error,
          t("task.activity.loadFailed", "Could not load the activity."),
        )}
      </p>
    );
  }
  const rows = (activity.data?.data ?? []).filter((row) => !onlyAssignees(row));
  if (rows.length === 0) {
    return (
      <EmptyState
        compact
        icon={History}
        title={t("task.activity.empty", "Nothing recorded yet")}
        description={t(
          "task.activity.emptyDescription",
          "What changes on this task shows up here.",
        )}
      />
    );
  }
  return (
    <ol className="flex flex-col gap-2">
      {rows.map((row) => (
        <li
          key={row.id}
          data-action={row.action}
          className="flex items-start gap-2 text-sm"
        >
          {/* NOTE: fazer-ai/projects#337. Who acted, drawn as in comments: an agent's glyph carries
              its owner's badge. A system change keeps the history icon. */}
          {row.actor ? (
            <PersonAvatar
              name={row.actor.name}
              handle={row.actor.handle}
              kind={row.actor.kind}
              avatarUrl={row.actor.avatarUrl}
              owner={row.actor.owner}
            />
          ) : (
            <History
              className="mt-0.5 h-4 w-4 shrink-0 text-text-muted"
              aria-hidden="true"
            />
          )}
          <p className="min-w-0 flex-1 text-text-secondary">
            <span className="font-medium text-text-primary">
              {row.actor ? (
                <ActorName actor={row.actor} />
              ) : (
                t("task.activity.system", "system")
              )}
            </span>{" "}
            {describe(row)}
          </p>
          <EventTime at={row.at} className="shrink-0 text-xs tabular-nums" />
        </li>
      ))}
    </ol>
  );
}
