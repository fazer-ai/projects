import { Type } from "@sinclair/typebox";
import { t } from "elysia";
import { SavedViewGroupBy, SavedViewLayout } from "@/../generated/prisma/enums";
import { docText } from "@/api/lib/openapi";
import {
  component,
  count,
  dateTime,
  jsonObject,
  nullableString,
} from "@/api/lib/response-schemas";
import { FILTER_NODE_REF } from "@/shared/filter-dsl";
import { literalUnion } from "@/shared/literal-union";

// NOTE: fazer-ai/projects#1109. What the routes answer, for the spec only (docs/openapi.md, "Success bodies").

export const SavedViewSchema = component(
  "SavedView",
  t.Object({
    id: t.String(),
    ownerId: nullableString,
    shared: t.Boolean(),
    name: t.String(),
    slug: t.String(),
    filter: t.Union([
      Type.Unsafe({ $ref: FILTER_NODE_REF }),
      jsonObject({
        description: docText(
          "openapi.savedViews.incompleteFilter",
          "The same tree in a view that names something in `missing`: the value there is `{ missing, name, workflow }`, where `missing` is its `ref`.",
        ),
      }),
    ]),
    missing: t.Array(
      t.Object({
        ref: count,
        field: literalUnion(["status", "label"]),
        name: nullableString,
        workflow: nullableString,
        excluded: t.Boolean(),
      }),
    ),
    sort: t.Array(
      t.Object({
        field: literalUnion([
          "title",
          "priority",
          "dueAt",
          "startAt",
          "createdAt",
          "updatedAt",
          "sortOrder",
          "relevance",
        ]),
        dir: literalUnion(["asc", "desc"]),
      }),
    ),
    groupBy: t.Nullable(
      literalUnion([...Object.values(SavedViewGroupBy), "subproject"]),
    ),
    layout: literalUnion(Object.values(SavedViewLayout)),
    externalId: nullableString,
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
);
