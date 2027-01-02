import { Prisma, type UserKind } from "@/../generated/prisma/client";
import {
  type ActivityEntityType,
  type ActorVia,
  activityData,
  type RecordActivityInput,
} from "@/api/features/core/activity/activity.data";
import {
  AVATAR_SELECT,
  avatarUrlOf,
  type OwnerSource,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import type { Principal } from "@/api/lib/auth";
import { NumberLookup } from "@/api/lib/entity-numbers";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: One table serves three readers: the audit trail, the `changes since` feed an agent polls,
// and the outbox the fase-2 dispatcher drains (`dispatchedAt IS NULL`). That is why it is written
// inside the transaction of the mutation it describes and never after it.

export type {
  ActivityEntityType,
  ActorVia,
  RecordActivityInput,
} from "@/api/features/core/activity/activity.data";

// NOTE: A reader that polls has to be able to store what it got and come back with it. 500 is the
// ceiling because a page carries `before`/`after` documents, not just ids.
export const CHANGES_DEFAULT_LIMIT = 100;
export const CHANGES_MAX_LIMIT = 500;

// NOTE: THE reason this feed is trustworthy. `bigserial` hands out ids before the transaction
// commits, so a transaction that commits later can carry an id SMALLER than one already committed:
// a reader that took the bigger id as its cursor would skip the smaller row forever, with nothing
// to notice it by. The exact guarantee: a row is never skipped as long as its transaction commits
// within this window after WRITING it. `created_at` is `clock_timestamp()` at the insert (not
// `now()`, the transaction's start, which would let a row written late in a long transaction
// surface the instant it committed), and every producer records the activity as its last
// statement, so the interval the window has to cover is the commit itself. Two seconds is the
// number the issue fixes; it bounds how long a write waits to be observable, not how long it takes.
export const CHANGES_VISIBILITY_DELAY_MS = 2000;

// NOTE: The narrow slice of the client this needs, declared structurally SO THAT THE SINGLETON DOES
// NOT FIT BY ACCIDENT in spirit: callers pass the `tx` they are already inside. Prisma's own
// transaction client satisfies this shape, and so does a plain object in a unit test.
export interface ActivityWriteClient {
  activity: {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    // NOTE: the real Prisma `createMany` is generic over its input
    // (`SelectSubset<T, ActivityCreateManyArgs>`); a concrete structural type here does not unify
    // with that generic (measured: `data: unknown` and `data: Record<string, unknown>[]` both
    // fail), so this stays as permissive as `recordActivities`' own callers, which build the real
    // `ActivityCreateManyInput[]` shape via `activityData` and are typed there instead.
    // biome-ignore lint/suspicious/noExplicitAny: see the note above.
    createMany(args: { data: any[] }): Promise<unknown>;
  };
}

export async function recordActivity(
  tx: ActivityWriteClient,
  input: RecordActivityInput,
): Promise<void> {
  const held = heldActivities.get(tx);
  if (held) {
    held.push(activityData(input));
    return;
  }
  await tx.activity.create({ data: activityData(input) });
}

// NOTE: One INSERT for a whole batch of activities, not `recordActivity` in a loop. The timing
// guarantee above only covers the interval between writing an activity and the COMMIT that follows
// it; a caller that records dozens or hundreds of rows one at a time before its own commit (a
// membership PATCH touching many users, a merge re-parenting many children) holds the FIRST one
// uncommitted for the whole loop, which at a few milliseconds per round trip can exceed
// `CHANGES_VISIBILITY_DELAY_MS` long before the transaction is done. Batching collapses that gap to
// one round trip regardless of how many rows it carries.
export async function recordActivities(
  tx: ActivityWriteClient,
  inputs: readonly RecordActivityInput[],
): Promise<void> {
  if (inputs.length === 0) return;
  const held = heldActivities.get(tx);
  if (held) {
    held.push(...inputs.map(activityData));
    return;
  }
  await tx.activity.createMany({ data: inputs.map(activityData) });
}

// NOTE: The activities recorded inside `run`, held back and inserted in one batch, in the order they
// were recorded, once `run` returns. For a write whose last steps may WAIT on a lock after its own
// activities (the tasks service re-planning reminders under the task's status row, which a status
// recategorization can hold for longer than `CHANGES_VISIBILITY_DELAY_MS`): recorded inside `run`,
// the activity's id would be handed out before the wait, and a later write's activity could commit
// past it and move a reader's cursor beyond it for good (Codex r18 on fazer-ai/projects#92). Each
// row's data, the actor key included, is taken when it is recorded. Nested inside another hold on
// the same transaction, the outer one inserts them.
const heldActivities = new WeakMap<
  ActivityWriteClient,
  Record<string, unknown>[]
>();

export async function activitiesLast<T>(
  tx: ActivityWriteClient,
  run: () => Promise<T>,
): Promise<T> {
  if (heldActivities.has(tx)) return run();
  const held: Record<string, unknown>[] = [];
  heldActivities.set(tx, held);
  let result: T;
  try {
    result = await run();
  } finally {
    heldActivities.delete(tx);
  }
  if (held.length > 0) await tx.activity.createMany({ data: held });
  return result;
}

// NOTE: Prisma distinguishes "no value" from the JSON literal `null`, and an absent `before` is the
// former. `undefined` leaves the column NULL; passing `null` through would store the literal.

export interface ActivityRow {
  id: bigint;
  orgId: bigint;
  entityType: ActivityEntityType;
  entityId: bigint;
  entityNumber: bigint | null;
  actorId: bigint | null;
  actorVia: ActorVia;
  actorKeyId: bigint | null;
  actorOAuthClientId: bigint | null;
  action: string;
  before: unknown;
  after: unknown;
  meta: unknown;
  createdAt: Date;
  actor:
    | (OwnerSource & {
        id: bigint;
        handle: string;
        name: string | null;
        kind: UserKind;
        googlePictureUrl: string | null;
        photoId: string | null;
      })
    | null;
}

export const ACTIVITY_SELECT = {
  id: true,
  orgId: true,
  entityType: true,
  entityId: true,
  entityNumber: true,
  actorId: true,
  actorVia: true,
  actorKeyId: true,
  actorOAuthClientId: true,
  action: true,
  before: true,
  after: true,
  meta: true,
  createdAt: true,
  // NOTE: fazer-ai/projects#337. With the name and the picture, and an agent's owner, so the
  // Activity tab draws the actor's avatar as comments do.
  actor: { select: { id: true, handle: true, name: true, ...AVATAR_SELECT } },
} as const;

export interface ChangesPage {
  data: ReturnType<typeof serializeActivity>[];
  nextCursor: string;
}

// NOTE: What a given reader may see in the feed, per entity type (fazer-ai/projects#22). The modules
// that own visibility (a private project lives in `tasks`) cannot be imported from `core`, so each
// registers a PREDICATE: a boolean SQL expression over the activity row, which the feed calls `a`
// (`a.entity_id` is the entity's id), true when this reader may see activities on that entity. The
// feed ANDs one clause per registered type into the query that pages, so PostgreSQL decides
// visibility row by row in the same statement and no id ever travels to this process: the
// parameters a poll sends depend on the reader and the registered types, never on how much of the
// history is hidden. A predicate must never be NULL (the feed wraps each one in `COALESCE(..., false)`
// anyway, so a NULL hides rather than leaks). A type with no predicate is visible to every reader.
// Keyed by entity type so a module evaluated again (`bun --hot`) replaces its predicate instead of
// stacking a second one.
export type VisibleEntityPredicate = (viewer: Principal) => Prisma.Sql;

const visibleEntityPredicates = new Map<
  ActivityEntityType,
  VisibleEntityPredicate
>();

export function registerVisibleEntities(
  entityType: ActivityEntityType,
  predicate: VisibleEntityPredicate,
): () => void {
  visibleEntityPredicates.set(entityType, predicate);
  return () => {
    if (visibleEntityPredicates.get(entityType) === predicate) {
      visibleEntityPredicates.delete(entityType);
    }
  };
}

// NOTE: Who may still get a row about an entity they can no longer see (fazer-ai/projects#204): a
// predicate over the activity row, like the ones above, true when this reader saw the entity before
// the write the row records (a project's `meta.audienceBefore`). Such a reader gets the row only as
// an invalidation: `listChanges` marks it `redacted` and the answer carries its ids and action, never
// `before`, `after`, `meta` or the actor, since the write may have put into the entity exactly what
// it was hidden to protect. A reader the visibility predicate already admits gets the full row.
const formerViewerPredicates = new Map<
  ActivityEntityType,
  VisibleEntityPredicate
>();

export function registerFormerViewers(
  entityType: ActivityEntityType,
  predicate: VisibleEntityPredicate,
): () => void {
  formerViewerPredicates.set(entityType, predicate);
  return () => {
    if (formerViewerPredicates.get(entityType) === predicate) {
      formerViewerPredicates.delete(entityType);
    }
  };
}

// NOTE: What a reader may see INSIDE a row they see (fazer-ai/projects#264): a write on a project
// names other projects in its payload (the parent it was created under or moved between, the one a
// merge took it from or into, the ancestor whose change reached it), and the reader may see the
// project the row is about without seeing those. A module that owns the entity registers a filter
// that gets this reader's full rows of that type, in page order, and hands them back with every
// such id the reader cannot see replaced by null. Rows the feed already reduced to an invalidation
// carry no payload and are not passed. Keyed by entity type for the same `bun --hot` reason as above.
export type ActivityPayloadFilter = (
  viewer: Principal,
  rows: ReturnType<typeof serializeActivity>[],
) => Promise<ReturnType<typeof serializeActivity>[]>;

const payloadFilters = new Map<ActivityEntityType, ActivityPayloadFilter>();

export function registerPayloadFilter(
  entityType: ActivityEntityType,
  filter: ActivityPayloadFilter,
): () => void {
  payloadFilters.set(entityType, filter);
  return () => {
    if (payloadFilters.get(entityType) === filter) {
      payloadFilters.delete(entityType);
    }
  };
}

async function filterPayloads(
  viewer: Principal,
  rows: ReturnType<typeof serializeActivity>[],
): Promise<ReturnType<typeof serializeActivity>[]> {
  const out = [...rows];
  for (const [type, filter] of payloadFilters) {
    const at = out.flatMap((row, index) =>
      row.entityType === type && !row.redacted ? [index] : [],
    );
    if (at.length === 0) continue;
    const filtered = await filter(
      viewer,
      at.map((index) => out[index] as ReturnType<typeof serializeActivity>),
    );
    at.forEach((index, n) => {
      const row = filtered[n];
      if (row) out[index] = row;
    });
  }
  return out;
}

function formerViewerClause(viewer: Principal): Prisma.Sql {
  const clauses = [...formerViewerPredicates].map(
    ([type, predicate]) =>
      Prisma.sql`(a.entity_type = ${type}::"EntityType" AND COALESCE((${predicate(viewer)}), false))`,
  );
  return clauses.length === 0
    ? Prisma.sql`false`
    : Prisma.join(clauses, " OR ");
}

function visibleClause(viewer: Principal): Prisma.Sql {
  const clauses = [...visibleEntityPredicates].map(
    ([type, predicate]) =>
      Prisma.sql`(a.entity_type <> ${type}::"EntityType" OR COALESCE((${predicate(viewer)}), false))`,
  );
  return clauses.length === 0
    ? Prisma.sql`true`
    : Prisma.join(clauses, " AND ");
}

interface PageIds {
  page: bigint[];
  // NOTE: the ids of the page this reader gets only as an invalidation (see `registerFormerViewers`).
  redacted: bigint[];
  highWater: bigint | null;
}

// NOTE: One statement: the ids of the first `limit` rows past `since`, under the cutoff, that the
// reader may see (in full, or only as a former viewer, which `redacted` lists: both verdicts are
// worked out in the same scan; `scope` is inlined by PostgreSQL, so it reads no column the
// predicates do not name), with no cap on how many hidden rows PostgreSQL walks past to find them, so `limit`
// is exact and a page is short only at the end of the feed. And the feed's high-water mark under the
// cutoff across every type, which an empty page moves the cursor to (see `listChanges`). Only ids:
// `before`, `after` and `meta` can each hold tens of thousands of characters, so the payload is read
// again for the page alone (`hydratePage`).
async function visiblePageIds(params: {
  since: bigint;
  limit: number;
  entityType?: ActivityEntityType;
  viewer: Principal;
  cutoff: Date;
}): Promise<PageIds> {
  const byType = params.entityType
    ? Prisma.sql`AND a.entity_type = ${params.entityType}::"EntityType"`
    : Prisma.empty;
  const [row] = await prisma.$queryRaw<
    Array<{ page: bigint[]; redacted: bigint[]; high_water: bigint | null }>
  >(Prisma.sql`
    WITH scope AS (
      SELECT a.* FROM activities a
      WHERE a.id > ${params.since} AND a.created_at < ${params.cutoff} ${byType}
        AND (a.org_id = ${params.viewer.orgId}
          OR (a.entity_type = 'USER' AND a.org_id IS NULL))
    )
    SELECT
      COALESCE(page.ids, '{}') AS page,
      COALESCE(page.redacted, '{}') AS redacted,
      high.id AS high_water
    FROM (
      SELECT
        array_agg(visible.id ORDER BY visible.id) AS ids,
        array_agg(visible.id ORDER BY visible.id) FILTER (WHERE NOT visible.full) AS redacted
      FROM (
        SELECT a.id, a.full FROM (
          SELECT a.id,
            COALESCE((${visibleClause(params.viewer)}), false) AS full,
            COALESCE((${formerViewerClause(params.viewer)}), false) AS former
          FROM scope a
        ) a
        WHERE a.full OR a.former
        ORDER BY a.id
        LIMIT ${params.limit}
      ) visible
    ) page
    LEFT JOIN (
      SELECT h.id FROM activities h
      WHERE h.id > ${params.since} AND h.created_at < ${params.cutoff}
      ORDER BY h.id DESC
      LIMIT 1
    ) high ON true
  `);
  return {
    page: row?.page ?? [],
    redacted: row?.redacted ?? [],
    highWater: row?.high_water ?? null,
  };
}

// NOTE: Hydrates only the ids of the page, bounded by `params.limit` (<= `CHANGES_MAX_LIMIT`).
// Re-sorted by id ascending because `findMany({ where: { id: { in } } })` does not promise to
// return rows in the order the ids were given.
async function hydratePage(ids: readonly bigint[]): Promise<ActivityRow[]> {
  if (ids.length === 0) return [];
  const rows = (await prisma.activity.findMany({
    where: { id: { in: [...ids] } },
    orderBy: { id: "asc" },
    select: ACTIVITY_SELECT,
  })) as unknown as ActivityRow[];
  return rows;
}

// NOTE: fazer-ai/projects#684. One activity as the feed answers it to this reader, redacted for a former
// viewer, or null when it would leave it out. No visibility window: the caller names a row it read
// after its commit.
export async function readChange(
  id: bigint,
  viewer: Principal,
): Promise<ActivityView | null> {
  const [seen] = await prisma.$queryRaw<Array<{ full: boolean }>>(Prisma.sql`
    SELECT COALESCE((${visibleClause(viewer)}), false) AS "full"
    FROM activities a
    WHERE a.id = ${id} AND a.org_id = ${viewer.orgId}
      AND (COALESCE((${visibleClause(viewer)}), false)
        OR COALESCE((${formerViewerClause(viewer)}), false))
  `);
  if (!seen) return null;
  const rows = await hydratePage([id]);
  const [view] = await activitiesOnWire(
    prisma,
    rows,
    await filterPayloads(
      viewer,
      rows.map(seen.full ? serializeActivity : serializeInvalidation),
    ),
  );
  return view ?? null;
}

export async function listChanges(params: {
  since: bigint;
  limit: number;
  entityType?: ActivityEntityType;
  // NOTE: Who is reading. The feed answers what THIS reader may see: an activity on a project they
  // cannot open is left out, in the same query that pages, so `limit` counts visible rows.
  viewer: Principal;
}): Promise<ChangesPage> {
  // NOTE: The window is measured against the DATABASE's clock, not this process's. `created_at` is
  // written by PostgreSQL (`DEFAULT CURRENT_TIMESTAMP`), so comparing it to `Date.now()` puts the
  // skew between the two clocks exactly on the boundary the window exists to protect: a database
  // running behind would make rows visible EARLY, which is the failure the delay is for, and one
  // running ahead would hold them longer than intended. Measured as a real flake here, with the app
  // on the host and PostgreSQL in Docker. The extra round trip buys the comparison its meaning.
  const cutoff = await visibilityCutoff();
  const ids = await visiblePageIds({ ...params, cutoff });
  const page = await hydratePage(ids.page);
  const redacted = new Set(ids.redacted);

  return {
    data: await activitiesOnWire(
      prisma,
      page,
      await filterPayloads(
        params.viewer,
        page.map((row) =>
          redacted.has(row.id)
            ? serializeInvalidation(row)
            : serializeActivity(row),
        ),
      ),
    ),
    // NOTE: The last id of the PAGE when it has one: rows visible-but-not-returned (beyond
    // `limit`) are left for the next call, so this never skips one. An empty page has examined
    // every row past `since` under the cutoff, so it moves to the feed's high-water mark under the
    // cutoff across EVERY type (or echoes `since` when nothing is new). Not the last row of the
    // filtered type: with `entityType` every one of those was hidden, and handing out its id told a
    // reader filtering by USER when somebody else touched a key (issue #19). The high-water mark is
    // the same number whether the filtered type had hidden rows or none, and safe to store for the
    // same reason a page's last id is (same `since`, same cutoff).
    nextCursor: changesCursor(ids.page, ids.highWater, params.since).toString(),
  };
}

// NOTE: from the ids the page SELECTED, never the rows that came back from hydrating them: a purge
// (fazer-ai/projects#387) that commits between the two reads removes rows from the page, and an
// emptied page would otherwise move the cursor to the high-water mark, skipping every visible row
// past the requested `limit` for good (Codex r9 on #431). A selected id that was purged is gone, so
// moving past it loses nothing.
export function changesCursor(
  selected: readonly bigint[],
  highWater: bigint | null,
  since: bigint,
): bigint {
  if (selected.length > 0) {
    return selected.reduce((max, id) => (id > max ? id : max));
  }
  return highWater ?? since;
}

export async function visibilityCutoff(): Promise<Date> {
  const [row] = await prisma.$queryRaw<Array<{ cutoff: Date }>>`
    SELECT now() - make_interval(secs => ${CHANGES_VISIBILITY_DELAY_MS / 1000}::float8) AS cutoff
  `;
  if (!row?.cutoff) {
    throw new Error("could not read the database clock for the changes window");
  }
  return row.cutoff;
}

// NOTE: A row for a reader admitted only as a former viewer (see `registerFormerViewers`): which
// entity, which action and when, so a client drops what it cached, and nothing the write carried.
// The actor is left out too: who hid the project is not something its former readers keep seeing.
function serializeInvalidation(row: ActivityRow) {
  return {
    ...serializeActivity(row),
    actor: null,
    keyId: null,
    oauthClientId: null,
    before: null,
    after: null,
    meta: null,
    redacted: true,
  };
}

export function serializeActivity(row: ActivityRow) {
  return {
    id: row.id.toString(),
    at: row.createdAt.toISOString(),
    actor: row.actor
      ? {
          id: row.actor.id.toString(),
          handle: row.actor.handle,
          name: row.actor.name,
          kind: row.actor.kind,
          avatarUrl: avatarUrlOf(row.actor),
          owner: ownerOf(row.actor),
        }
      : null,
    via: row.actorVia,
    // NOTE: The API key the actor used, when it used one (fazer-ai/projects#80).
    keyId: row.actorKeyId?.toString() ?? null,
    // NOTE: The OAuth client the actor wrote through, when it reached MCP with an OAuth token
    // (fazer-ai/projects#190).
    oauthClientId: row.actorOAuthClientId?.toString() ?? null,
    action: row.action,
    entityType: row.entityType,
    // NOTE: Every id crosses the wire as a string. JSON has no bigint (`JSON.stringify` throws on
    // one) and a number would silently lose digits past 2^53.
    entityId: row.entityId.toString(),
    before: row.before ?? null,
    after: row.after ?? null,
    meta: answeredMeta(row.meta),
    // NOTE: true only on a row a former viewer gets as an invalidation (`serializeInvalidation`).
    redacted: false,
  };
}

// NOTE: `meta.audienceBefore` (who could see a project before a write that changed it,
// fazer-ai/projects#204) is routing for the feed, read by the PROJECT predicate in the query, not
// part of what happened; it lists people a reader may have no business knowing about, so it stays
// in the row and out of the answer.
// NOTE: fazer-ai/projects#1241 and #1317. `meta.mergeManifest` is what a `task.merged` written by a
// version before `task_merges` keeps for its undo (every row it moved, internal ids, the target's
// description before it), and such a version still writes it during a rolling update: bookkeeping,
// never part of the answer, which carries `meta.moved`, the counts.
function answeredMeta(meta: unknown): unknown {
  if (meta === null || meta === undefined) return null;
  if (typeof meta !== "object" || Array.isArray(meta)) return meta;
  if (!("audienceBefore" in meta) && !("mergeManifest" in meta)) return meta;
  const {
    audienceBefore: _,
    mergeManifest: __,
    ...rest
  } = meta as Record<string, unknown>;
  return Object.keys(rest).length > 0 ? rest : null;
}

// NOTE: S4b (docs/organizations.md, section 4.2): the last step of every answer of activities. A
// task or a project is named on the wire by its number in the organization, and the rows keep the
// internal ids, which the feed's own filters read (`filterPayloads`, `namedProjectFilter`), so the
// conversion runs after them. The entity is the row's `entity_number`, written with it, so a purged
// task still has one; ids inside the JSON are looked up, and one whose row is gone reads as null.
// Only the keys that name a task or a project, by the action that wrote them: `meta.parentId` of a
// comment is a comment.
type ActivityView = ReturnType<typeof serializeActivity>;

const PROJECT_KEYS_OF_PROJECT = [
  "parentId",
  "mergedIntoId",
  "mergedFromId",
  "causedBy",
  "intoId",
  "reindexedBy",
  "retargetedFrom",
] as const;
const PROJECT_KEYS_OF_TASK = ["projectId", "mergedFromId"] as const;
// NOTE: fazer-ai/projects#1241. The tasks a merge names: where the source went (`mergedIntoId`,
// `intoId`), on the task that absorbed it, the source (`sourceId`), and on a redirect sent on by a
// later merge, the task it pointed at before (`retargetedFrom`).
const TASK_KEYS_OF_TASK = [
  "mergedIntoId",
  "intoId",
  "sourceId",
  "retargetedFrom",
] as const;

interface NamedKeys {
  project: readonly string[];
  task: readonly string[];
  taskLists: readonly string[];
}

const NONE: NamedKeys = { project: [], task: [], taskLists: [] };

function namedKeys(action: string): NamedKeys {
  if (action.startsWith("task.")) {
    return {
      project: PROJECT_KEYS_OF_TASK,
      task: TASK_KEYS_OF_TASK,
      taskLists: ["ids"],
    };
  }
  if (action.startsWith("project.")) {
    return { project: PROJECT_KEYS_OF_PROJECT, task: [], taskLists: [] };
  }
  if (action.startsWith("link.")) {
    return { project: [], task: ["fromId", "toId"], taskLists: [] };
  }
  return NONE;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export async function activitiesOnWire(
  db: TransactionClient,
  rows: readonly ActivityRow[],
  views: readonly ActivityView[],
): Promise<ActivityView[]> {
  const byId = new Map(rows.map((row) => [row.id.toString(), row]));
  const lookup = new NumberLookup();
  for (const view of views) {
    const row = byId.get(view.id);
    if (
      row &&
      row.entityNumber === null &&
      (row.entityType === "TASK" || row.entityType === "PROJECT")
    ) {
      lookup.want(row.entityType === "TASK" ? "task" : "project", row.entityId);
    }
    const keys = namedKeys(view.action);
    for (const part of [view.before, view.after, view.meta]) {
      const object = objectOf(part);
      if (!object) continue;
      for (const key of keys.project)
        lookup.want("project", stringOf(object[key]));
      for (const key of keys.task) lookup.want("task", stringOf(object[key]));
      for (const key of keys.taskLists) {
        const list = object[key];
        if (Array.isArray(list))
          for (const id of list) lookup.want("task", stringOf(id));
      }
    }
  }
  await lookup.resolve(db);
  return views.map((view) => {
    const row = byId.get(view.id);
    const keys = namedKeys(view.action);
    const convert = (part: unknown): unknown => {
      const object = objectOf(part);
      if (!object) return part;
      const out = { ...object };
      for (const key of keys.project) {
        if (key in out && out[key] !== null)
          out[key] = lookup.wire("project", stringOf(out[key]));
      }
      for (const key of keys.task) {
        if (key in out && out[key] !== null)
          out[key] = lookup.wire("task", stringOf(out[key]));
      }
      for (const key of keys.taskLists) {
        const list = out[key];
        if (Array.isArray(list)) {
          out[key] = list.map((id) => lookup.wire("task", stringOf(id)));
        }
      }
      return out;
    };
    return {
      ...view,
      entityId: entityOnWire(view, row, lookup),
      before: convert(view.before) as ActivityView["before"],
      after: convert(view.after) as ActivityView["after"],
      meta: convert(view.meta) as ActivityView["meta"],
    };
  });
}

function entityOnWire(
  view: ActivityView,
  row: ActivityRow | undefined,
  lookup: NumberLookup,
): string {
  if (!row || (row.entityType !== "TASK" && row.entityType !== "PROJECT")) {
    return view.entityId;
  }
  if (row.entityNumber !== null) return row.entityNumber.toString();
  const looked = lookup.wire(
    row.entityType === "TASK" ? "task" : "project",
    row.entityId,
  );
  if (looked !== null) return looked;
  // NOTE: a purge recorded by the release before S4a carries no number and its row is gone; it can
  // only be organization 1's, whose numbers are its ids.
  return row.orgId === 1n ? row.entityId.toString() : "";
}

function stringOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint")
    return String(value);
  return null;
}
