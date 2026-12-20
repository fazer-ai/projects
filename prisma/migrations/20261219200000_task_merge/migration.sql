-- fazer-ai/projects#1241: merging a task into another. The source keeps `merged_into_id`, a redirect
-- to the task that absorbed it, as a merged project does. A comment it moved keeps where it came from.
-- NOTE: no CHECK against a task merged into itself: a running older version would be held to it
-- (scripts/check-migrations.ts), and the merge refuses it (`merge_self`).
ALTER TABLE "tasks" ADD COLUMN "merged_into_id" BIGINT;
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_merged_into_id_fkey" FOREIGN KEY ("merged_into_id") REFERENCES "tasks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- NOTE: the foreign key's own index, partial like the projects' one: only a merged task has a value,
-- and a task's purge (and the organization's deletion) finds its sources through it.
CREATE INDEX "tasks_merged_into_id_idx" ON "tasks" ("merged_into_id") WHERE "merged_into_id" IS NOT NULL;
CREATE TRIGGER "tasks_merged_ref_org" BEFORE INSERT OR UPDATE OF "org_id", "merged_into_id" ON "tasks" FOR EACH ROW EXECUTE FUNCTION assert_row_org('merged_into_id', 'tasks');

ALTER TABLE "comments" ADD COLUMN "merged_from_task_id" BIGINT;

-- NOTE: the channels of the `merged` notification kind (next migration), apart from the lists of kinds,
-- so no preferences row carries an enum value a running older version cannot read.
ALTER TABLE "notification_preferences" ADD COLUMN "merged_web" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "notification_preferences" ADD COLUMN "merged_push" BOOLEAN NOT NULL DEFAULT false;
