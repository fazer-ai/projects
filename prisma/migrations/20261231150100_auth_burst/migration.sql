-- fazer-ai/projects#1671. The channels of the auth_burst kind, apart from the lists of kinds, so no
-- preferences row carries an enum value a running older version cannot read.
ALTER TABLE "notification_preferences" ADD COLUMN "auth_burst_web" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "notification_preferences" ADD COLUMN "auth_burst_push" BOOLEAN NOT NULL DEFAULT false;
