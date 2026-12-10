import {
  createJobIfAbsent,
  type JobHandler,
  type Planner,
  registerJobHandler,
  registerPlanner,
} from "@/api/features/core/jobs/jobs.service";
import logger from "@/api/lib/logger";
import systemPrisma from "@/api/lib/system-prisma";

// NOTE: fazer-ai/projects#820 (docs/legal-records.md). The access records are kept 6 months, the term
// of the Marco Civil (art. 15), and deleted after. The system client does it: the app role cannot see
// or delete a record (the policy in the migration). A record a court ordered kept longer is exported
// before (the script), never kept here past the term.

export const ACCESS_RECORDS_PURGE_KIND = "access_records_purge";

// NOTE: once per UTC day. The key names the day, so every planner pass inside it lands on the same
// row, and the next day is a new key.
export function accessPurgeDedupeKey(now: Date): string {
  return `purge:${now.toISOString().slice(0, 10)}`;
}

// NOTE: "6 months" is the calendar's, PostgreSQL's `interval '6 months'` from the job's clock: a
// record from 18/05 goes on 18/11, never a day early. Counted on the UTC calendar, whatever the
// session's time zone: the driver sends a Date as a UTC wall-clock time with no offset (measured:
// `2026-11-17 12:00:00`), which a `timestamptz` cast would read in the session's zone, and
// subtracting from a `timestamptz` follows that zone's DST. So the clock is a plain `timestamp`, the
// interval is taken from it and the result is placed in UTC.
export async function purgeExpiredAccessRecords(
  now: Date,
  // NOTE: the system client, or a transaction of it (a test that sets the session time zone).
  client: Pick<typeof systemPrisma, "$executeRaw"> = systemPrisma,
): Promise<number> {
  return client.$executeRaw`DELETE FROM access_records WHERE occurred_at < (${now}::timestamp - interval '6 months') AT TIME ZONE 'UTC'`;
}

const planAccessPurge: Planner = async ({ tx, now }) =>
  (await createJobIfAbsent(tx, {
    kind: ACCESS_RECORDS_PURGE_KIND,
    dedupeKey: accessPurgeDedupeKey(now),
    payload: {},
    runAt: now,
  }))
    ? 1
    : 0;

const runAccessPurge: JobHandler = async (_job, { now }) => {
  const purged = await purgeExpiredAccessRecords(now);
  if (purged > 0)
    logger.info({ purged }, "jobs: access records past 6 months purged");
  return { result: "done" };
};

export function registerAccessRecordJobs(): void {
  registerJobHandler(ACCESS_RECORDS_PURGE_KIND, runAccessPurge);
  registerPlanner(planAccessPurge);
}
