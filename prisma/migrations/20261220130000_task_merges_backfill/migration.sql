-- fazer-ai/projects#1317: a merge made by a release before `task_merges` (v1.38.0 has them) keeps what
-- its undo needs in the source's `task.merged` activity (`meta.mergeManifest`), in the same shape. It
-- is copied here, in the order the merges were made, so the undo reads every merge from one place. The
-- activity keeps its copy: the release still running during the swap reads it there, and goes on
-- writing it for the merges it makes meanwhile, which the undo also reads from the activity
-- (`lastManifest` in tasks.merge.ts). A merge whose source or target row is gone has no undo to keep.
INSERT INTO "task_merges" ("org_id", "source_id", "target_id", "manifest", "created_at")
SELECT a."org_id", a."entity_id", (a."meta" -> 'mergeManifest' ->> 'intoId')::bigint, a."meta" -> 'mergeManifest', a."created_at"
FROM "activities" a
WHERE a."entity_type" = 'TASK'
  AND a."action" = 'task.merged'
  AND a."org_id" IS NOT NULL
  AND a."meta" ? 'mergeManifest'
  AND (a."meta" -> 'mergeManifest' ->> 'intoId') ~ '^[0-9]+$'
  AND EXISTS (SELECT 1 FROM "tasks" s WHERE s."org_id" = a."org_id" AND s."id" = a."entity_id")
  AND EXISTS (
    SELECT 1 FROM "tasks" t
    WHERE t."org_id" = a."org_id" AND t."id"::text = (a."meta" -> 'mergeManifest' ->> 'intoId')
  )
ORDER BY a."id";
