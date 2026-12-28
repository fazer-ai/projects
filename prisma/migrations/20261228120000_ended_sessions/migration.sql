-- fazer-ai/projects#1548. The browser sessions a sign-out ended, by the id their token carries, so a copy
-- of the cookie (an extended one included) is refused from then on. How a person signs in, so no
-- organization and no row level security, like "two_factor_challenges".
CREATE TABLE "ended_sessions" (
    "jti" TEXT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ended_sessions_pkey" PRIMARY KEY ("jti")
);

CREATE INDEX "ended_sessions_expires_at_idx" ON "ended_sessions"("expires_at");
CREATE INDEX "ended_sessions_user_id_idx" ON "ended_sessions"("user_id");

ALTER TABLE "ended_sessions" ADD CONSTRAINT "ended_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
