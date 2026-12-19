-- fazer-ai/projects#1251. The channels of the bug_report notification kind, apart from the lists of
-- kinds, so no preferences row carries the new enum value a running older version cannot read.
ALTER TABLE "notification_preferences" ADD COLUMN "bug_report_web" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "notification_preferences" ADD COLUMN "bug_report_push" BOOLEAN NOT NULL DEFAULT false;
