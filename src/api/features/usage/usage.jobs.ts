import {
  createJobIfAbsent,
  type JobHandler,
  type Planner,
  registerJobHandler,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import {
  foldRequestWindows,
  purgeOldUsage,
} from "@/api/features/usage/request-budget";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";

// NOTE: fazer-ai/projects#697 (docs/saas.md, section 4.5). The fold of the request windows into the
// organization's days, every minute: ONE job that reschedules itself, like the attachments sweep, so
// one replica folds at a time and the queue hands it back after a crash. A fold that fails is retried
// on the next pass; the windows wait for it (they are deleted only by the fold that counts them).
export const USAGE_FOLD_KIND = "request_usage_fold";
export const USAGE_FOLD_DEDUPE_KEY = "fold";
export const USAGE_FOLD_INTERVAL_MS = 60_000;

const planFold: Planner = async ({ tx, now }) =>
  (await createJobIfAbsent(tx, {
    kind: USAGE_FOLD_KIND,
    dedupeKey: USAGE_FOLD_DEDUPE_KEY,
    runAt: now,
  }))
    ? 1
    : 0;

const runFold: JobHandler = async (_job, { now }) => {
  try {
    await foldRequestWindows();
  } catch (error) {
    logger.error({ err: error }, "usage: request windows fold failed");
    reportError(error, { route: "usage fold" });
  }
  return {
    result: "reschedule",
    runAt: new Date(now.getTime() + USAGE_FOLD_INTERVAL_MS),
  };
};

// NOTE: the days past the 400 kept, once per UTC day (the key names the day, as the idempotency purge
// names its hour).
export const USAGE_PURGE_KIND = "request_usage_purge";

export function usagePurgeDedupeKey(now: Date): string {
  return `purge:${now.toISOString().slice(0, 10)}`;
}

const planPurge: Planner = async ({ tx, now }) =>
  (await createJobIfAbsent(tx, {
    kind: USAGE_PURGE_KIND,
    dedupeKey: usagePurgeDedupeKey(now),
    runAt: now,
  }))
    ? 1
    : 0;

const runPurge: JobHandler = async () => {
  const purged = await purgeOldUsage();
  if (purged > 0) logger.info({ purged }, "usage: old days purged");
  return { result: "done" };
};

export function registerUsageJobs(): void {
  registerJobHandler(USAGE_FOLD_KIND, runFold);
  registerPlanner(planFold);
  registerJobHandler(USAGE_PURGE_KIND, runPurge);
  registerPlanner(planPurge);
}
