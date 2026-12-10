import { expect, test } from "bun:test";
import type { api } from "@/client/lib/api";

// NOTE: fazer-ai/projects#997. The five lists of the Admin publish their 200 with its schema AND type
// their errors in the treaty: `response` declares the errors (`pagedErrors`), and the 200 rides
// `successResponses`, since a `response` replaces `detail.responses` wholesale. After #996 three of
// them published the 200 through `detail.responses` alone and the treaty lost 401, 403 and 503.
// Checked by `tsc` (`bun build-check`), not at run time: a status the treaty loses is `never`, which
// no object is assignable to.
// biome-ignore lint/suspicious/noExplicitAny: any function type, read only through ReturnType
type ErrorOf<F extends (...args: any[]) => unknown> = NonNullable<
  Awaited<ReturnType<F>> extends { error: infer E } ? E : never
>;
// NOTE: a status the treaty lost is `never`, kept `never` here: a bare conditional over `never` would
// infer `unknown`, which everything satisfies (Codex r1 on #1001).
type ValueAt<E, S extends number> = [Extract<E, { status: S }>] extends [never]
  ? never
  : Extract<E, { status: S }> extends { value: infer V }
    ? V
    : never;
// NOTE: the 422 names its ceiling: `code` and `max` are fields of it, not only allowed by it.
// NOTE: fazer-ai/projects#1002. Of its refused shape, the one with `code`: the generic one is `error`.
type RefusedOf<E> = Extract<ValueAt<E, 422>, { code: unknown }>;
type FieldOf<E, K extends string> = K extends keyof RefusedOf<E>
  ? NonNullable<RefusedOf<E>[K]>
  : never;
type CodeOf<E> = FieldOf<E, "code">;
type MaxOf<E> = FieldOf<E, "max">;
// NOTE: fazer-ai/projects#1002. Once `code` is read, `max` is a number, never `number | undefined`.
type MaxSure<E> = [RefusedOf<E>] extends [never]
  ? false
  : [RefusedOf<E>] extends [{ max: number }]
    ? true
    : false;
const maxes = [
  true satisfies MaxSure<Agents>,
  true satisfies MaxSure<Clients>,
  true satisfies MaxSure<Tokens>,
  true satisfies MaxSure<Users>,
  true satisfies MaxSure<Organizations>,
  // NOTE: the deletions list too: its 422 is the page's, with no deletion `code` overlapping the
  // ceiling's, so reading `code` brings `max` (Codex r1 on #1006).
  true satisfies MaxSure<Deletions>,
];

// NOTE: the success is the page alone: no `{ error }` mixed into the 200, which a guard's plain return
// once put there (verifier on #1001), so a consumer assigns it to the page type without narrowing.
// biome-ignore lint/suspicious/noExplicitAny: any function type, read only through ReturnType
type SuccessOf<F extends (...args: any[]) => unknown> = NonNullable<
  Awaited<ReturnType<F>> extends { data: infer D } ? D : never
>;
type PageOnly<D> = [D] extends [never]
  ? false
  : [D] extends [{ total: number }]
    ? true
    : false;
const successes = [
  true satisfies PageOnly<SuccessOf<typeof api.api.v1.admin.agents.get>>,
  true satisfies PageOnly<SuccessOf<typeof api.api.mcp.admin.clients.get>>,
  true satisfies PageOnly<SuccessOf<typeof api.api.mcp.admin.tokens.get>>,
  true satisfies PageOnly<SuccessOf<typeof api.api.admin.users.get>>,
  true satisfies PageOnly<SuccessOf<typeof api.api.admin.organizations.get>>,
];

type Agents = ErrorOf<typeof api.api.v1.admin.agents.get>;
type Clients = ErrorOf<typeof api.api.mcp.admin.clients.get>;
type Tokens = ErrorOf<typeof api.api.mcp.admin.tokens.get>;
type Users = ErrorOf<typeof api.api.admin.users.get>;
type Organizations = ErrorOf<typeof api.api.admin.organizations.get>;
type Deletions = ErrorOf<typeof api.api.admin.deletions.get>;

const refused = { error: "refused" };

const typed = [
  refused satisfies ValueAt<Agents, 401>,
  refused satisfies ValueAt<Agents, 403>,
  refused satisfies ValueAt<Agents, 503>,
  "page_size_too_large" satisfies CodeOf<Agents>,
  100 satisfies MaxOf<Agents>,
  refused satisfies ValueAt<Clients, 401>,
  refused satisfies ValueAt<Clients, 403>,
  refused satisfies ValueAt<Clients, 503>,
  "page_size_too_large" satisfies CodeOf<Clients>,
  100 satisfies MaxOf<Clients>,
  refused satisfies ValueAt<Tokens, 401>,
  refused satisfies ValueAt<Tokens, 403>,
  refused satisfies ValueAt<Tokens, 503>,
  "too_many_client_ids" satisfies CodeOf<Tokens>,
  "invalid_client_id" satisfies CodeOf<Tokens>,
  100 satisfies MaxOf<Tokens>,
  refused satisfies ValueAt<Users, 401>,
  refused satisfies ValueAt<Users, 403>,
  refused satisfies ValueAt<Users, 503>,
  "page_size_too_large" satisfies CodeOf<Users>,
  100 satisfies MaxOf<Users>,
  refused satisfies ValueAt<Organizations, 401>,
  refused satisfies ValueAt<Organizations, 403>,
  refused satisfies ValueAt<Organizations, 503>,
  "page_size_too_large" satisfies CodeOf<Organizations>,
  100 satisfies MaxOf<Organizations>,
];

// @ts-expect-error a status no route declares is `never`, which nothing satisfies
const missing = refused satisfies ValueAt<Users, 418>;
// @ts-expect-error a code the list never answers is refused by the type
const unknownCode: ValueAt<Users, 422> = { error: "x", code: "nope" };
// NOTE: fazer-ai/projects#1002. How a client reads the 422: a `code` in it brings the ceiling, a
// number with no check of its own; without one it is the generic refusal, `error` alone.
const ceilingOf = (refusal: ValueAt<Users, 422>): number | null => {
  if (!("code" in refusal)) return null;
  const max: number = refusal.max;
  return max;
};
const generic: ValueAt<Users, 422> = { error: "x" };
// NOTE: the same reading on the deletions' whole 422, every branch of it (Codex r2 on #1006): a branch
// with a `code` of its own and no `max` would make this not compile.
const deletionCeilingOf = (refusal: ValueAt<Deletions, 422>): number | null => {
  if (!("code" in refusal)) return null;
  const max: number = refusal.max;
  return max;
};
const deletionCode: CodeOf<Deletions> = "page_size_too_large";
// @ts-expect-error a deletion's own code is no code of the list's 422
const deletionOther: CodeOf<Deletions> = "confirmation_mismatch";

test("the Admin lists' treaty errors are typed by status (checked by tsc)", () => {
  expect(typed).toHaveLength(26);
  expect(missing).toBe(refused);
  expect(successes).toHaveLength(5);
  expect(unknownCode.error).toBe("x");
  expect(maxes).toHaveLength(6);
  expect<string[]>([deletionCode, deletionOther]).toEqual([
    "page_size_too_large",
    "confirmation_mismatch",
  ]);
  expect(ceilingOf(generic)).toBeNull();
  expect(deletionCeilingOf({ error: "x" })).toBeNull();
  expect(
    deletionCeilingOf({ error: "x", code: "page_size_too_large", max: 100 }),
  ).toBe(100);
  expect(ceilingOf({ error: "x", code: "page_size_too_large", max: 100 })).toBe(
    100,
  );
});
