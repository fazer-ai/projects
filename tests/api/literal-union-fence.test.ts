import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import type { api } from "@/client/lib/api";

// NOTE: fazer-ai/projects#33. A union written as `t.Union(VALUES.map((v) => t.Literal(v)))` validates
// and documents every value, but `.map` returns an array, not a tuple, and Elysia's `UnwrapSchema`
// turns a union over an array into `never`: the treaty typed `kind` on `POST /tasks/:id/links` and
// `status` on `GET /admin/jobs` as `never`, so no typed client could call them without a cast.
// `literalUnion` (src/shared/literal-union.ts) builds the same schema with the literal type kept.

// NOTE: checked by `tsc` (`bun build-check`), not at run time: each line fails to type-check if the
// treaty loses the literals again, or stops rejecting a value outside them.
type LinkBody = Parameters<
  ReturnType<typeof api.api.v1.tasks>["links"]["post"]
>[0];
type JobsQuery = NonNullable<
  NonNullable<Parameters<typeof api.api.v1.admin.jobs.get>[0]>["query"]
>;
const linkBody: LinkBody = { toTaskId: "2", kind: "BLOCKS" };
const inverseLinkBody: LinkBody = { toTaskId: "2", kind: "BLOCKED_BY" };
// @ts-expect-error a kind that does not exist is still refused by the type
const unknownKind: LinkBody = { toTaskId: "2", kind: "NOPE" };
const jobsQuery: JobsQuery = { status: "PENDING" };
// @ts-expect-error a status that does not exist is still refused by the type
const unknownStatus: JobsQuery = { status: "NOPE" };

// NOTE: every `t.Union(` / `Type.Union(` under src/api and src/shared must take an array literal with
// no top-level spread: anything else is an array whose element type is a union, which the treaty
// reads as `never`. A list of values goes through `literalUnion`. The exceptions are unions whose
// static type is erased on purpose and never reaches a route's type, each with the text around it.
const ROOT = `${import.meta.dir}/../..`;

interface Allowed {
  file: string;
  context: string;
  why: string;
}

const ALLOWED: Allowed[] = [
  {
    file: "src/shared/filter-dsl.ts",
    context: "Type.Union(options)",
    why: "a field's value options, built per field and returned as a plain TSchema; routes take the filter as `t.Unknown({ $ref })`",
  },
  {
    file: "src/shared/filter-dsl.ts",
    context: "export const FilterNodeSchema = Type.Union(",
    why: "one object per filter field, spread from FILTER_FIELDS; the schema only feeds the OpenAPI component and the validator, and routes take it as `t.Unknown({ $ref })`",
  },
];

// NOTE: the text of each `Union(` call's argument, found by bracket matching (strings and comments
// in these arguments hold no brackets).
export function unionArguments(
  source: string,
): { at: number; argument: string }[] {
  const found: { at: number; argument: string }[] = [];
  const call = /\b(?:t|Type)\.Union\(/g;
  for (const match of source.matchAll(call)) {
    const start = match.index + match[0].length;
    let depth = 1;
    let end = start;
    while (end < source.length && depth > 0) {
      const char = source[end];
      if (char === "(" || char === "[" || char === "{") depth += 1;
      else if (char === ")" || char === "]" || char === "}") depth -= 1;
      end += 1;
    }
    found.push({ at: match.index, argument: source.slice(start, end - 1) });
  }
  return found;
}

// NOTE: true when the argument is an array literal whose elements are written out: its first token
// is `[` and no element at the top level of that literal is a spread.
export function writtenOut(argument: string): boolean {
  const text = argument.trim();
  if (!text.startsWith("[")) return false;
  let depth = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "(" || char === "[" || char === "{") depth += 1;
    else if (char === ")" || char === "]" || char === "}") {
      depth -= 1;
      if (depth === 0) return true;
    } else if (depth === 1 && text.startsWith("...", index)) return false;
  }
  return true;
}

// NOTE: `file:line` of each union in `source` built from a list and not listed in ALLOWED; the
// listed ones it meets are added to `used`, so an entry that no longer matches anything fails.
export function offendersIn(
  file: string,
  source: string,
  used: Set<Allowed>,
): string[] {
  const offenders: string[] = [];
  for (const { at, argument } of unionArguments(source)) {
    if (writtenOut(argument)) continue;
    const allowed = ALLOWED.find(
      (entry) =>
        entry.file === file &&
        source
          .slice(Math.max(0, at - 40), at + entry.context.length + 40)
          .includes(entry.context),
    );
    if (allowed) used.add(allowed);
    else offenders.push(`${file}:${source.slice(0, at).split("\n").length}`);
  }
  return offenders;
}

describe("unions keep their literal types (fazer-ai/projects#33)", () => {
  test("the treaty types a link's kind and a job's status as their literals", () => {
    expect([
      linkBody,
      inverseLinkBody,
      unknownKind,
      jobsQuery,
      unknownStatus,
    ]).toHaveLength(5);
  });

  test("the detector tells a written-out union from one built from a list", () => {
    const flagged = (source: string) =>
      unionArguments(source).filter(({ argument }) => !writtenOut(argument))
        .length;
    expect(flagged('t.Union([t.Literal("a"), t.Literal("b")])')).toBe(0);
    expect(
      flagged("Type.Union([Type.String(), Type.Integer()], { a: 1 })"),
    ).toBe(0);
    expect(flagged("t.Union(VALUES.map((v) => t.Literal(v)))")).toBe(1);
    expect(
      flagged("Type.Union(\n  VALUES.map((v) => Type.Literal(v)),\n)"),
    ).toBe(1);
    expect(flagged("t.Union([...VALUES.map((v) => t.Literal(v))])")).toBe(1);
    expect(flagged("t.Union([t.Null(), ...rest])")).toBe(1);
    expect(flagged("t.Union(options)")).toBe(1);
    expect(flagged("t.Union([t.Array(t.String({ a: [1, ...b] }))])")).toBe(0);
  });

  test("a union built from a list is reported with its file and line, unless listed", () => {
    const used = new Set<Allowed>();
    const source = [
      'const A = t.Union([t.Literal("a")]);',
      "const B = t.Union(VALUES.map((v) => t.Literal(v)));",
      "  return options.length === 1 ? (options[0] as TSchema) : Type.Union(options);",
    ].join("\n");
    expect(offendersIn("src/api/x.ts", source, used)).toEqual([
      "src/api/x.ts:2",
      "src/api/x.ts:3",
    ]);
    expect(offendersIn("src/shared/filter-dsl.ts", source, used)).toEqual([
      "src/shared/filter-dsl.ts:2",
    ]);
    expect(used.size).toBe(1);
  });

  test("no union under src/api or src/shared is built from a list outside the listed exceptions", async () => {
    const offenders: string[] = [];
    const used = new Set<Allowed>();
    const files = [
      ...new Glob("src/api/**/*.ts").scanSync(ROOT),
      ...new Glob("src/shared/**/*.ts").scanSync(ROOT),
    ].sort();
    expect(files).toContain("src/api/features/tasks/links/links.controller.ts");
    expect(files).toContain("src/api/features/core/jobs/jobs.controller.ts");
    expect(files).toContain("src/shared/filter-dsl.ts");
    for (const file of files) {
      // NOTE: the helper is the one place that builds the union from a list, and says why.
      if (file === "src/shared/literal-union.ts") continue;
      const source = await Bun.file(`${ROOT}/${file}`).text();
      offenders.push(...offendersIn(file, source, used));
    }
    expect(offenders).toEqual([]);
    expect(ALLOWED.filter((entry) => !used.has(entry))).toEqual([]);
  });
});
