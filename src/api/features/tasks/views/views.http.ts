import { type Context, t } from "elysia";
import { MAX_PAGINATION_OFFSET } from "@/api/features/core/principals/principals.service";
import {
  TASKS_DEFAULT_LIMIT,
  TASKS_MAX_LIMIT,
} from "@/api/features/tasks/tasks/tasks.service";
import {
  type SearchInputCode,
  SearchInputError,
} from "@/api/features/tasks/views/views.service";
import { translate } from "@/api/lib/i18n";
import { docText, errors } from "@/api/lib/openapi";
import {
  FILTER_MAX_DEPTH,
  FILTER_MAX_NODES,
  FILTER_NODE_REF,
  TASK_SORT_REF,
} from "@/shared/filter-dsl";

// NOTE: What the search, view and saved-view routes share: the request schemas and the 422 that
// names where the request is wrong.

export const FILTER_NOTE = docText(
  "openapi.views.theFilterDslIsDocumented",
  "The `FilterNode` schema supports `{ and: [...] }`, `{ or: [...] }`, `{ not: node }` and conditions of the form `{ field, op, value }`, with up to {{filterMaxDepth}} levels and {{filterMaxNodes}} nodes. Relative dates such as `today`, `amanhã+2d` and `endOfWeek`, as well as `YYYY-MM-DD`, resolve in `tz`, which defaults to the caller’s time zone. `meta.resolved` shows the resolved values. An invalid filter or sort returns 422 with `path`, a JSON Pointer such as `/filter/and/1`, and `code`.",
  { filterMaxDepth: FILTER_MAX_DEPTH, filterMaxNodes: FILTER_MAX_NODES },
);

// NOTE: `filter` and `sort` are accepted as any JSON and checked by the shared validators, which
// can name the invalid node; TypeBox would report a failing union at the union itself. The `$ref`
// is what the published document shows (the components are registered in `src/api/index.ts`).
export const FilterBody = t.Unknown({ $ref: FILTER_NODE_REF });
export const SortBody = t.Unknown({
  $ref: TASK_SORT_REF,
  description: docText(
    "openapi.views.searchSort",
    "In task search, defaults to `sortOrder`, or to `relevance` when `filter` includes a `text` condition. Tasks without a value for the sort field appear last.",
  ),
});
export const TimezoneQuery = t.String({
  minLength: 1,
  maxLength: 64,
  description: docText(
    "openapi.views.filterTimezone",
    "Timezone used to resolve relative dates and `YYYY-MM-DD` values in the filter. Defaults to the caller's timezone. In task search, the resolved values are returned in `meta.resolved`.",
  ),
});
export const LimitBody = t.Integer({ minimum: 1, maximum: TASKS_MAX_LIMIT });
export const OffsetBody = t.Integer({
  minimum: 0,
  maximum: MAX_PAGINATION_OFFSET,
});
export const LimitQuery = t.Numeric({
  minimum: 1,
  maximum: TASKS_MAX_LIMIT,
  multipleOf: 1,
});
export const OffsetQuery = t.Numeric({
  minimum: 0,
  maximum: MAX_PAGINATION_OFFSET,
  multipleOf: 1,
});

export function page(query: { limit?: number; offset?: number }) {
  return {
    limit: query.limit ?? TASKS_DEFAULT_LIMIT,
    offset: query.offset ?? 0,
  };
}

export const SearchInputErrorResponse = t.Object(
  {
    error: t.String(),
    path: t.Optional(t.String()),
    code: t.Optional(t.String()),
  },
  {
    description: docText(
      "openapi.views.unprocessableAFieldFailedValidation",
      "Unprocessable: a field failed validation, or the filter, sort or tz cannot be read (`path` points at it, `code` says why).",
    ),
  },
);

// NOTE: The error statuses of a route that reads a filter: the standard ones, with a 422 that
// carries `path` and `code`.
export function searchErrors<const S extends readonly number[]>(
  ...statuses: S
) {
  return { ...errors(...statuses), 422: SearchInputErrorResponse };
}

function headline(code: SearchInputCode): string {
  switch (code) {
    case "invalidSort":
      return translate("errors.invalidSort", "Invalid sort");
    case "invalidTimezone":
      return translate("errors.invalidTimezone", "Invalid timezone");
    case "invalidJson":
      return translate(
        "errors.invalidFilterJson",
        "The filter is not valid JSON",
      );
    default:
      return translate("errors.invalidFilter", "Invalid filter");
  }
}

// NOTE: The translated headline carries the language; the detail after it names fields and
// operators, which are the DSL's own identifiers in any language.
export function searchRefusal(
  error: unknown,
): { status: 422; body: { error: string; path: string; code: string } } | null {
  if (!(error instanceof SearchInputError)) return null;
  return {
    status: 422,
    body: {
      error: `${headline(error.code)} (${error.path}): ${error.detail}`,
      path: error.path,
      code: error.code,
    },
  };
}

export async function answer<T>(set: Context["set"], run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    const refusal = searchRefusal(error);
    if (!refusal) throw error;
    set.status = refusal.status;
    return refusal.body;
  }
}
