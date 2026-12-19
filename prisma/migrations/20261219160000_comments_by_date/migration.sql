-- fazer-ai/projects#1240: comments read by (created_at, id), so their indexes follow that order.
CREATE INDEX "comments_entity_type_entity_id_created_at_id_idx" ON "comments"("entity_type", "entity_id", "created_at", "id");
CREATE INDEX "comments_parent_id_created_at_id_idx" ON "comments"("parent_id", "created_at", "id");
DROP INDEX "comments_entity_type_entity_id_id_idx";
DROP INDEX "comments_parent_id_id_idx";
