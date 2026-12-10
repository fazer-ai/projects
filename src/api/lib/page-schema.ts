import { type TProperties, type TSchema, Type } from "@sinclair/typebox";
import { t } from "elysia";

// NOTE: fazer-ai/projects#985 (docs/pagination.md). The answer of a list paged by number: its rows
// under `key`, plus `total`, `page`, `pageSize` and `totalPages`, and whatever else the list adds. The
// numbers are TypeBox's own integers: Elysia's `t.Integer` is an input schema that also takes a string,
// and would publish them as one (Codex r34 on #996).
export function pageSchema<T extends TSchema>(
  key: string,
  item: T,
  extra: TProperties = {},
) {
  return t.Object({
    [key]: t.Array(item),
    total: Type.Integer({ minimum: 0 }),
    page: Type.Integer({ minimum: 1 }),
    pageSize: Type.Integer({ minimum: 1 }),
    totalPages: Type.Integer({ minimum: 0 }),
    ...extra,
  });
}
