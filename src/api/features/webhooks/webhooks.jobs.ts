import {
  createJobIfAbsent,
  type JobHandler,
  type Planner,
  registerJobHandler,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import {
  purgeOldDeliveries,
  sendDueWebhooks,
} from "@/api/features/webhooks/webhooks.delivery";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). One job that reschedules itself every second, like the
// dispatcher: it starts the lanes and returns, so no receiver ever holds the round.
export const WEBHOOKS_SEND_KIND = "webhooks_send";
const SEND_INTERVAL_MS = 1_000;

const planSend: Planner = async ({ tx, now }) =>
  (await createJobIfAbsent(tx, {
    kind: WEBHOOKS_SEND_KIND,
    dedupeKey: "send",
    runAt: now,
  }))
    ? 1
    : 0;

const runSend: JobHandler = async (_job, { now }) => {
  try {
    await sendDueWebhooks();
  } catch (error) {
    logger.error({ err: error }, "webhooks: could not read what is due");
    reportError(error, { route: "webhooks send" });
  }
  return {
    result: "reschedule",
    runAt: new Date(now.getTime() + SEND_INTERVAL_MS),
  };
};

export const WEBHOOKS_PURGE_KIND = "webhooks_purge";

const planPurge: Planner = async ({ tx, now }) =>
  (await createJobIfAbsent(tx, {
    kind: WEBHOOKS_PURGE_KIND,
    dedupeKey: `purge:${now.toISOString().slice(0, 10)}`,
    runAt: now,
  }))
    ? 1
    : 0;

const runPurge: JobHandler = async (_job, { now }) => {
  const purged = await purgeOldDeliveries(now);
  if (purged > 0) logger.info({ purged }, "webhooks: old deliveries purged");
  return { result: "done" };
};

export function registerWebhookJobs(): void {
  registerJobHandler(WEBHOOKS_SEND_KIND, runSend);
  registerPlanner(planSend);
  registerJobHandler(WEBHOOKS_PURGE_KIND, runPurge);
  registerPlanner(planPurge);
}
