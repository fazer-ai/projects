-- fazer-ai/projects#1236: a view saved grouped by subproject keeps `group_by` null and sets this
-- flag, rather than a new value of "SavedViewGroupBy": a version from before it (the one still
-- serving during the swap, or the image a rollback brings back) cannot read an enum value it does not
-- know and would fail every read of its owner's views. It reads this row as ungrouped.
ALTER TABLE "saved_views" ADD COLUMN "group_by_subproject" BOOLEAN NOT NULL DEFAULT false;
