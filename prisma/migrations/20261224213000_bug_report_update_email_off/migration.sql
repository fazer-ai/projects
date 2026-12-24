-- fazer-ai/projects#1419. The emails about a person's own bug reports start off, like every other
-- kind's. The rows that exist hold the old default, not a choice: the switch came on.
ALTER TABLE "notification_preferences" ALTER COLUMN "bug_report_update_email" SET DEFAULT false;
UPDATE "notification_preferences" SET "bug_report_update_email" = false WHERE "bug_report_update_email";
