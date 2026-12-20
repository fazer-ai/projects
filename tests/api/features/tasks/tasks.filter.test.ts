import { beforeEach, describe, expect, test } from "bun:test";
import {
  mockProjectFindMany,
  mockQueryRaw,
  mockTaskGroupBy,
  resetPrismaMocks,
  setupPrismaMock,
} from "@/tests/utils/prisma-mock";

await setupPrismaMock();

const {
  compileFilter,
  compileSort,
  textQuery,
  FilterTooBroadError,
  LOOKUP_LIMIT,
} = await import("@/api/features/tasks/tasks/tasks.filter");
const { openTaskWhere, closedTaskWhere, listedTaskWhere, taskVisibleWhere } =
  await import("@/api/features/tasks/tasks/tasks.service");
const { recurringWhere } = await import(
  "@/api/features/tasks/recurrence/recurrence.rules"
);
const prisma = (await import("@/api/lib/prisma")).default;

// NOTE: `me` resolves to whose eyes the caller sees through (`visibleAs`): the person, or an
// agent's owner. The actor is a different id here on purpose, so a filter that read it is caught.
const viewer = { userId: 70n, visibleAs: 7n, isAdmin: false, orgId: 1n };
const ctx = {
  viewer,
  timeZone: "America/Sao_Paulo",
  now: Temporal.Instant.from("2026-09-23T22:00:00-03:00"),
};

// NOTE: The compiled filter sits next to the visibility, always: `{ AND: [visible, filter] }`. The
// visibility of a list leaves out a merged task (`listedTaskWhere`, fazer-ai/projects#1241).
async function compiled(filter: unknown) {
  const { where } = await compileFilter(filter as never, ctx);
  const parts = (where as { AND: unknown[] }).AND;
  expect(parts[0]).toEqual(listedTaskWhere(viewer));
  return parts[1];
}

beforeEach(() => {
  resetPrismaMocks();
});

describe("compileFilter", () => {
  test("without a filter it is the visibility alone", async () => {
    expect((await compileFilter(undefined, ctx)).where).toEqual(
      listedTaskWhere(viewer),
    );
  });

  test("done is the tasks service's own definition of open and closed", async () => {
    expect(await compiled({ field: "done", op: "eq", value: false })).toEqual(
      openTaskWhere(),
    );
    expect(await compiled({ field: "done", op: "eq", value: true })).toEqual(
      closedTaskWhere(),
    );
  });

  test("a comparison on a nullable date says not null, so its negation includes the tasks without one", async () => {
    // NOTE: no whole-day task in another zone, so a date condition is the plain range.
    mockTaskGroupBy.mockResolvedValue([]);
    const today = new Date("2026-09-23T03:00:00.000Z");
    expect(
      await compiled({ field: "dueAt", op: "lt", value: "today" }),
    ).toEqual({
      dueAt: { not: null, lt: today },
    });
    expect(
      await compiled({ not: { field: "dueAt", op: "lt", value: "today" } }),
    ).toEqual({ NOT: { dueAt: { not: null, lt: today } } });
    expect(
      await compiled({ field: "dueAt", op: "neq", value: "today" }),
    ).toEqual({ NOT: { dueAt: { not: null, equals: today } } });
    expect(
      await compiled({
        field: "startAt",
        op: "between",
        value: ["startOfWeek", "endOfWeek"],
      }),
    ).toEqual({
      startAt: {
        not: null,
        gte: new Date("2026-09-21T03:00:00.000Z"),
        lte: new Date("2026-09-28T02:59:59.999Z"),
      },
    });
    expect(await compiled({ field: "doneAt", op: "empty" })).toEqual({
      doneAt: null,
    });
  });

  test("me is the caller, and a set operator becomes some, none, in or NOT in", async () => {
    expect(
      await compiled({ field: "assignee", op: "eq", value: "me" }),
    ).toEqual({ assignees: { some: { userId: { in: [7n] } } } });
    expect(
      await compiled({ field: "assignee", op: "nin", value: ["me", "9"] }),
    ).toEqual({ NOT: { assignees: { some: { userId: { in: [7n, 9n] } } } } });
    expect(await compiled({ field: "assignee", op: "empty" })).toEqual({
      assignees: { none: {} },
    });
    expect(await compiled({ field: "label", op: "notEmpty" })).toEqual({
      labels: { some: {} },
    });
    expect(
      await compiled({ field: "mentions", op: "eq", value: "me" }),
    ).toEqual({ mentionUserIds: { hasSome: [7n] } });
    // NOTE: on the creator side `me` takes in the caller's agents too (fazer-ai/projects#80); a
    // list without `me` stays a plain `in`.
    expect(
      await compiled({ field: "creator", op: "neq", value: "me" }),
    ).toEqual({
      NOT: {
        OR: [{ createdById: { in: [7n] } }, { createdBy: { ownerId: 7n } }],
      },
    });
    expect(
      await compiled({ field: "creator", op: "in", value: ["9"] }),
    ).toEqual({ createdById: { in: [9n] } });
    expect(
      await compiled({ field: "statusCategory", op: "in", value: ["TODO"] }),
    ).toEqual({ status: { category: { in: ["TODO"] } } });
    expect(
      await compiled({ field: "externalId", op: "eq", value: "vk:1" }),
    ).toEqual({ externalId: { in: ["vk:1"], not: null } });
    expect(
      await compiled({ field: "priority", op: "between", value: [2, 4] }),
    ).toEqual({ priority: { gte: 2, lte: 4 } });
    expect(
      await compiled({ field: "createdAt", op: "gte", value: "2026-09-01" }),
    ).toEqual({ createdAt: { gte: new Date("2026-09-01T03:00:00.000Z") } });
  });

  test("recurring compiles through recurringWhere, like done through openTaskWhere/closedTaskWhere", async () => {
    expect(
      await compiled({ field: "recurring", op: "eq", value: true }),
    ).toEqual(recurringWhere(true));
    expect(
      await compiled({ field: "recurring", op: "eq", value: false }),
    ).toEqual(recurringWhere(false));
    expect(
      await compiled({ not: { field: "recurring", op: "eq", value: false } }),
    ).toEqual({ NOT: recurringWhere(false) });
  });

  // NOTE: Prisma treats an empty `where` object and an empty `AND`/`OR` array as "no constraint",
  // not as true/false, and drops them even nested under `NOT`. An `and`/`or` node with no children
  // (0 items, which the grammar allows) used to compile straight to `{ AND: [] }`/`{ OR: [] }` and
  // hit exactly that: negated, it matched everything instead of nothing.
  test("an empty and/or node is a real predicate, not an empty one Prisma would drop", async () => {
    expect(await compiled({ and: [] })).toEqual({ NOT: { id: { in: [] } } });
    expect(await compiled({ or: [] })).toEqual({ id: { in: [] } });
    expect(await compiled({ not: { and: [] } })).toEqual({
      NOT: { NOT: { id: { in: [] } } },
    });
    expect(await compiled({ not: { or: [] } })).toEqual({
      NOT: { id: { in: [] } },
    });
  });

  test("a lookup matching too many visible tasks is a named error, not a crashed query", async () => {
    mockProjectFindMany.mockResolvedValueOnce([{ id: 1n }] as never);
    const tooMany = Array.from({ length: 20_001 }, (_, i) => ({
      id: BigInt(i + 1),
    }));
    mockQueryRaw
      .mockResolvedValueOnce([{ lexeme: "e" }] as never)
      .mockResolvedValueOnce(tooMany as never);
    await expect(
      compileFilter(
        { field: "text", op: "contains", value: "e" } as never,
        ctx,
      ),
    ).rejects.toThrow(FilterTooBroadError);
  });

  // NOTE: The lookup limits how many matches count toward "too broad" by visible task, not by every
  // task the query matches: an invisible surplus must not 422, and the 422 it does not raise must
  // not hint that the surplus exists.
  test("a text query that matches many invisible tasks is not too broad for a caller who sees few", async () => {
    mockProjectFindMany.mockResolvedValueOnce([{ id: 1n }] as never);
    mockQueryRaw
      .mockResolvedValueOnce([{ lexeme: "e" }] as never)
      .mockResolvedValueOnce([{ id: 3n }] as never);
    expect(
      await compiled({ field: "text", op: "contains", value: "e" }),
    ).toEqual({ id: { in: [3n] } });
    const call = mockQueryRaw.mock.calls[1];
    const [visibleIds, query, limit] = call?.slice(1) ?? [];
    expect(visibleIds).toEqual([1n]);
    expect(query).toMatchObject({
      sql: "to_tsquery('simple', ?)",
      values: ["'e':*"],
    });
    expect(limit).toBe(LOOKUP_LIMIT + 1);
  });

  test("includeChildren expands only the roots the caller can see", async () => {
    // NOTE: Root "2" is requested but not in this list, so it must not reach the recursive query.
    mockProjectFindMany.mockResolvedValueOnce([
      { id: 1n },
      { id: 4n },
    ] as never);
    // NOTE: the numbers the filter names, to their ids in the organization (S4b), first.
    mockQueryRaw.mockResolvedValueOnce([
      { id: 1n, number: 1n },
      { id: 2n, number: 2n },
    ] as never);
    mockQueryRaw.mockResolvedValueOnce([
      { root: 1n, id: 1n },
      { root: 1n, id: 4n },
    ] as never);
    expect(
      await compiled({
        field: "project",
        op: "in",
        value: ["1", "2"],
        includeChildren: true,
      }),
    ).toEqual({ projectId: { in: [1n, 4n] } });
    const call = mockQueryRaw.mock.calls[1];
    expect(call?.slice(1)).toEqual([[1n], [1n, 4n]]);
  });

  test("text is the ids the full-text query matched", async () => {
    mockProjectFindMany.mockResolvedValueOnce([
      { id: 1n },
      { id: 2n },
    ] as never);
    mockQueryRaw
      .mockResolvedValueOnce([
        { lexeme: "relatorio" },
        { lexeme: "mensal" },
      ] as never)
      .mockResolvedValueOnce([{ id: 3n }, { id: 8n }] as never);
    expect(
      await compiled({
        field: "text",
        op: "contains",
        value: "relatório mensal",
      }),
    ).toEqual({ id: { in: [3n, 8n] } });
    const call = mockQueryRaw.mock.calls[1];
    const [visibleIds, query, limit] = call?.slice(1) ?? [];
    expect(visibleIds).toEqual([1n, 2n]);
    expect(query).toMatchObject({
      sql: "to_tsquery('simple', ?) && to_tsquery('simple', ?)",
      values: ["'relatorio':*", "'mensal':*"],
    });
    expect(limit).toBe(LOOKUP_LIMIT + 1);
  });

  // NOTE: A lookup is cached once per distinct text/root, but the compiled tree can reference it
  // more than once; each reference is its own `in` clause with its own copy of the parameters, so
  // the budget is spent once per reference, not once per lookup.
  test("the same lookup referenced twice spends the parameter budget twice", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: 1n }] as never);
    const many = Array.from({ length: 12_000 }, (_, i) => ({
      id: BigInt(i + 1),
    }));
    mockQueryRaw
      .mockResolvedValueOnce([{ lexeme: "e" }] as never)
      .mockResolvedValueOnce(many as never);
    await expect(
      compileFilter(
        {
          or: [
            { field: "text", op: "contains", value: "e" },
            { field: "text", op: "contains", value: "e" },
          ],
        } as never,
        ctx,
      ),
    ).rejects.toThrow(FilterTooBroadError);
  });

  test("two different lookups each under the limit can still be too broad combined", async () => {
    mockProjectFindMany.mockResolvedValue([{ id: 1n }] as never);
    const idsOf = (n: number, offset: number) =>
      Array.from({ length: n }, (_, i) => ({ id: BigInt(offset + i + 1) }));
    mockQueryRaw
      .mockResolvedValueOnce([{ lexeme: "e" }] as never)
      .mockResolvedValueOnce(idsOf(12_000, 0) as never)
      .mockResolvedValueOnce([{ lexeme: "a" }] as never)
      .mockResolvedValueOnce(idsOf(12_000, 12_000) as never);
    await expect(
      compileFilter(
        {
          or: [
            { field: "text", op: "contains", value: "e" },
            { field: "text", op: "contains", value: "a" },
          ],
        } as never,
        ctx,
      ),
    ).rejects.toThrow(FilterTooBroadError);
  });

  // NOTE: fazer-ai/projects#231. A date condition is one branch per zone holding whole-day tasks.
  // Over 40 zones a `between` binds its 2 operands for the caller, the 40 names of the caller's
  // `notIn`, and 40 times its zone's name plus its own 2 operands: 162 parameters. 123 of them fit
  // the budget (19,926), 150 do not (24,300): a named 422, never Prisma's P2029.
  test("every zone branch of a date condition spends the parameter budget", async () => {
    const zones = Intl.supportedValuesOf("timeZone")
      .filter((zone) => zone !== ctx.timeZone)
      .slice(0, 40)
      .map((timezone) => ({ timezone }));
    mockTaskGroupBy.mockResolvedValue(zones as never);
    const between = {
      field: "dueAt",
      op: "between",
      value: ["today", "tomorrow"],
    };
    const many = (n: number) =>
      ({ or: Array.from({ length: n }, () => between) }) as never;
    await compileFilter(many(123), ctx);
    await expect(compileFilter(many(150), ctx)).rejects.toThrow(
      FilterTooBroadError,
    );
  });

  // NOTE: fazer-ai/projects#231 (Codex r2 on #360). The zones are those of the caller's VISIBLE
  // whole-day tasks, grouped by zone in the database, read once per transaction and caller.
  test("the zones of whole-day tasks are the caller's visible ones, grouped, read once per transaction and caller", async () => {
    mockTaskGroupBy.mockResolvedValue([{ timezone: "Asia/Tokyo" }] as never);
    const tx = { ...prisma } as never;
    const due = { field: "dueAt", op: "lt", value: "today" };
    await compileFilter(due as never, ctx, tx);
    await compileFilter({ not: due } as never, ctx, tx);
    expect(mockTaskGroupBy).toHaveBeenCalledTimes(1);
    expect(mockTaskGroupBy.mock.calls[0]?.[0]).toEqual({
      by: ["timezone"],
      where: {
        AND: [
          taskVisibleWhere(viewer),
          { allDay: true, timezone: { not: "America/Sao_Paulo" } },
          { OR: [{ dueAt: { not: null } }, { startAt: { not: null } }] },
        ],
      },
      orderBy: { timezone: "asc" },
    });
    await compileFilter(due as never, { ...ctx, timeZone: "UTC" }, tx);
    expect(mockTaskGroupBy).toHaveBeenCalledTimes(2);
    const other = { userId: 80n, visibleAs: 8n, isAdmin: false, orgId: 1n };
    await compileFilter(due as never, { ...ctx, viewer: other }, tx);
    expect(mockTaskGroupBy).toHaveBeenCalledTimes(3);
    const third = mockTaskGroupBy.mock.calls[2]?.[0] as
      | { where: { AND: unknown[] } }
      | undefined;
    expect(third?.where.AND[0]).toEqual(taskVisibleWhere(other));
    await compileFilter(
      due as never,
      { ...ctx, viewer: { ...viewer, isAdmin: true } },
      tx,
    );
    expect(mockTaskGroupBy).toHaveBeenCalledTimes(4);
    await compileFilter(
      due as never,
      { ...ctx, viewer: { ...viewer, visibleAs: 9n } },
      tx,
    );
    expect(mockTaskGroupBy).toHaveBeenCalledTimes(5);
    await compileFilter(due as never, ctx);
    expect(mockTaskGroupBy).toHaveBeenCalledTimes(6);
  });

  // NOTE: A direct list operand needs no lookup to blow the budget: `FILTER_MAX_LIST` (200) bounds
  // one condition's own list, not how many such conditions a filter can have (`FILTER_MAX_NODES`
  // allows up to 200), so many conditions of 200 direct ids each add up the same way a lookup would.
  test("many direct list operands, none individually large, can still be too broad combined", async () => {
    const value = Array.from({ length: 200 }, (_, i) => String(i + 1));
    const many = Array.from({ length: 101 }, () => ({
      field: "project",
      op: "nin",
      value,
    }));
    // NOTE: exactly the budget is still allowed: 100 lists of 200.
    await compileFilter({ or: many.slice(1) } as never, ctx);
    await expect(compileFilter({ or: many } as never, ctx)).rejects.toThrow(
      FilterTooBroadError,
    );
  });
});

// NOTE: Round-8 review finding: three straight rounds (5, 6, 7) each caught `textQuery`'s own
// hand-written JS tokenizer getting one more edge of Postgres's `simple` parser wrong (a compound
// word torn apart, an operator character deleted instead of split on, a URI scheme left in as an
// unmatchable term), the class being having a second tokenizer at all. `textQuery` now has none of
// its own: it asks Postgres for the input's OWN lexemes (`tsvectorLexemes`, mocked here as the
// `$queryRaw` call these tests set up) and only assembles the `to_tsquery` calls around them, so
// what these unit tests own is that assembly, not the tokenization itself (real tokenization,
// including every case the three prior rounds and round 8 found, is covered end to end against a
// real Postgres in `integration-tests/tasks.filter.test.ts`).
describe("textQuery", () => {
  test("every lexeme is a required prefix, quoted for tsquery's own grammar", async () => {
    mockQueryRaw.mockResolvedValueOnce([
      { lexeme: "relatorio" },
      { lexeme: "mensal" },
    ] as never);
    await expect(textQuery("Relatório Mensal", prisma)).resolves.toMatchObject({
      sql: "to_tsquery('simple', ?) && to_tsquery('simple', ?)",
      values: ["'relatorio':*", "'mensal':*"],
    });
  });

  test("no lexeme at all is no query", async () => {
    mockQueryRaw.mockResolvedValueOnce([] as never);
    await expect(textQuery("!!! &&&", prisma)).resolves.toBeNull();
  });

  // NOTE: quoting a lexeme as a tsquery string literal is defensive, not load-bearing for anything
  // `to_tsvector` produces today (a lexeme never contains `'` or `\`, confirmed with ts_debug), but
  // it is what keeps a stray one from closing the literal early or escaping the character after it
  // if a future `simple`-adjacent config ever did produce one, per `quoteTsqueryLexeme`'s own note.
  test("a lexeme containing a quote or backslash is escaped, not left to tsquery's grammar", async () => {
    mockQueryRaw.mockResolvedValueOnce([
      { lexeme: "o'brien" },
      { lexeme: "a\\b" },
    ] as never);
    await expect(textQuery("anything", prisma)).resolves.toMatchObject({
      sql: "to_tsquery('simple', ?) && to_tsquery('simple', ?)",
      values: ["'o''brien':*", "'a\\\\b':*"],
    });
  });

  test("the raw text is what gets tokenized, unmodified", async () => {
    mockQueryRaw.mockResolvedValueOnce([{ lexeme: "x" }] as never);
    await textQuery("AT&T (https://x.com) C:\\Projetos", prisma);
    const call = mockQueryRaw.mock.calls[0];
    expect(call?.slice(1)).toEqual(["AT&T (https://x.com) C:\\Projetos"]);
  });
});

describe("compileSort", () => {
  test("defaults to the manual order, with the id breaking ties", () => {
    expect(compileSort(undefined)).toEqual([
      { sortOrder: "asc" },
      { id: "asc" },
    ]);
  });

  test("dates put the tasks without one last in both directions", () => {
    expect(
      compileSort([
        { field: "dueAt", dir: "desc" },
        { field: "priority", dir: "desc" },
      ]),
    ).toEqual([
      { dueAt: { sort: "desc", nulls: "last" } },
      { priority: "desc" },
      { id: "asc" },
    ]);
  });
});
