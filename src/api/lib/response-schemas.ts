import {
  type TProperties,
  type TSchema,
  type TUnsafe,
  Type,
} from "@sinclair/typebox";
import { t } from "elysia";

// NOTE: fazer-ai/projects#1109 (docs/openapi.md, "Success bodies"). The pieces the published success
// bodies are built from. Documentation only: nothing here validates an answer at runtime.

const components = new Map<string, TSchema>();

// NOTE: publishes `schema` once, under `components.schemas`, and returns the `$ref` that stands for it.
// An entity many routes answer (a task is in more than forty) would otherwise be repeated whole in each.
export function component<T>(name: string, schema: TSchema): TUnsafe<T> {
  if (components.has(name))
    throw new Error(`openapi: two components are named "${name}"`);
  components.set(name, schema);
  return Type.Unsafe<T>({ $ref: `#/components/schemas/${name}` });
}

// NOTE: read by `src/api/index.ts` after every controller was imported, which is what registers them.
export function schemaComponents(): Record<string, TSchema> {
  return Object.fromEntries(components);
}

// NOTE: a component plus the fields one route adds to it.
export function extend(base: TSchema, fields: TProperties): TSchema {
  return Type.Unsafe({ allOf: [base, t.Object(fields)] });
}

export const dateTime = t.String({ format: "date-time" });
export const nullableDateTime = t.Nullable(dateTime);
export const nullableString = t.Nullable(t.String());

// NOTE: TypeBox's own integer: Elysia's `t.Integer` would publish it as a string too.
export const count = Type.Integer({ minimum: 0 });

// NOTE: an object whose keys are data (ids, entity names), every value of one shape.
export const mapOf = (value: TSchema) =>
  t.Object({}, { additionalProperties: value });

// NOTE: an object with whatever keys its writer put in it. Never `t.Unknown()`, which publishes `{}` and
// tells a client nothing.
export const jsonObject = (options: { description?: string } = {}) =>
  t.Object({}, { additionalProperties: true, ...options });

export const SuccessSchema = t.Object({ success: t.Literal(true) });

export const listSchema = (item: TSchema) => t.Object({ data: t.Array(item) });

// NOTE: a list read by `limit` and `offset`. One paged by number is `pageSchema` (page-schema.ts).
export const offsetPageSchema = (item: TSchema, extra: TProperties = {}) =>
  t.Object({
    data: t.Array(item),
    total: count,
    limit: count,
    offset: count,
    ...extra,
  });
