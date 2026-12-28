-- fazer-ai/projects#1546 (docs/oidc.md): sign-in through an OpenID provider, ported from the template
-- (fullstack-master#853, #1082, #1130). Additive only: new tables, so the previous release keeps working during
-- a rolling update. Every one is global, like the person (docs/organizations.md, section 3.1).

-- CreateTable
CREATE TABLE "oidc_identities" (
    "id" BIGSERIAL NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oidc_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oidc_auth_requests" (
    "state" TEXT NOT NULL,
    "nonce" TEXT NOT NULL,
    "code_verifier" TEXT NOT NULL,
    "bootstrap" BOOLEAN NOT NULL DEFAULT false,
    "organization" JSONB,
    "invite_token" TEXT,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oidc_auth_requests_pkey" PRIMARY KEY ("state")
);

-- CreateTable
CREATE TABLE "oidc_pending_sign_ins" (
    "id" TEXT NOT NULL,
    "browser_hash" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "sid" TEXT,
    "payload" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oidc_pending_sign_ins_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oidc_sessions" (
    "id" TEXT NOT NULL,
    "user_id" BIGINT NOT NULL,
    "issuer" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "sid" TEXT,
    "id_token" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "oidc_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "oidc_logouts" (
    "id" BIGSERIAL NOT NULL,
    "issuer" TEXT NOT NULL,
    "sid" TEXT,
    "subject" TEXT,
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "oidc_logouts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "oidc_identities_issuer_subject_key" ON "oidc_identities"("issuer", "subject");

-- CreateIndex
CREATE UNIQUE INDEX "oidc_identities_user_id_issuer_key" ON "oidc_identities"("user_id", "issuer");

-- CreateIndex
CREATE INDEX "oidc_auth_requests_expires_at_idx" ON "oidc_auth_requests"("expires_at");

-- CreateIndex
CREATE INDEX "oidc_pending_sign_ins_issuer_sid_idx" ON "oidc_pending_sign_ins"("issuer", "sid");

-- CreateIndex
CREATE INDEX "oidc_pending_sign_ins_issuer_subject_idx" ON "oidc_pending_sign_ins"("issuer", "subject");

-- CreateIndex
CREATE INDEX "oidc_pending_sign_ins_expires_at_idx" ON "oidc_pending_sign_ins"("expires_at");

-- CreateIndex
CREATE INDEX "oidc_sessions_issuer_sid_idx" ON "oidc_sessions"("issuer", "sid");

-- CreateIndex
CREATE INDEX "oidc_sessions_issuer_subject_idx" ON "oidc_sessions"("issuer", "subject");

-- CreateIndex
CREATE INDEX "oidc_sessions_user_id_idx" ON "oidc_sessions"("user_id");

-- CreateIndex
CREATE INDEX "oidc_sessions_expires_at_idx" ON "oidc_sessions"("expires_at");

-- CreateIndex
CREATE INDEX "oidc_logouts_issuer_received_at_idx" ON "oidc_logouts"("issuer", "received_at");

-- CreateIndex
CREATE INDEX "oidc_logouts_expires_at_idx" ON "oidc_logouts"("expires_at");

-- AddForeignKey
ALTER TABLE "oidc_identities" ADD CONSTRAINT "oidc_identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "oidc_sessions" ADD CONSTRAINT "oidc_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
