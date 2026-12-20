import {
  Prisma,
  type StatusCategory,
  type UserKind,
} from "@/../generated/prisma/client";
import {
  type ProjectViewer,
  visibleWhere,
} from "@/api/features/tasks/projects/projects.service";
import { recurringWhere } from "@/api/features/tasks/recurrence/recurrence.rules";
import {
  inReviewWhere,
  reviewPartyWhere,
} from "@/api/features/tasks/reviews/reviews.rules";
import {
  closedTaskWhere,
  isOpenTask,
  listedTaskWhere,
  openTaskWhere,
  taskVisibleWhere,
} from "@/api/features/tasks/tasks/tasks.service";
import { idsOfNumbers, NO_SUCH_ID } from "@/api/lib/entity-numbers";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { allDayBound } from "@/shared/dates";
import {
  type FilterNode,
  type FilterScalar,
  type ResolvedFilterCondition,
  type ResolvedFilterNode,
  resolveFilterDates,
  type SortSpec,
} from "@/shared/filter-dsl";
import { addressIsOf } from "@/shared/references";
import { taskInSearch } from "@/shared/task-search";
import {
  type DueGroup,
  dueGroupFilter,
  inProgressFilter,
  myTasksFilter,
  overdueFilter,
  todayBucketFilter,
  todayFilter,
  todayTotalFilter,
  UPCOMING_DEFAULT_DAYS,
  upcomingFilter,
} from "@/shared/view-filters";

// The one compiler from the filter DSL (`src/shared/filter-dsl.ts`) to a Prisma `where`. The
// search, the three views, their counters and saved views all go through `compileFilter`, and the
// views ARE filters of the DSL (`src/shared/view-filters.ts`), so a list, its counter and a search
// with the same filter can never disagree. Two definitions are reused rather than restated: the
// project's `visibleWhere` (through `taskVisibleWhere`, applied to every filter) and the tasks'
// `openTaskWhere` (what `done` means).

type Db = TransactionClient | typeof prisma;

// NOTE: Who asks, in which zone and at which instant: `me`, the calendar of `today`, and the
// projects that exist at all for this caller.
export interface FilterContext {
  viewer: ProjectViewer;
  timeZone: string;
  now: Temporal.Instant;
}

export interface CompiledFilter {
  where: Prisma.TaskWhereInput;
  resolved: Record<string, string>;
  // NOTE: fazer-ai/projects#450. The tasks a `text` condition named by id, which a search lists ahead
  // of the rest when they match the whole filter.
  pinned: bigint[];
}

// NOTE: What a condition needs from the database before it can be written as a `where`: the
// descendants of a project (`includeChildren`) and the tasks a full-text query matches. Both are
// looked up once per filter, before the synchronous compile.
interface Lookups {
  // NOTE: a filter names projects by number, their id on the wire (S4b): each one's id in the
  // viewer's organization, `NO_SUCH_ID` for a number nobody there has.
  projects: Map<bigint, bigint>;
  descendants: Map<bigint, bigint[]>;
  textMatches: Map<string, bigint[]>;
  pinned: Set<bigint>;
  days: DayReading;
}

// NOTE: fazer-ai/projects#231. What a condition on `dueAt`/`startAt` needs to read a whole day as
// the day its author picked (`taskDay` in `src/shared/task-day.ts`): the caller's zone, which the
// bounds were resolved in, and every other zone a whole-day task is in, looked up only when the
// filter has such a condition.
interface DayReading {
  timeZone: string;
  otherZones: string[];
}

// NOTE: A lookup feeding Prisma's `in` binds one query parameter per id, and Postgres (through this
// driver) rejects a statement past roughly 32K total parameters (measured: 30_000 ids succeed,
// 32_767 fail with P2029). 20_000 leaves headroom for whatever else shares the query and is still
// far more matches than a filtered list or its counter will ever page through.
export const LOOKUP_LIMIT = 20_000;

export class FilterTooBroadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FilterTooBroadError";
  }
}

// NOTE: `LOOKUP_LIMIT` alone bounds one query, not the filter: a lookup is cached once per distinct
// text/root (`Lookups`) but the compiled tree can reference it more than once (an `or` of the same
// condition twice, say), and each reference becomes its OWN `in` clause with its own copy of the
// parameters. Worse, a condition needs no lookup at all to do this: every list operand is its own
// `in`/`hasSome` clause too, and `FILTER_MAX_LIST` (200) only bounds ONE of them, not a filter with
// many (`FILTER_MAX_NODES` allows up to 200 nodes, so 199 conditions of 200 direct ids each is a
// valid filter and ~40,000 parameters). `Budget` is spent at compile time, once per condition
// compiled, direct operands and lookup results alike, so the total across the whole filter is what
// stays under the limit, not any single clause.
interface Budget {
  remaining: number;
}

function spend(ids: readonly unknown[], budget: Budget): void {
  charge(ids.length, budget);
}

function charge(count: number, budget: Budget): void {
  if (count > budget.remaining) {
    throw new FilterTooBroadError(
      `the filter's conditions add up to more than ${LOOKUP_LIMIT} matched or listed tasks; narrow it`,
    );
  }
  budget.remaining -= count;
}

export async function compileFilter(
  filter: FilterNode | undefined,
  ctx: FilterContext,
  db: Db = prisma,
): Promise<CompiledFilter> {
  // NOTE: fazer-ai/projects#1241. A merged task is in no view, search or count.
  const visible = listedTaskWhere(ctx.viewer);
  if (!filter) return { where: visible, resolved: {}, pinned: [] };
  const { filter: dated, resolved } = resolveFilterDates(filter, {
    timeZone: ctx.timeZone,
    now: ctx.now,
  });
  const lookups = await lookup(dated, ctx, db);
  const budget: Budget = { remaining: LOOKUP_LIMIT };
  return {
    where: {
      AND: [visible, compileNode(dated, ctx.viewer.visibleAs, lookups, budget)],
    },
    resolved,
    pinned: [...lookups.pinned],
  };
}

function conditionsOf(node: ResolvedFilterNode): ResolvedFilterCondition[] {
  if ("and" in node) return node.and.flatMap(conditionsOf);
  if ("or" in node) return node.or.flatMap(conditionsOf);
  if ("not" in node) return conditionsOf(node.not);
  return [node];
}

function asList(value: ResolvedFilterCondition["value"]): FilterScalar[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]) as FilterScalar[];
}

async function lookup(
  filter: ResolvedFilterNode,
  ctx: FilterContext,
  db: Db,
): Promise<Lookups> {
  const { viewer } = ctx;
  const named = new Set<bigint>();
  const rooted = new Set<bigint>();
  const texts = new Set<string>();
  let dated = false;
  for (const condition of conditionsOf(filter)) {
    if (condition.field === "project") {
      for (const number of asList(condition.value)) {
        named.add(BigInt(number));
        if (condition.includeChildren) rooted.add(BigInt(number));
      }
    }
    if (condition.field === "text") texts.add(String(condition.value));
    if (DAY_FIELDS.has(condition.field)) dated = true;
  }
  const textMatches = new Map<string, bigint[]>();
  const pinned = new Set<bigint>();
  for (const text of texts) {
    const { ids, byId } = await matchText(text, viewer, db);
    textMatches.set(text, ids);
    if (byId !== null) pinned.add(byId);
  }
  const numbers = [...named];
  const resolved = await idsOfNumbers("project", viewer.orgId, numbers, db);
  const projects = new Map(
    numbers.map((number, index) => [number, resolved[index] as bigint]),
  );
  const roots = [...rooted].map((number) => projects.get(number) as bigint);
  return {
    projects,
    descendants: await descendantsOf(roots, viewer, db),
    textMatches,
    pinned,
    days: {
      timeZone: ctx.timeZone,
      otherZones: dated ? await allDayZones(ctx, db) : [],
    },
  };
}

// NOTE: The zones of the whole-day tasks the caller can see, other than the caller's own. A handful
// in practice (the zones of the people who wrote them), so each gets its own branch of the
// condition. Only VISIBLE tasks (`taskVisibleWhere`, the same visibility every filter ANDs in, which
// also leaves the trash out): a zone that only someone else's private task is in would otherwise
// change the caller's query and its parameter budget, a refusal that says something about tasks
// they cannot see. Grouped by zone in the database (`GROUP BY`), so the answer is as long as the
// zones, never as long as the tasks. Read once per transaction and caller: the counters compile ten
// filters in one snapshot, and they all branch on the same zones.
const ZONES_BY_TRANSACTION = new WeakMap<
  object,
  Map<string, Promise<string[]>>
>();

function allDayZones(ctx: FilterContext, db: Db): Promise<string[]> {
  if (db === prisma) return readAllDayZones(ctx, db);
  let byCaller = ZONES_BY_TRANSACTION.get(db);
  if (!byCaller) {
    byCaller = new Map();
    ZONES_BY_TRANSACTION.set(db, byCaller);
  }
  const { userId, visibleAs, isAdmin } = ctx.viewer;
  const key = `${userId}|${visibleAs}|${isAdmin}|${ctx.timeZone}`;
  let zones = byCaller.get(key);
  if (!zones) {
    zones = readAllDayZones(ctx, db);
    byCaller.set(key, zones);
  }
  return zones;
}

async function readAllDayZones(ctx: FilterContext, db: Db): Promise<string[]> {
  const rows = await db.task.groupBy({
    by: ["timezone"],
    where: {
      AND: [
        taskVisibleWhere(ctx.viewer),
        { allDay: true, timezone: { not: ctx.timeZone } },
        { OR: [{ dueAt: { not: null } }, { startAt: { not: null } }] },
      ],
    },
    orderBy: { timezone: "asc" },
  });
  return rows.map((row) => row.timezone);
}

// NOTE: Every project under each root, the root included. A root the caller cannot see is treated
// as a project that does not exist and brings nothing in, not even a public child of it: asking
// for someone else's private project answers an empty page, never a hint of what hangs below it.
// The recursive walk itself follows the tree as stored, INCLUDING through an invisible node (a
// private project can have a public child), but the outer `SELECT` narrows the returned rows to
// what the caller can currently see: applied there rather than left to `taskVisibleWhere` later,
// or the "too broad" guard below would count invisible descendants too, and both its false 422 and
// its message would say more about a tree the caller cannot see than about their own request.
async function descendantsOf(
  roots: bigint[],
  viewer: ProjectViewer,
  db: Db,
): Promise<Map<bigint, bigint[]>> {
  const map = new Map<bigint, bigint[]>(roots.map((root) => [root, []]));
  if (roots.length === 0) return map;
  // NOTE: `roots` is the union of every `includeChildren` condition's OWN operand across the whole
  // filter, so it is bounded by `FILTER_MAX_LIST` per condition but not by how many such conditions
  // a filter can have: it can be larger than a single condition's own list ever is. Checking which
  // of them are visible by intersecting with the one `visible` fetch below (a plain JS `Set`, not a
  // second `id: { in: roots } }` Prisma filter) is what keeps this step safe at that size too.
  const visible = await db.project.findMany({
    where: visibleWhere(viewer),
    select: { id: true },
  });
  const visibleIds = new Set(visible.map((row) => row.id));
  const visibleRootIds = roots.filter((id) => visibleIds.has(id));
  if (visibleRootIds.length === 0) return map;
  const rows = await db.$queryRaw<Array<{ root: bigint; id: bigint }>>`
    WITH RECURSIVE "tree" ("root", "id") AS (
      SELECT "id", "id" FROM "projects"
      WHERE "id" = ANY(${visibleRootIds}::bigint[])
      UNION
      SELECT "tree"."root", "projects"."id" FROM "projects"
      JOIN "tree" ON "projects"."parent_id" = "tree"."id"
    )
    SELECT "root", "id" FROM "tree"
    WHERE "id" = ANY(${[...visibleIds]}::bigint[])
  `;
  if (rows.length > LOOKUP_LIMIT) {
    throw new FilterTooBroadError(
      `a project filter with includeChildren matches more than ${LOOKUP_LIMIT} visible projects; narrow it`,
    );
  }
  for (const row of rows) map.get(row.root)?.push(row.id);
  return map;
}

// NOTE: Round-8 review finding, after three straight rounds (5, 6, 7) each catching another edge a
// hand-written JS tokenizer got wrong trying to imitate the `simple` parser (a compound word torn
// apart, an operator character deleted instead of split on, a URI scheme left in as a term no
// document could ever satisfy): the class of bug is having a SECOND tokenizer at all. `\` is the
// next one (Postgres's tsquery grammar treats it as an escape character, so a chunk containing one,
// `C:\Projetos\relatorio`, glues into `projetosrelatorio:*` once `\` isn't a split point either),
// and a scheme-detection regex anchored to the start of a whitespace word misses one wrapped in
// leading punctuation (`(https://x.com)`); each fix would have opened the next case the same way
// the last three did. There is no second tokenizer now: a chunk is exactly one lexeme Postgres's
// OWN `simple` parser already produced when indexing THIS text with `to_tsvector`, read back with
// `unnest`, so it is *by construction* identical to what querying the same text as a document would
// index, whatever operator or punctuation characters happen to sit around it in the raw input.
async function tsvectorLexemes(text: string, db: Db): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ lexeme: string }>>`
    SELECT "lexeme" FROM unnest(to_tsvector('simple', ${text})) AS "t"("lexeme")
  `;
  return rows.map((row) => row.lexeme);
}

// NOTE: A lexeme from `to_tsvector` never needs this to stay a single token (re-tokenizing it
// through `to_tsquery` is idempotent, verified with ts_debug), only to stay literal if a future
// `simple`-adjacent config ever produced one carrying `'` or `\`: `to_tsquery`'s quoted-string
// syntax takes everything between unescaped `'` as one literal, `''` is an escaped quote and `\\`
// an escaped backslash, so doubling both here is what keeps a stray one from closing the literal
// early or escaping the character after it.
function quoteTsqueryLexeme(lexeme: string): string {
  return `'${lexeme.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

// NOTE: Full text over the generated `search_vector` (title and description without markup, the
// `simple` configuration, see docs/data-model.md). Every lexeme of the query must be the start of a
// word in the task, so `relat` finds `relatório`. Async now: getting the query's own lexemes from
// Postgres, the same way the document's were produced, is the whole fix (see `tsvectorLexemes`).
// Each lexeme becomes its own `to_tsquery` call, ANDed with Postgres's own `&&` rather than joined
// into one string first, which would reopen exactly the injection this design avoids: a lexeme
// Postgres already tokenized cannot reintroduce `&|!()<>:` as tsquery operators, but joining raw
// strings by hand is how the three prior rounds' bugs got in.
export async function textQuery(
  text: string,
  db: Db,
): Promise<Prisma.Sql | null> {
  const lexemes = await tsvectorLexemes(text, db);
  if (lexemes.length === 0) return null;
  return Prisma.join(
    lexemes.map(
      (lexeme) =>
        Prisma.sql`to_tsquery('simple', ${`${quoteTsqueryLexeme(lexeme)}:*`})`,
    ),
    " && ",
  );
}

// NOTE: Restricted to the caller's visible projects BEFORE the "too broad" limit, not after: a
// query matching mostly other people's invisible tasks must not 422 (nor fail at all) over data the
// caller cannot see, and the count that decides the 422 must never be a hint that any of it exists.
// A single bound array parameter (`= ANY`), never Prisma's `in`, so however many projects the
// caller can see this stays one parameter, not one per project.
//
// NOTE: fazer-ai/projects#450. A text that is a task's number (`taskInSearch`, in the viewer's
// organization since S4b) also matches that task. A pasted address counts only when it is one of
// the viewer's organization (#647, S4c: its slug, or no slug in organization 1, `numberInSearch`),
// when the caller sees it and it is not in the trash, the same rule as a word: it is added to the
// words' matches, never in place of them, and answered as `byId` so a search can list it first.
async function matchText(
  text: string,
  viewer: ProjectViewer,
  db: Db,
): Promise<{ ids: bigint[]; byId: bigint | null }> {
  const query = await textQuery(text, db);
  const id = await numberInSearch(text, viewer, db);
  if (query === null && id === null) return { ids: [], byId: null };
  const visible = (
    await db.project.findMany({
      where: visibleWhere(viewer),
      select: { id: true },
    })
  ).map((row) => row.id);
  const rows =
    query === null
      ? []
      : await db.$queryRaw<Array<{ id: bigint }>>`
    SELECT "id" FROM "tasks"
    WHERE "deleted_at" IS NULL AND "merged_into_id" IS NULL
      AND "project_id" = ANY(${visible}::bigint[])
      AND "search_vector" @@ (${query})
    LIMIT ${LOOKUP_LIMIT + 1}
  `;
  if (rows.length > LOOKUP_LIMIT) {
    throw new FilterTooBroadError(
      `text "${text}" matches more than ${LOOKUP_LIMIT} visible tasks; narrow the query`,
    );
  }
  const byId =
    id === null
      ? null
      : ((
          await db.$queryRaw<Array<{ id: bigint }>>`
    SELECT "id" FROM "tasks"
    WHERE "org_id" = ${viewer.orgId} AND "number" = ${id} AND "deleted_at" IS NULL
      AND "merged_into_id" IS NULL AND "project_id" = ANY(${visible}::bigint[])
  `
        )[0]?.id ?? null);
  const ids = rows.map((row) => row.id);
  if (byId !== null && !ids.includes(byId)) ids.unshift(byId);
  return { ids, byId };
}

// NOTE: fazer-ai/projects#647 (S4c). The number a search names in the viewer's organization, or null.
// A bare `412` or `#412` is always the viewer's; an address is when `addressIsOf` says so, which
// reads the organization's slugs, current and old, only for an address that has one.
async function numberInSearch(
  text: string,
  viewer: ProjectViewer,
  db: Db,
): Promise<bigint | null> {
  const found = taskInSearch(text);
  if (found === null) return null;
  if (found.link === null) return found.number;
  const orgId = viewer.orgId.toString();
  if (found.link.slug === null)
    return addressIsOf(found.link, { id: orgId, slug: "" })
      ? found.number
      : null;
  // NOTE: only the current slug: one the organization left names nothing (fazer-ai/projects#872).
  const organization = await db.organization.findUnique({
    where: { id: viewer.orgId },
    select: { slug: true },
  });
  if (!organization) return null;
  return addressIsOf(found.link, { id: orgId, slug: organization.slug })
    ? found.number
    : null;
}

// NOTE: fazer-ai/projects#582. The `text` conditions of a filter, each once, in the order written:
// what a `relevance` sort ranks by.
export function filterTexts(filter: FilterNode | undefined): string[] {
  if (!filter) return [];
  const texts = new Set<string>();
  const walk = (node: FilterNode) => {
    if ("and" in node) node.and.forEach(walk);
    else if ("or" in node) node.or.forEach(walk);
    else if ("not" in node) walk(node.not);
    else if (node.field === "text") texts.add(String(node.value));
  };
  walk(filter);
  return [...texts];
}

const foldText = (text: string) =>
  text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

// NOTE: fazer-ai/projects#582. Every task of `where`, best match for `texts` first: a task the search
// named by its id (`pinned`), then a title that starts with one of the texts it matched (accents,
// case and runs of spaces ignored), then the sum of each text's full text rank (`ts_rank` over
// `search_vector`, where the title weighs above the description), open before closed, most
// recently updated, and the id. A total order, so pages over unchanged data never repeat or skip
// a task. A task of `where` no text matches (a `text` inside an `or`) ranks 0 and follows the
// matches in the same order. Ranked in memory over at most `LOOKUP_LIMIT` tasks, the bound every
// text lookup already has; a filter past it is refused rather than ranked by a sample.
export async function relevanceOrder(
  where: Prisma.TaskWhereInput,
  texts: readonly string[],
  pinned: readonly bigint[],
  db: Db = prisma,
): Promise<bigint[]> {
  const rows = await db.task.findMany({
    where,
    select: {
      id: true,
      title: true,
      doneAt: true,
      updatedAt: true,
      status: { select: { category: true } },
    },
    orderBy: { id: "asc" },
    take: LOOKUP_LIMIT + 1,
  });
  if (rows.length > LOOKUP_LIMIT) {
    throw new FilterTooBroadError(
      `a relevance sort ranks at most ${LOOKUP_LIMIT} tasks; narrow the filter`,
    );
  }
  const ids = rows.map((row) => row.id);
  const rank = new Map<bigint, number>();
  // NOTE: Each text with the tasks it matched: a title only counts as starting with a text the task
  // matched, so a task that entered through another branch of an `or` never climbs over a match
  // (Codex r1 on #586).
  const prefixes: Array<{ prefix: string; matched: Set<bigint> }> = [];
  for (const text of texts) {
    const query = await textQuery(text, db);
    if (query === null || ids.length === 0) continue;
    const ranked = await db.$queryRaw<Array<{ id: bigint; rank: number }>>`
      SELECT "id", ts_rank("search_vector", ${query}) AS "rank" FROM "tasks"
      WHERE "id" = ANY(${ids}::bigint[]) AND "search_vector" @@ (${query})
    `;
    for (const row of ranked) {
      rank.set(row.id, (rank.get(row.id) ?? 0) + Number(row.rank));
    }
    const prefix = foldText(text);
    if (prefix !== "") {
      prefixes.push({ prefix, matched: new Set(ranked.map((row) => row.id)) });
    }
  }
  const named = new Set(pinned);
  const keyed = rows.map((row) => {
    const title = foldText(row.title);
    return {
      id: row.id,
      named: named.has(row.id),
      prefix: prefixes.some(
        ({ prefix, matched }) =>
          matched.has(row.id) && title.startsWith(prefix),
      ),
      rank: rank.get(row.id) ?? 0,
      open: isOpenTask(row),
      updatedAt: row.updatedAt.getTime(),
    };
  });
  keyed.sort(
    (a, b) =>
      Number(b.named) - Number(a.named) ||
      Number(b.prefix) - Number(a.prefix) ||
      b.rank - a.rank ||
      Number(b.open) - Number(a.open) ||
      b.updatedAt - a.updatedAt ||
      (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
  return keyed.map((row) => row.id);
}

// NOTE: `{}` and `[]` are not booleans to Prisma: it treats an empty `where` object and an empty
// `AND`/`OR` array as "no constraint" rather than as true/false, dropping them silently even when
// nested under `NOT` (measured: `{ NOT: { and: [] } }` matches every task, not none). An empty
// `and`/`or` node (0 children, which the grammar allows) and a "recurring" leaf were the two places
// this module handed Prisma an empty object; `MATCH_NOTHING`/`MATCH_EVERYTHING` are real, non-empty
// predicates instead, so every combinator always composes something concrete and negating or
// nesting them behaves like the boolean it is.
function compileNode(
  node: ResolvedFilterNode,
  me: bigint,
  lookups: Lookups,
  budget: Budget,
): Prisma.TaskWhereInput {
  if ("and" in node) {
    if (node.and.length === 0) return MATCH_EVERYTHING;
    return {
      AND: node.and.map((child) => compileNode(child, me, lookups, budget)),
    };
  }
  if ("or" in node) {
    if (node.or.length === 0) return MATCH_NOTHING;
    return {
      OR: node.or.map((child) => compileNode(child, me, lookups, budget)),
    };
  }
  if ("not" in node) {
    return { NOT: compileNode(node.not, me, lookups, budget) };
  }
  return compileCondition(node, me, lookups, budget);
}

const MATCH_NOTHING: Prisma.TaskWhereInput = { id: { in: [] } };
const MATCH_EVERYTHING: Prisma.TaskWhereInput = { NOT: MATCH_NOTHING };

// NOTE: `neq` and `nin` are compiled as the NOT of `eq` and `in`, and every condition on a nullable
// column says `not: null` explicitly. Together they keep each condition two-valued: in SQL
// `due_at < x` is NULL, not false, for a task with no due date, and `NOT` of NULL is still NULL, so
// `{ not: { dueAt lt today } }` would silently drop every task without a date. With the guard it is
// false, and its negation includes them, which is what "not overdue" means.
function negatable(
  op: string,
  positive: Prisma.TaskWhereInput,
): Prisma.TaskWhereInput {
  return op === "neq" || op === "nin" ? { NOT: positive } : positive;
}

function compileCondition(
  condition: ResolvedFilterCondition,
  me: bigint,
  lookups: Lookups,
  budget: Budget,
): Prisma.TaskWhereInput {
  const { field, op, value } = condition;
  const scalars = asList(value);
  // NOTE: Every condition's own operand first, direct list or not: `scalars` is what a plain
  // `in`/`nin`/`hasSome` condition binds one parameter per item of, and `FILTER_MAX_LIST` bounds
  // only this ONE condition's share. The two lookup-derived cases below (`text`,
  // `project`+`includeChildren`) spend again for what the lookup actually matched, which is what
  // ends up in their own `in` clause instead of `scalars`.
  spend(scalars, budget);
  const ids = () =>
    scalars.map((raw) => (raw === "me" ? me : BigInt(raw as string | number)));
  switch (field) {
    case "project": {
      const named = ids().map(
        (number) => lookups.projects.get(number) ?? NO_SUCH_ID,
      );
      if (!condition.includeChildren) {
        return negatable(op, { projectId: { in: named } });
      }
      const projects = named.flatMap((id) => lookups.descendants.get(id) ?? []);
      spend(projects, budget);
      return negatable(op, { projectId: { in: projects } });
    }
    case "status":
      return negatable(op, { statusId: { in: ids() } });
    case "statusCategory":
      return negatable(op, {
        status: {
          category: {
            in: scalars as StatusCategory[],
          },
        },
      });
    case "done":
      return value === true ? closedTaskWhere() : openTaskWhere();
    case "creator": {
      // NOTE: `me` on the creator side is the person AND their agents (fazer-ai/projects#80): a task
      // an agent created is its owner's, so My tasks and every "mine" view count it. `me` is
      // already the owner when the caller is an agent (`visibleAs`).
      const direct = { createdById: { in: ids() } };
      if (!scalars.includes("me")) return negatable(op, direct);
      return negatable(op, { OR: [direct, { createdBy: { ownerId: me } }] });
    }
    case "creatorKind":
      return negatable(op, {
        createdBy: { kind: { in: scalars as UserKind[] } },
      });
    case "assignee":
      if (op === "empty") return { assignees: { none: {} } };
      if (op === "notEmpty") return { assignees: { some: {} } };
      return negatable(op, { assignees: { some: { userId: { in: ids() } } } });
    case "label":
      if (op === "empty") return { labels: { none: {} } };
      if (op === "notEmpty") return { labels: { some: {} } };
      return negatable(op, { labels: { some: { labelId: { in: ids() } } } });
    case "mentions":
      if (op === "empty") return { mentionUserIds: { isEmpty: true } };
      if (op === "notEmpty") return { mentionUserIds: { isEmpty: false } };
      return negatable(op, { mentionUserIds: { hasSome: ids() } });
    case "priority":
      return compileOrdered("priority", op, scalars as number[]);
    case "dueAt":
    case "startAt":
      return compileDay(field, op, asDates(value), lookups.days, budget);
    case "doneAt":
    case "createdAt":
    case "updatedAt":
      return compileOrdered(field, op, asDates(value));
    case "externalId":
      if (op === "empty") return { externalId: null };
      if (op === "notEmpty") return { externalId: { not: null } };
      return negatable(op, {
        externalId: { in: scalars as string[], not: null },
      });
    case "text": {
      const matches = lookups.textMatches.get(String(value)) ?? [];
      spend(matches, budget);
      return { id: { in: matches } };
    }
    case "projectArchived":
      return { project: { archivedAt: value === true ? { not: null } : null } };
    case "recurring":
      return recurringWhere(value === true);
    // NOTE: fazer-ai/projects#259. Both read the OPEN request only; a task with none matches neither.
    case "reviewer":
      if (op === "empty") return inReviewWhere(false);
      if (op === "notEmpty") return inReviewWhere(true);
      return negatable(
        op,
        reviewPartyWhere("approver", ids(), scalars.includes("me") ? me : null),
      );
    case "reviewRequester":
      return negatable(
        op,
        reviewPartyWhere(
          "requestedBy",
          ids(),
          scalars.includes("me") ? me : null,
        ),
      );
  }
}

function asDates(value: ResolvedFilterCondition["value"]): Date[] {
  return (
    Array.isArray(value) ? value : value === undefined ? [] : [value]
  ).map((item) => item as Date);
}

const NULLABLE = new Set<OrderedField>(["dueAt", "startAt", "doneAt"]);

type OrderedField =
  | "priority"
  | "dueAt"
  | "startAt"
  | "doneAt"
  | "createdAt"
  | "updatedAt";

// NOTE: `between` is inclusive at both ends, which is why `endOfWeek` is the last millisecond of
// Sunday rather than Monday's midnight.
function compileOrdered<T extends number | Date>(
  field: OrderedField,
  op: string,
  values: T[],
): Prisma.TaskWhereInput {
  if (op === "empty") return { [field]: null };
  if (op === "notEmpty") return { [field]: { not: null } };
  return negatable(op, orderedCondition(field, op, values));
}

// NOTE: The condition `op` names, with `neq`/`nin` read as their positive `eq`/`in`.
function orderedCondition<T extends number | Date>(
  field: OrderedField,
  op: string,
  values: T[],
): Prisma.TaskWhereInput {
  const [first, second] = values;
  const range: Record<string, unknown> = NULLABLE.has(field)
    ? { not: null }
    : {};
  switch (op) {
    case "eq":
    case "neq":
      range.equals = first;
      break;
    case "in":
    case "nin":
      range.in = values;
      break;
    case "between":
      range.gte = first;
      range.lte = second;
      break;
    default:
      range[op] = first;
  }
  return { [field]: range };
}

const DAY_FIELDS = new Set<string>(["dueAt", "startAt"]);

// NOTE: fazer-ai/projects#231. A task's due or start date compared as the day it means: an exact
// time as the instant it is, and a whole day as the day its author picked, in the task's own zone,
// whatever the caller's. The bounds were resolved in the caller's zone, so a whole day of the
// caller's zone compares with them as an instant does (it is noon of that same day), and every
// other zone compares with them moved to the same day there (`allDayBound`). A whole-day task in a
// zone that appeared after the lookup reads as the caller's, as before.
function compileDay(
  field: "dueAt" | "startAt",
  op: string,
  values: Date[],
  days: DayReading,
  budget: Budget,
): Prisma.TaskWhereInput {
  if (op === "empty" || op === "notEmpty" || days.otherZones.length === 0) {
    return compileOrdered(field, op, values);
  }
  // NOTE: the operands were spent once, for the caller's branch; every zone binds its own copy of
  // them plus its name, and the caller's branch binds every zone's name in its `notIn`.
  const zones = days.otherZones.length;
  charge(zones + zones * (values.length + 1), budget);
  return negatable(op, {
    OR: [
      {
        AND: [
          { OR: [{ allDay: false }, { timezone: { notIn: days.otherZones } }] },
          orderedCondition(field, op, values),
        ],
      },
      ...days.otherZones.map((zone) => ({
        AND: [
          { allDay: true, timezone: zone },
          orderedCondition(
            field,
            op,
            values.map((at) => allDayBound(at, days.timeZone, zone)),
          ),
        ],
      })),
    ],
  });
}

const SORT_NULLABLE = new Set(["dueAt", "startAt"]);

export function compileSort(
  sort: readonly SortSpec[] | undefined,
): Prisma.TaskOrderByWithRelationInput[] {
  const specs: readonly SortSpec[] =
    sort && sort.length > 0 ? sort : [{ field: "sortOrder", dir: "asc" }];
  return [
    ...specs.map(
      ({ field, dir }): Prisma.TaskOrderByWithRelationInput =>
        SORT_NULLABLE.has(field)
          ? { [field]: { sort: dir, nulls: "last" } }
          : { [field]: dir },
    ),
    { id: "asc" },
  ];
}

// NOTE: The views, compiled. Each is its DSL filter from `src/shared/view-filters.ts`, so
// `POST /tasks/search` with that filter is the same query.
export const todayWhere = (ctx: FilterContext, db?: Db) =>
  compileFilter(todayFilter(), ctx, db);
export const overdueWhere = (ctx: FilterContext, db?: Db) =>
  compileFilter(overdueFilter(), ctx, db);
export const todayBucketWhere = (ctx: FilterContext, db?: Db) =>
  compileFilter(todayBucketFilter(), ctx, db);
export const todayTotalWhere = (ctx: FilterContext, db?: Db) =>
  compileFilter(todayTotalFilter(), ctx, db);
export const inProgressWhere = (ctx: FilterContext, db?: Db) =>
  compileFilter(inProgressFilter(), ctx, db);
export const upcomingWhere = (
  ctx: FilterContext,
  days = UPCOMING_DEFAULT_DAYS,
  db?: Db,
) => compileFilter(upcomingFilter(days), ctx, db);
export const myTasksWhere = (ctx: FilterContext, db?: Db) =>
  compileFilter(myTasksFilter(), ctx, db);
export const dueGroupWhere = (ctx: FilterContext, group: DueGroup, db?: Db) =>
  compileFilter(dueGroupFilter(group), ctx, db);
