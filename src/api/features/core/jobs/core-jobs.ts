import {
  createJobIfAbsent,
  type JobHandler,
  type Planner,
  registerJobHandler,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { purgeExpiredIdempotencyKeys } from "@/api/lib/idempotency";
import logger from "@/api/lib/logger";

// NOTE: The jobs `core` owns. Later issues register their own kinds and planners the same way, from
// their own modules.

export const IDEMPOTENCY_PURGE_KIND = "idempotency_purge";

// NOTE: One purge per UTC hour. The key names the hour, so every planner pass inside it lands on the
// same row: once that row is DONE it stays DONE, and the next hour is a new key.
export function purgeDedupeKey(now: Date): string {
  return `purge:${now.toISOString().slice(0, 13)}`;
}

const planIdempotencyPurge: Planner = async ({ tx, now }) =>
  (await createJobIfAbsent(tx, {
    kind: IDEMPOTENCY_PURGE_KIND,
    dedupeKey: purgeDedupeKey(now),
    payload: {},
    runAt: now,
  }))
    ? 1
    : 0;

const runIdempotencyPurge: JobHandler = async (_job, { now }) => {
  const purged = await purgeExpiredIdempotencyKeys(now);
  if (purged > 0)
    logger.info({ purged }, "jobs: expired idempotency keys purged");
  return { result: "done" };
};

// NOTE: Idempotent: the handler map is keyed by kind and the planner set by reference.
export function registerCoreJobs(): void {
  registerJobHandler(IDEMPOTENCY_PURGE_KIND, runIdempotencyPurge);
  registerPlanner(planIdempotencyPurge);
}
