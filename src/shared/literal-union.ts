import { type TLiteral, type TUnion, Type } from "@sinclair/typebox";

// NOTE: a union of the literals in `values`, for a list of values kept elsewhere (a rule module's
// kinds, a queue's statuses). Written as `t.Union(values.map((v) => t.Literal(v)))` it validates and
// documents every value, but `.map` returns an array rather than a tuple and Elysia's `UnwrapSchema`
// reads a union over an array as `never`, so the Eden treaty typed the field as `never`
// (fazer-ai/projects#33). The schema built here is the same one; only its type changes, to a
// one-member union of the whole literal type, which both `UnwrapSchema` and TypeBox's `Static` read
// as `T`. `tests/api/literal-union-fence.test.ts` fails on a union built from a list any other way.
// TypeBox, not Elysia's `t`, so `src/shared` keeps no dependency on the application.
export function literalUnion<T extends string>(
  values: readonly T[],
): TUnion<[TLiteral<T>]> {
  return Type.Union(
    values.map((value) => Type.Literal(value)),
  ) as unknown as TUnion<[TLiteral<T>]>;
}
