-- fazer-ai/projects#1317: what an undo of a merge needs (the rows it moved, added and removed, whole,
-- and the target's description and fields as they were) moves out of the source's `task.merged`
-- activity into a table of its own, which no history or feed reads. A new table only, so the version
-- still running never reads it during the swap. Organization-scoped like every domain table.
CREATE TABLE "task_merges" (
    "org_id" BIGINT NOT NULL DEFAULT app_org_id(),
    "id" BIGSERIAL NOT NULL,
    "source_id" BIGINT NOT NULL,
    "target_id" BIGINT NOT NULL,
    "manifest" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_merges_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "task_merges_org_id_id_key" ON "task_merges"("org_id", "id");
CREATE INDEX "task_merges_org_id_source_id_id_idx" ON "task_merges"("org_id", "source_id", "id");
CREATE INDEX "task_merges_org_id_target_id_idx" ON "task_merges"("org_id", "target_id");

ALTER TABLE "task_merges" ADD CONSTRAINT "task_merges_org_id_source_id_fkey" FOREIGN KEY ("org_id", "source_id") REFERENCES "tasks"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "task_merges" ADD CONSTRAINT "task_merges_org_id_target_id_fkey" FOREIGN KEY ("org_id", "target_id") REFERENCES "tasks"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "task_merges" ADD CONSTRAINT "task_merges_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "task_merges" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "task_merges" FORCE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON "task_merges" USING (("org_id" = ( SELECT app_org_id() AS app_org_id))) WITH CHECK (("org_id" = ( SELECT app_org_id() AS app_org_id)));

-- NOTE: the task an upload began on, so its publishing refuses a PENDING file that is on another task
-- by then. Nullable, with no default: the version still running writes rows without it, which are not
-- checked.
ALTER TABLE "attachments" ADD COLUMN "upload_task_id" BIGINT;
