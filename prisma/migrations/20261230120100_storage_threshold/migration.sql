-- fazer-ai/projects#843. The last threshold of the storage limit (80, 95 or 100) the organization's
-- owners and admins were told of, 0 for none, and the channels of the storage_threshold kind, apart from
-- the lists of kinds, so no preferences row carries an enum value a running older version cannot read.
ALTER TABLE "organizations" ADD COLUMN "storage_noticed_percent" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "notification_preferences" ADD COLUMN "storage_threshold_web" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "notification_preferences" ADD COLUMN "storage_threshold_push" BOOLEAN NOT NULL DEFAULT false;
