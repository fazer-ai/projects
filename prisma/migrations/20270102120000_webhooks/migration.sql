-- fazer-ai/projects#684 (docs/webhooks.md): the addresses people asked to be told at, and each delivery
-- to them. New tables only, organization-scoped like every domain table.
CREATE TYPE "WebhookDeliveryStatus" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');

CREATE TABLE "webhooks" (
    "org_id" BIGINT NOT NULL DEFAULT app_org_id(),
    "id" BIGSERIAL NOT NULL,
    "owner_id" BIGINT NOT NULL,
    "agent_id" BIGINT,
    "key_id" BIGINT,
    "oauth_client_id" BIGINT,
    "oauth_resource" "OAuthResource",
    "url" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "events" TEXT[],
    "project_id" BIGINT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lease_seq" INTEGER NOT NULL DEFAULT 0,
    "leased_until" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhooks_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "webhook_deliveries" (
    "org_id" BIGINT NOT NULL DEFAULT app_org_id(),
    "id" BIGSERIAL NOT NULL,
    "webhook_id" BIGINT NOT NULL,
    "activity_id" BIGINT,
    "event_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "body" TEXT,
    "prepared_at" TIMESTAMPTZ(3),
    "entity_type" TEXT,
    "entity_number" BIGINT,
    "status" "WebhookDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "tries" INTEGER NOT NULL DEFAULT 0,
    "attempts" JSONB NOT NULL DEFAULT '[]',
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "webhooks_org_id_owner_id_idx" ON "webhooks"("org_id", "owner_id");

CREATE INDEX "webhooks_owner_id_idx" ON "webhooks"("owner_id");

CREATE INDEX "webhooks_agent_id_idx" ON "webhooks"("agent_id");

CREATE INDEX "webhooks_key_id_idx" ON "webhooks"("key_id");

CREATE INDEX "webhooks_oauth_client_id_idx" ON "webhooks"("oauth_client_id");

CREATE INDEX "webhooks_org_id_project_id_idx" ON "webhooks"("org_id", "project_id");

CREATE UNIQUE INDEX "webhooks_org_id_id_key" ON "webhooks"("org_id", "id");

CREATE INDEX "webhook_deliveries_org_id_webhook_id_id_idx" ON "webhook_deliveries"("org_id", "webhook_id", "id");

CREATE INDEX "webhook_deliveries_created_at_idx" ON "webhook_deliveries"("created_at");

CREATE UNIQUE INDEX "webhook_deliveries_webhook_id_activity_id_key" ON "webhook_deliveries"("webhook_id", "activity_id");

ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_agent_id_fkey" FOREIGN KEY ("agent_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_key_id_fkey" FOREIGN KEY ("key_id") REFERENCES "api_keys"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_oauth_client_id_fkey" FOREIGN KEY ("oauth_client_id") REFERENCES "mcp_oauth_clients"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_org_id_project_id_fkey" FOREIGN KEY ("org_id", "project_id") REFERENCES "projects"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_org_id_webhook_id_fkey" FOREIGN KEY ("org_id", "webhook_id") REFERENCES "webhooks"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The queue the sender reads: what is due for one webhook, oldest first.
CREATE INDEX "webhook_deliveries_due_idx" ON "webhook_deliveries"("webhook_id", "next_attempt_at", "id") WHERE "status" = 'PENDING';

ALTER TABLE "webhooks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "webhooks" FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON "webhooks" USING (("org_id" = ( SELECT app_org_id() AS app_org_id))) WITH CHECK (("org_id" = ( SELECT app_org_id() AS app_org_id)));

ALTER TABLE "webhook_deliveries" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "webhook_deliveries" FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON "webhook_deliveries" USING (("org_id" = ( SELECT app_org_id() AS app_org_id))) WITH CHECK (("org_id" = ( SELECT app_org_id() AS app_org_id)));
