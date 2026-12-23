-- fazer-ai/projects#1374. The channels of the bug_report_update notification kind, apart from the lists
-- of kinds, so no preferences row carries an enum value a running older version cannot read. `email`
-- is the switch of the emails the reports already send to their reporter.
ALTER TABLE "notification_preferences" ADD COLUMN "bug_report_update_web" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "notification_preferences" ADD COLUMN "bug_report_update_push" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "notification_preferences" ADD COLUMN "bug_report_update_email" BOOLEAN NOT NULL DEFAULT true;
