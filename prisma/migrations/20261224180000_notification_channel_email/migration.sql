-- fazer-ai/projects#1377: a notification can reach a person by email. Alone in its migration because a
-- new enum value cannot be used in the transaction that adds it.
ALTER TYPE "NotificationChannel" ADD VALUE 'EMAIL';
