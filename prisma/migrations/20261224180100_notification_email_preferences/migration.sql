-- fazer-ai/projects#1377. The kinds a person turned on for email, each with when, and the language
-- of those emails. Every kind starts off.
ALTER TABLE "notification_preferences" ADD COLUMN "email_since" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "notification_preferences" ADD COLUMN "email_locale" TEXT;
-- The pending emails about one task or project of one person, read when one of them is due.
CREATE INDEX "notifications_email_pending_idx" ON "notifications" ("user_id", "entity_type", "entity_id")
  WHERE "sent_at" IS NULL;
