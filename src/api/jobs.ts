import { registerAttachmentJobs } from "@/api/features/attachments/attachments.jobs";
import { registerStorageNoticeJobs } from "@/api/features/attachments/storage-notices";
import { registerBugReportJobs } from "@/api/features/bug-reports/bug-reports.notices";
import { registerAccessRecordJobs } from "@/api/features/core/access-records/access-records.jobs";
import { registerCoreJobs } from "@/api/features/core/jobs/core-jobs";
import { registerPhotoJobs } from "@/api/features/core/principals/photos.jobs";
import { registerAccountDeletionJobs } from "@/api/features/deletion/account-deletion.jobs";
import { registerOrganizationDeletionJobs } from "@/api/features/deletion/organization-deletion.jobs";
import { registerNotificationJobs } from "@/api/features/notifications/notifications.jobs";
import { registerExportJobs } from "@/api/features/portability/exports.jobs";
import { registerImportJobs } from "@/api/features/portability/imports.service";
import { registerImportSweep } from "@/api/features/portability/imports.sweep";
import { registerImportUndo } from "@/api/features/portability/imports.undo";
import { registerReminderJobs } from "@/api/features/tasks/reminders/reminders.jobs";
import { registerReviewJobs } from "@/api/features/tasks/reviews/reviews.jobs";
import { registerTaskJobs } from "@/api/features/tasks/tasks/tasks.jobs";
import { registerUsageJobs } from "@/api/features/usage/usage.jobs";
import { registerWebhookJobs } from "@/api/features/webhooks/webhooks.jobs";

// NOTE: Every job kind and planner the application has, registered in one call. The runtime
// (`startJobs`, from the listen callback, right after this), `bun jobs tick` and the tests all call
// this. A process claims only the kinds it registered (docs/jobs.md), so a kind left out here is
// never run by it: it waits PENDING for a process that has it. Idempotent (handlers by kind,
// planners by reference).
export function registerAppJobs(): void {
  registerCoreJobs();
  registerNotificationJobs();
  registerReminderJobs();
  registerReviewJobs();
  registerTaskJobs();
  registerAttachmentJobs();
  registerExportJobs();
  registerImportJobs();
  registerImportSweep();
  registerImportUndo();
  registerPhotoJobs();
  registerAccessRecordJobs();
  registerUsageJobs();
  registerWebhookJobs();
  registerOrganizationDeletionJobs();
  registerAccountDeletionJobs();
  registerBugReportJobs();
  registerStorageNoticeJobs();
}
