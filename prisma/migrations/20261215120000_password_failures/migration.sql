-- fazer-ai/projects#1188 (fullstack-master#807): per-account budget for password guesses
-- (docs/rate-limiting.md). Additive only: a new table, so the previous release keeps working during a
-- rolling update.

-- CreateTable
CREATE TABLE "password_failures" (
    "id" BIGSERIAL NOT NULL,
    "subject" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_failures_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "password_failures_subject_created_at_idx" ON "password_failures"("subject", "created_at");

-- CreateIndex
CREATE INDEX "password_failures_created_at_idx" ON "password_failures"("created_at");
