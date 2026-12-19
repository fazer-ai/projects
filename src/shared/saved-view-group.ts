import type { SavedViewGroupBy } from "@/../generated/prisma/client";

// NOTE: fazer-ai/projects#1236: what a saved view is grouped by, as the API and the export say it.
// "subproject" is stored as `groupBySubproject` with `groupBy` null (see the schema).
export type SavedViewGrouping = SavedViewGroupBy | "subproject";

export function savedViewGroupColumns(groupBy: SavedViewGrouping | null): {
  groupBy: SavedViewGroupBy | null;
  groupBySubproject: boolean;
} {
  return groupBy === "subproject"
    ? { groupBy: null, groupBySubproject: true }
    : { groupBy, groupBySubproject: false };
}

export function savedViewGroupOf(row: {
  groupBy: SavedViewGroupBy | null;
  groupBySubproject: boolean;
}): SavedViewGrouping | null {
  // NOTE: a grouping an older version wrote over the flag (it knows only `group_by`) wins.
  return row.groupBy ?? (row.groupBySubproject ? "subproject" : null);
}
