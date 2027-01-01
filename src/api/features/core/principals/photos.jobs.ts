import {
  createJobIfAbsent,
  type JobHandler,
  type Planner,
  registerJobHandler,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import { sweepProfilePhotos } from "@/api/features/core/principals/photos.service";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import config from "@/config";

// NOTE: fazer-ai/projects#208, part 2. Like the attachments sweep, ONE job that reschedules itself, so
// only one replica sweeps at a time; only with a bucket, since a photo kept in the database goes with
// its row.
export const PHOTOS_SWEEP_KIND = "profile_photos_sweep";
export const PHOTOS_SWEEP_INTERVAL_MS = 5 * 60_000;

const planSweep: Planner = async ({ tx, now }) =>
  config.attachments &&
  (await createJobIfAbsent(tx, {
    kind: PHOTOS_SWEEP_KIND,
    dedupeKey: "sweep",
    runAt: now,
  }))
    ? 1
    : 0;

const runSweep: JobHandler = async (_job, { now }) => {
  try {
    const { swept, failed } = await sweepProfilePhotos({ now });
    if (swept + failed > 0) logger.info({ swept, failed }, "photos: swept");
  } catch (error) {
    logger.error({ err: error }, "photos: sweep pass failed");
    reportError(error, { route: "photos sweep" });
  }
  return {
    result: "reschedule",
    runAt: new Date(now.getTime() + PHOTOS_SWEEP_INTERVAL_MS),
  };
};

export function registerPhotoJobs(): void {
  registerJobHandler(PHOTOS_SWEEP_KIND, runSweep);
  registerPlanner(planSweep);
}
