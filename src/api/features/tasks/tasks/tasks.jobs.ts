import {
  type Planner,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { purgeExpiredTasks } from "@/api/features/tasks/tasks/tasks.service";

// NOTE: fazer-ai/projects#387. Every pass of the planner (five minutes) purges the tasks whose 30
// days in the trash ran out, a batch at a time. Like the review sweep it schedules nothing and runs
// once the planners' transaction committed (`afterCommit`), each task in a transaction of its own.
const purge: Planner = async ({ now, afterCommit }) => {
  afterCommit(async () => {
    await purgeExpiredTasks(now);
  });
  return 0;
};

export function registerTaskJobs(): void {
  registerPlanner(purge);
}
