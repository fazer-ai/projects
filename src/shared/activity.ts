// The vocabulary of the activity log: every action the API can record, by the entity it is
// recorded on (fazer-ai/projects#278). `recordActivity` takes only these, and the task panel's feed
// is exhaustive over what lands on a task, so an action the API learns to record without a sentence
// in the feed fails `tsc` instead of reaching the screen as `task.attachment_added`.

// NOTE: Declared here rather than read from the generated Prisma client, so the client bundle can
// import it. `activity.data.ts` indexes this map with Prisma's `EntityType`, so an entity type added
// to the enum without a list here fails to type-check.
export const ACTIVITY_ACTIONS = {
  TASK: [
    "task.created",
    "task.updated",
    "task.completed",
    "task.reopened",
    "task.rolled",
    "task.moved",
    "task.deleted",
    "task.restored",
    "task.purged",
    "task.assigned",
    "task.unassigned",
    "task.reordered",
    "task.attachment_added",
    "task.attachment_removed",
    "task.attachment_restored",
    // NOTE: fazer-ai/projects#1241. On the source of a merge (`task.merged`, its undo `task.unmerged`)
    // and on the task that absorbed it (`task.merged_here`, `task.unmerged_here`).
    "task.merged",
    "task.unmerged",
    "task.merged_here",
    "task.unmerged_here",
    "recurrence.set",
    "recurrence.removed",
    "comment.created",
    "comment.updated",
    "comment.deleted",
    "comment.reacted",
    "comment.unreacted",
    "reminder.added",
    "reminder.removed",
    "reminder.updated",
    "review.requested",
    "review.canceled",
    "review.changes_requested",
    "review.approved",
    "review.cleared",
    "review.reminded",
    "review.nudged",
    "subscription.added",
    "subscription.removed",
  ],
  PROJECT: [
    "project.created",
    "project.updated",
    "project.moved",
    "project.merged",
    "project.deleted",
    "project.member_added",
    "project.member_removed",
    "project.access_changed",
    "project.archived",
    "project.unarchived",
    "comment.created",
    "comment.updated",
    "comment.deleted",
    "comment.reacted",
    "comment.unreacted",
    "subscription.added",
    "subscription.removed",
  ],
  PAGE: [],
  USER: [
    "user.created",
    "user.updated",
    "agent.created",
    "agent.updated",
    "api_key.created",
    "api_key.revoked",
    "member.joined",
  ],
  LABEL: ["label.created", "label.updated", "label.deleted"],
  STATUS: ["status.created", "status.updated", "status.deleted"],
  WORKFLOW: ["workflow.created", "workflow.updated", "workflow.deleted"],
  JOB: ["job.retried"],
  SAVED_VIEW: [
    "saved_view.created",
    "saved_view.updated",
    "saved_view.deleted",
  ],
  LINK: ["link.created", "link.deleted"],
} as const;

export type ActivityEntityTypeName = keyof typeof ACTIVITY_ACTIONS;

export type ActivityActionOf<E extends ActivityEntityTypeName> =
  (typeof ACTIVITY_ACTIONS)[E][number];

export type ActivityAction = ActivityActionOf<ActivityEntityTypeName>;

// NOTE: What `GET /tasks/:id/activity` returns: everything recorded on the task except who follows
// it (`listTaskActivity` leaves `subscription.*` out). The feed's `switch` is exhaustive over this.
export type TaskFeedAction = Exclude<
  ActivityActionOf<"TASK">,
  `subscription.${string}`
>;

export const TASK_FEED_ACTIONS = ACTIVITY_ACTIONS.TASK.filter(
  (action): action is TaskFeedAction => !action.startsWith("subscription."),
);
