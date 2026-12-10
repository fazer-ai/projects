import {
  type Planner,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import {
  remindReviews,
  sweepReviews,
} from "@/api/features/tasks/reviews/reviews.service";

// NOTE: fazer-ai/projects#259. The sweep behind the hooks: every pass of the planner (five minutes)
// checks each open review request against its task and its approver as they are now, and ends the
// ones whose task is closed or in the trash, or whose approver was deactivated or can no longer see
// it. The writes that do those things through the app end them on the spot (`settleReviews`,
// `settleProjectReviews`, the dispatcher); this is for a change no hook sees, such as a role, a
// person deactivated or a task closed straight in the database, and for a task a hook had to skip.
// It schedules nothing, so it adds no job kind, and it runs in a transaction of its own (see
// `sweepReviews`), started once the planners' has committed (`afterCommit`): opened from inside it,
// it would wait for a second connection while the planners hold the first, and on a pool of one
// (`DATABASE_POOL_MAX=1`) the whole pass would fail and roll back what the other planners scheduled
// (Codex r3 on fazer-ai/projects#262). The planner lock is released by then, which the sweep does
// not need: it takes each task `FOR UPDATE` and ends a request only while it is still open.
const sweep: Planner = async ({ now, afterCommit }) => {
  // NOTE: and then the reminders of the requests that still sit (`remindReviews`): after the sweep,
  // so nothing is said about a request it has just ended.
  afterCommit(async () => {
    await sweepReviews({}, now);
    await remindReviews(now);
  });
  return 0;
};

export function registerReviewJobs(): void {
  registerPlanner(sweep);
}
