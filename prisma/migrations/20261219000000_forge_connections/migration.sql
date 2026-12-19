-- fazer-ai/projects#1235: a person's own forge accounts, through which a linked file is read inside a
-- task. A new table only, so the version still running never reads it during the swap. Global like
-- passkeys (docs/organizations.md, section 3.1): a person's credential, not an organization's.
CREATE TABLE "forge_connections" (
    "id" BIGSERIAL NOT NULL,
    "user_id" BIGINT NOT NULL,
    "forge" TEXT NOT NULL,
    "account_login" TEXT NOT NULL,
    "credentials" TEXT NOT NULL,
    "invalid_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "forge_connections_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "forge_connections_user_id_forge_key" ON "forge_connections"("user_id", "forge");

ALTER TABLE "forge_connections" ADD CONSTRAINT "forge_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
