import { describe, expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import {
  FILTER_FIELDS,
  FILTER_MAX_DEPTH,
  FILTER_MAX_LIST,
  FILTER_MAX_NODES,
  FILTER_NODE_REF,
  type FilterNode,
  FilterNodeSchema,
  parseSortParam,
  resolveFilterDates,
  SORT_FIELDS,
  TaskSortSchema,
  validateFilter,
  validateSort,
} from "@/shared/filter-dsl";

// NOTE: "Mine" as issue #8 defines it for the views: assigned to me, or created by me and
// assigned to nobody. Open, mine and with no date at all is a filter the DSL has to express
// exactly, with its definition of mine.
const MINE: FilterNode = {
  or: [
    { field: "assignee", op: "eq", value: "me" },
    {
      and: [
        { field: "creator", op: "eq", value: "me" },
        { field: "assignee", op: "empty" },
      ],
    },
  ],
};
const UNDATED: FilterNode = {
  and: [
    { field: "done", op: "eq", value: false },
    MINE,
    { field: "dueAt", op: "empty" },
    { field: "startAt", op: "empty" },
  ],
};

function errorOf(input: unknown) {
  const result = validateFilter(input);
  if (result.ok) throw new Error("expected the filter to be refused");
  return result.error;
}

function accepted(input: unknown): FilterNode {
  const result = validateFilter(input);
  if (!result.ok) {
    throw new Error(
      `expected the filter to be accepted: ${JSON.stringify(result.error)}`,
    );
  }
  return result.filter;
}

describe("validateFilter accepts the grammar", () => {
  test("the undated filter, with its definition of mine, is a valid filter unchanged", () => {
    expect(accepted(UNDATED)).toEqual(UNDATED);
  });

  test("the Today filter is expressible: open, mine, and due, started or in progress by tomorrow", () => {
    accepted({
      and: [
        { field: "done", op: "eq", value: false },
        MINE,
        {
          or: [
            { field: "dueAt", op: "lt", value: "tomorrow" },
            { field: "startAt", op: "lt", value: "amanhã" },
            { field: "statusCategory", op: "eq", value: "IN_PROGRESS" },
          ],
        },
      ],
    });
  });

  test("every field accepts every operator it declares, with a value of its type", () => {
    const sample: Record<string, unknown> = {
      id: "12",
      user: "me",
      enum: undefined,
      bool: true,
      int: 3,
      date: "today+1d",
      string: "trello:42",
      text: "relatório",
    };
    let checked = 0;
    for (const [field, spec] of Object.entries(FILTER_FIELDS)) {
      const scalar =
        spec.kind === "enum" ? (spec.values?.[0] as string) : sample[spec.kind];
      for (const op of spec.ops) {
        const value =
          op === "empty" || op === "notEmpty"
            ? undefined
            : op === "in" || op === "nin"
              ? [scalar]
              : op === "between"
                ? [scalar, scalar]
                : scalar;
        const node = value === undefined ? { field, op } : { field, op, value };
        accepted(node);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(60);
  });

  test("project takes includeChildren as a third attribute", () => {
    expect(
      accepted({
        field: "project",
        op: "in",
        value: ["7", 8],
        includeChildren: true,
      }),
    ).toEqual({
      field: "project",
      op: "in",
      value: ["7", "8"],
      includeChildren: true,
    });
  });

  test("an id given as a JSON number is normalized to the string form the API speaks", () => {
    expect(accepted({ field: "assignee", op: "eq", value: 42 })).toEqual({
      field: "assignee",
      op: "eq",
      value: "42",
    });
  });

  test("empty and notEmpty accept an explicit null value, and drop it", () => {
    expect(accepted({ field: "dueAt", op: "empty", value: null })).toEqual({
      field: "dueAt",
      op: "empty",
    });
  });

  test("an empty and matches everything and is valid, and so is a not", () => {
    accepted({ and: [] });
    accepted({ or: [] });
    accepted({ not: { field: "label", op: "empty" } });
  });

  test("a date value is a relative expression, a calendar date or an ISO instant with offset", () => {
    accepted({
      field: "dueAt",
      op: "between",
      value: ["startOfWeek", "endOfWeek"],
    });
    accepted({
      field: "dueAt",
      op: "between",
      value: ["2026-09-21T00:00:00-03:00", "2026-09-27T23:59:59.999-03:00"],
    });
    accepted({ field: "createdAt", op: "gte", value: "2026-09-01" });
  });
});

describe("validateFilter refuses with the path of the invalid node", () => {
  test("an operator the field does not take (dueAt contains)", () => {
    const error = errorOf({
      and: [
        { field: "done", op: "eq", value: false },
        { field: "dueAt", op: "contains", value: "x" },
      ],
    });
    expect(error.code).toBe("operatorNotAllowed");
    expect(error.path).toBe("/and/1");
    expect(error.key).toBe("op");
    expect(error.message).toContain("dueAt");
  });

  test("an unknown field, nested under or and not", () => {
    const error = errorOf({
      or: [
        { field: "done", op: "eq", value: true },
        { not: { field: "colour", op: "eq", value: "red" } },
      ],
    });
    expect(error).toMatchObject({
      code: "unknownField",
      path: "/or/1/not",
      key: "field",
    });
  });

  test("a boolean field takes only eq", () => {
    for (const field of ["done", "recurring"]) {
      expect(errorOf({ field, op: "neq", value: true }).code).toBe(
        "operatorNotAllowed",
      );
    }
  });

  test("an operator that does not exist at all", () => {
    expect(errorOf({ field: "priority", op: "like", value: 1 })).toMatchObject({
      code: "unknownOperator",
      path: "",
      key: "op",
    });
  });

  test("includeChildren on any field other than project", () => {
    expect(
      errorOf({ field: "status", op: "eq", value: "1", includeChildren: true }),
    ).toMatchObject({ code: "unknownKey", key: "includeChildren" });
    expect(
      errorOf({
        field: "project",
        op: "eq",
        value: "1",
        includeChildren: "yes",
      }),
    ).toMatchObject({ code: "invalidValue", key: "includeChildren" });
  });

  test("unknown keys on a condition or a logical node", () => {
    expect(
      errorOf({ field: "done", op: "eq", value: true, extra: 1 }),
    ).toMatchObject({ code: "unknownKey", key: "extra" });
    expect(errorOf({ and: [], limit: 3 })).toMatchObject({
      code: "unknownKey",
      key: "limit",
    });
  });

  test("a node that is not exactly one of and, or, not or a condition", () => {
    for (const node of [
      null,
      3,
      "done",
      [],
      {},
      { and: [], or: [] },
      { and: {} },
      { op: "eq", value: true },
    ]) {
      const error = errorOf({ and: [node] });
      expect(`${JSON.stringify(node)}: ${error.path}`).toBe(
        `${JSON.stringify(node)}: /and/0`,
      );
    }
    expect(errorOf(null).path).toBe("");
    expect(errorOf({ and: [{ not: [] }] }).path).toBe("/and/0/not");
  });

  test("values of the wrong type or shape for the operator", () => {
    const cases: [unknown, string][] = [
      [{ field: "done", op: "eq", value: "false" }, "a boolean"],
      [{ field: "done", op: "eq" }, "missing value"],
      [{ field: "priority", op: "eq", value: 6 }, "out of range"],
      [{ field: "priority", op: "eq", value: 1.5 }, "not an integer"],
      [{ field: "priority", op: "between", value: [1] }, "one bound"],
      [{ field: "priority", op: "between", value: [1, 2, 3] }, "three bounds"],
      [{ field: "priority", op: "in", value: [] }, "empty list"],
      [{ field: "priority", op: "in", value: 3 }, "in without a list"],
      [{ field: "priority", op: "eq", value: [3] }, "eq with a list"],
      [{ field: "dueAt", op: "empty", value: "today" }, "empty with a value"],
      [{ field: "dueAt", op: "lt", value: "someday" }, "not a date"],
      [
        { field: "dueAt", op: "lt", value: "constructor" },
        "an inherited Object.prototype member, not a relative date",
      ],
      [{ field: "dueAt", op: "lt", value: "2026-09-23T10:00" }, "no offset"],
      [{ field: "status", op: "eq", value: "me" }, "me on a non-user field"],
      [{ field: "project", op: "eq", value: "abc" }, "not an id"],
      [{ field: "project", op: "eq", value: 0 }, "id zero"],
      [
        { field: "project", op: "eq", value: "9999999999999999999" },
        "id past the bigint ceiling",
      ],
      [{ field: "statusCategory", op: "eq", value: "done" }, "enum case"],
      [{ field: "creatorKind", op: "eq", value: "BOT" }, "enum value"],
      [{ field: "text", op: "contains", value: "   " }, "blank text"],
      [
        { field: "text", op: "contains", value: "x".repeat(201) },
        "text too long",
      ],
      [{ field: "externalId", op: "eq", value: "" }, "empty externalId"],
    ];
    for (const [node, label] of cases) {
      const error = errorOf({ and: [node] });
      expect(`${label}: ${error.code} ${error.path} ${error.key}`).toBe(
        `${label}: invalidValue /and/0 value`,
      );
    }
  });

  test("an invalid item inside a list or a range is named by its position", () => {
    expect(
      errorOf({ field: "label", op: "in", value: ["1", "x"] }).message,
    ).toContain("item 1");
    expect(
      errorOf({ field: "dueAt", op: "between", value: ["today", "someday"] })
        .message,
    ).toContain("bound 1");
  });

  test(`a list longer than ${FILTER_MAX_LIST} items`, () => {
    const value = Array.from({ length: FILTER_MAX_LIST + 1 }, (_, i) =>
      String(i + 1),
    );
    expect(errorOf({ field: "label", op: "in", value }).code).toBe(
      "invalidValue",
    );
    accepted({ field: "label", op: "in", value: value.slice(1) });
  });

  test(`nesting deeper than ${FILTER_MAX_DEPTH} levels`, () => {
    let node: unknown = { field: "done", op: "eq", value: false };
    for (let i = 1; i < FILTER_MAX_DEPTH; i++) node = { not: node };
    accepted(node);
    const error = errorOf({ not: node });
    expect(error.code).toBe("tooDeep");
    expect(error.path).toBe(`${"/not".repeat(FILTER_MAX_DEPTH)}`);
  });

  test(`more than ${FILTER_MAX_NODES} nodes in total`, () => {
    const leaf = { field: "done", op: "eq", value: false };
    accepted({ and: Array.from({ length: FILTER_MAX_NODES - 1 }, () => leaf) });
    const error = errorOf({
      and: Array.from({ length: FILTER_MAX_NODES }, () => leaf),
    });
    expect(error.code).toBe("tooManyNodes");
    expect(error.path).toBe(`/and/${FILTER_MAX_NODES - 1}`);
  });

  test("a hostile depth is refused before it can exhaust the stack", () => {
    let node: unknown = { field: "done", op: "eq", value: false };
    for (let i = 0; i < 100_000; i++) node = { not: node };
    expect(errorOf(node).code).toBe("tooDeep");
  });
});

describe("resolveFilterDates", () => {
  const saoPaulo = {
    timeZone: "America/Sao_Paulo",
    now: Temporal.Instant.from("2026-09-23T22:00:00-03:00"),
  };

  test("relative expressions and the ISO interval they stand for select the same instants", () => {
    const relative = resolveFilterDates(
      accepted({
        field: "dueAt",
        op: "between",
        value: ["startOfWeek", "endOfWeek"],
      }),
      saoPaulo,
    );
    const explicit = resolveFilterDates(
      accepted({
        field: "dueAt",
        op: "between",
        value: ["2026-09-21T00:00:00-03:00", "2026-09-27T23:59:59.999-03:00"],
      }),
      saoPaulo,
    );
    expect(relative.filter).toEqual(explicit.filter);
    expect(relative.resolved).toEqual({
      startOfWeek: "2026-09-21T00:00:00-03:00",
      endOfWeek: "2026-09-27T23:59:59.999-03:00",
    });
    expect(explicit.resolved).toEqual({});
  });

  test("every date in the tree is resolved, keyed by the expression as written", () => {
    const { filter, resolved } = resolveFilterDates(
      accepted({
        and: [
          { field: "dueAt", op: "lt", value: "hoje+1d" },
          {
            not: {
              or: [
                { field: "startAt", op: "gte", value: "2026-10-01" },
                { field: "createdAt", op: "lt", value: "hoje+1d" },
              ],
            },
          },
          { field: "priority", op: "gte", value: 3 },
          { field: "assignee", op: "eq", value: "me" },
        ],
      }),
      saoPaulo,
    );
    expect(resolved).toEqual({
      "hoje+1d": "2026-09-24T00:00:00-03:00",
      "2026-10-01": "2026-10-01T00:00:00-03:00",
    });
    expect(filter).toEqual({
      and: [
        {
          field: "dueAt",
          op: "lt",
          value: new Date("2026-09-24T03:00:00.000Z"),
        },
        {
          not: {
            or: [
              {
                field: "startAt",
                op: "gte",
                value: new Date("2026-10-01T03:00:00.000Z"),
              },
              {
                field: "createdAt",
                op: "lt",
                value: new Date("2026-09-24T03:00:00.000Z"),
              },
            ],
          },
        },
        { field: "priority", op: "gte", value: 3 },
        { field: "assignee", op: "eq", value: "me" },
      ],
    });
  });

  test("the same filter resolves to other instants in another time zone", () => {
    const filter = accepted({ field: "dueAt", op: "lt", value: "today" });
    const utc = resolveFilterDates(filter, { ...saoPaulo, timeZone: "UTC" });
    expect(utc.resolved).toEqual({ today: "2026-09-24T00:00:00+00:00" });
    expect(utc.filter).toEqual({
      field: "dueAt",
      op: "lt",
      value: new Date("2026-09-24T00:00:00.000Z"),
    });
  });

  test("presence operators carry no value to resolve", () => {
    const { filter, resolved } = resolveFilterDates(UNDATED, saoPaulo);
    expect(filter).toEqual(UNDATED);
    expect(resolved).toEqual({});
  });
});

// NOTE: The route bodies accept any JSON for `filter` and `validateFilter` does the checking (it is
// what can name the invalid node), so this schema is documentation. These tests keep the document
// from promising a grammar the validator does not implement.
describe("FilterNodeSchema, the grammar published in the OpenAPI document", () => {
  const withId = { ...FilterNodeSchema, $id: FILTER_NODE_REF };
  const check = (value: unknown) => Value.Check(withId, [withId], value);

  test("refers to itself through the component it is published as", () => {
    const json = JSON.stringify(FilterNodeSchema);
    expect(json).toContain(`"$ref":"${FILTER_NODE_REF}"`);
    expect(json).not.toContain('"$id"');
  });

  test("describes one condition variant per field, with exactly the operators the validator takes", () => {
    const variants = (FilterNodeSchema.anyOf as Record<string, unknown>[])
      .map((variant) => variant.properties as Record<string, unknown>)
      .filter((props) => props.field);
    const described = Object.fromEntries(
      variants.map((props) => {
        const field = (props.field as { const: string }).const;
        // NOTE: TypeBox collapses a one-member union into the member itself.
        const op = props.op as { const?: string; anyOf?: { const: string }[] };
        return [field, op.anyOf?.map((option) => option.const) ?? [op.const]];
      }),
    );
    expect(described).toEqual(
      Object.fromEntries(
        Object.entries(FILTER_FIELDS).map(([field, spec]) => [
          field,
          [...spec.ops],
        ]),
      ),
    );
  });

  test("accepts what the validator accepts", () => {
    for (const filter of [
      UNDATED,
      { field: "dueAt", op: "between", value: ["startOfWeek", "endOfWeek"] },
      { field: "project", op: "eq", value: "3", includeChildren: true },
      { field: "text", op: "contains", value: "relatório" },
      { field: "dueAt", op: "empty", value: null },
    ]) {
      expect(validateFilter(filter).ok).toBe(true);
      expect(check(filter)).toBe(true);
    }
  });

  test("refuses the shapes it can express that the validator refuses", () => {
    for (const filter of [
      { field: "dueAt", op: "contains", value: "x" },
      { field: "colour", op: "eq", value: "red" },
      { field: "done", op: "eq", value: true, extra: 1 },
      { field: "status", op: "eq", value: "1", includeChildren: true },
      { and: [], or: [] },
      { field: "priority", op: "eq", value: 9 },
    ]) {
      expect(validateFilter(filter).ok).toBe(false);
      expect(check(filter)).toBe(false);
    }
  });
});

describe("validateSort and parseSortParam", () => {
  test("the body form takes { field, dir } with dir defaulting to asc", () => {
    expect(
      validateSort([{ field: "dueAt" }, { field: "priority", dir: "desc" }]),
    ).toEqual({
      ok: true,
      sort: [
        { field: "dueAt", dir: "asc" },
        { field: "priority", dir: "desc" },
      ],
    });
    expect(validateSort([])).toEqual({ ok: true, sort: [] });
  });

  test("an unknown field, a repeated one, a bad dir or an extra key point at the item", () => {
    expect(validateSort([{ field: "description" }])).toMatchObject({
      ok: false,
      error: { code: "invalidSort", path: "/0/field" },
    });
    expect(
      validateSort([{ field: "dueAt" }, { field: "dueAt", dir: "desc" }]),
    ).toMatchObject({ ok: false, error: { path: "/1/field" } });
    expect(validateSort([{ field: "dueAt", dir: "up" }])).toMatchObject({
      ok: false,
      error: { path: "/0/dir" },
    });
    expect(validateSort([{ field: "dueAt", nulls: "first" }])).toMatchObject({
      ok: false,
      error: { path: "/0/nulls" },
    });
    expect(validateSort([3])).toMatchObject({
      ok: false,
      error: { path: "/0" },
    });
    expect(validateSort("dueAt")).toMatchObject({
      ok: false,
      error: { path: "" },
    });
  });

  test("the query-string form reads a comma list with - for descending, field:dir, or the JSON list", () => {
    const expected = {
      ok: true as const,
      sort: [
        { field: "priority" as const, dir: "desc" as const },
        { field: "dueAt" as const, dir: "asc" as const },
      ],
    };
    expect(parseSortParam("-priority,dueAt")).toEqual(expected);
    expect(parseSortParam("priority:desc, +dueAt")).toEqual(expected);
    expect(
      parseSortParam('[{"field":"priority","dir":"desc"},{"field":"dueAt"}]'),
    ).toEqual(expected);
    expect(parseSortParam("")).toEqual({ ok: true, sort: [] });
  });

  test("the query-string form points at the item by its position in the list", () => {
    for (const [raw, path] of [
      ["-dueAt,colour", "/1"],
      ["dueAt,-dueAt", "/1"],
      ["-dueAt:asc", "/0"],
      ["due at", "/0"],
      ["[nope", ""],
    ] as const) {
      const result = parseSortParam(raw);
      expect(`${raw}: ${result.ok ? "ok" : result.error.path}`).toBe(
        `${raw}: ${path}`,
      );
    }
  });

  test("the published schema lists the same fields", () => {
    const item = TaskSortSchema.items as unknown as {
      properties: { field: { anyOf: { const: string }[] } };
    };
    expect(item.properties.field.anyOf.map((option) => option.const)).toEqual([
      ...SORT_FIELDS,
    ]);
  });
});
