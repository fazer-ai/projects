import { expect, test } from "bun:test";
import { ACCESS_RECORDS_PURGE_KIND } from "@/api/features/core/access-records/access-records.jobs";
import { IDEMPOTENCY_PURGE_KIND } from "@/api/features/core/jobs/core-jobs";
import {
  claimBatch,
  createJobIfAbsent,
  registeredJobKinds,
} from "@/api/features/core/jobs/jobs.service";
import { NOTIFICATIONS_DISPATCH_KIND } from "@/api/features/notifications/notifications.jobs";
import { NOTIFICATION_DELIVER_KIND } from "@/api/features/notifications/push/push.service";
import { REMINDER_FIRE_KIND } from "@/api/features/tasks/reminders/reminders.schedule";
import { registerAppJobs } from "@/api/jobs";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";

// NOTE: A replica claims only the kinds it has a handler for (fazer-ai/projects#93), so a kind this
// release schedules but `registerAppJobs` (what the boot calls before `startJobs`, and `bun jobs
// tick`) leaves out would sit PENDING forever instead of running. Every kind the app schedules is
// seeded due, and one claim after `registerAppJobs` must take all of them.
const APP_KINDS = [
  ACCESS_RECORDS_PURGE_KIND,
  IDEMPOTENCY_PURGE_KIND,
  NOTIFICATIONS_DISPATCH_KIND,
  // NOTE: fazer-ai/projects#705: the delivery of a Web Push.
  NOTIFICATION_DELIVER_KIND,
  REMINDER_FIRE_KIND,
];

describeIntegration("the application's jobs", () => {
  test("registerAppJobs registers every kind the app schedules, and one claim takes a due job of each", async () => {
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
    registerAppJobs();
    expect(registeredJobKinds()).toEqual(expect.arrayContaining(APP_KINDS));
    // NOTE: fazer-ai/projects#622. Nothing else either: a kind whose channel is gone (the daily
    // agenda) has no handler left to register. `notification_deliver` came back with Web Push.
    expect(registeredJobKinds()).not.toContain("agenda_send");
    const now = new Date();
    for (const kind of APP_KINDS) {
      await createJobIfAbsent({ kind, dedupeKey: "app-jobs", runAt: now });
    }
    const claimed = await claimBatch(APP_KINDS.length + 5, { now });
    expect(claimed.map((job) => job.kind).sort()).toEqual(
      [...APP_KINDS].sort(),
    );
    await prisma.$executeRaw`TRUNCATE TABLE jobs RESTART IDENTITY`;
  });
});
