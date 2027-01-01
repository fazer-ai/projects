import {
  createJobIfAbsent,
  type JobHandler,
  type Planner,
  registerJobHandler,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import {
  deliverNotificationEmail,
  NOTIFICATION_EMAIL_KIND,
} from "@/api/features/notifications/email/notification-email.service";
import { dispatchPending } from "@/api/features/notifications/notifications.dispatcher";
import {
  deliverPush,
  NOTIFICATION_DELIVER_KIND,
} from "@/api/features/notifications/push/push.service";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";

// NOTE: The dispatcher runs as ONE job that reschedules itself (`notifications_dispatch`, key
// `dispatch`): the queue already guarantees that only one replica runs it at a time and that a crash
// hands it back, so it needs no timer or lock of its own. The planner only makes sure the row exists.
// The handler never fails: a failed pass is logged and tried again a little later, because a DEAD
// dispatcher would silently mean no notification ever again.

export const NOTIFICATIONS_DISPATCH_KIND = "notifications_dispatch";
export const DISPATCH_DEDUPE_KEY = "dispatch";
export const DISPATCH_INTERVAL_MS = 1000;
export const DISPATCH_RETRY_MS = 10_000;

const planDispatcher: Planner = async ({ tx, now }) =>
  (await createJobIfAbsent(tx, {
    kind: NOTIFICATIONS_DISPATCH_KIND,
    dedupeKey: DISPATCH_DEDUPE_KEY,
    runAt: now,
  }))
    ? 1
    : 0;

const runDispatcher: JobHandler = async (_job, { now }) => {
  try {
    const { activities, notifications } = await dispatchPending(now);
    if (activities > 0) {
      logger.debug({ activities, notifications }, "notifications: dispatched");
    }
    return {
      result: "reschedule",
      runAt: new Date(now.getTime() + DISPATCH_INTERVAL_MS),
    };
  } catch (error) {
    logger.error({ err: error }, "notifications: dispatch pass failed");
    reportError(error, { route: "notifications dispatch" });
    return {
      result: "reschedule",
      runAt: new Date(now.getTime() + DISPATCH_RETRY_MS),
    };
  }
};

// NOTE: fazer-ai/projects#705. One job per PUSH row, created with the row. A payload that names no
// row is done with nothing to do; an error (the database) is the queue's to retry, and a retry of a
// row already stamped sends nothing.
const runDelivery: JobHandler = async (job, { now }) => {
  const raw = (job.payload as { notificationId?: unknown } | null)
    ?.notificationId;
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw))
    return { result: "done" };
  await deliverPush(BigInt(raw), now);
  return { result: "done" };
};

// NOTE: fazer-ai/projects#1377. One job per EMAIL row too. The first one due takes every pending entry
// about the same task, so the others find their row gone out and do nothing. Only a failure the mail
// server calls temporary goes back to the queue.
const runEmail: JobHandler = async (job, { now }) => {
  const raw = (job.payload as { notificationId?: unknown } | null)
    ?.notificationId;
  if (typeof raw !== "string" || !/^[0-9]+$/.test(raw))
    return { result: "done" };
  const outcome = await deliverNotificationEmail(BigInt(raw), now, {
    lastAttempt: job.attempts >= job.maxAttempts,
  });
  return "retry" in outcome
    ? { result: "fail", error: outcome.retry }
    : { result: "done" };
};

export function registerNotificationJobs(): void {
  registerJobHandler(NOTIFICATIONS_DISPATCH_KIND, runDispatcher);
  registerJobHandler(NOTIFICATION_DELIVER_KIND, runDelivery);
  registerJobHandler(NOTIFICATION_EMAIL_KIND, runEmail);
  registerPlanner(planDispatcher);
}
