import { t } from "elysia";
import { docText, fieldDescriptions } from "@/api/lib/openapi";
import { PAGE_SIZE_MAX } from "@/shared/page-limits";

// NOTE: fazer-ai/projects#957 (docs/pagination.md). The query fields of a table paged by number, spread
// into a route's `query`. `page` has no ceiling of its own (a page past the end answers the last one)
// beyond a safe integer, and `pageSize` none in the schema, so that a size past the ceiling gets the
// refusal that names it (`PageSizeError`) and not the schema's generic 422.
export const PAGE_QUERY = {
  page: t.Optional(
    t.Numeric({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 }),
  ),
  pageSize: t.Optional(
    t.Numeric({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 }),
  ),
};

// NOTE: fazer-ai/projects#1096. The descriptions of those two fields, spread into the route's
// `detail`: each list has its own default size, which the schema cannot say, and the plugin drops the
// description of a `t.Numeric` anyway. A list with more query fields passes their descriptions in
// `extra`, since the route carries one set of field descriptions and a second spread would replace it.
export function pageQueryDocs(
  defaultPageSize: number,
  extra: Record<string, string> = {},
) {
  return fieldDescriptions({
    query: {
      ...extra,
      page: docText(
        "openapi.common.page",
        "The page, from 1. A page past the last one answers the last page.",
      ),
      pageSize: docText(
        "openapi.common.pageSize",
        "Rows per page, {{default}} by default and at most {{max}}. A larger size answers 422, with `code` and `max` naming the ceiling.",
        { default: defaultPageSize, max: PAGE_SIZE_MAX },
      ),
    },
  });
}
