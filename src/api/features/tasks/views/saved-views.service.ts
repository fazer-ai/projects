import { Prisma, type SavedViewLayout } from "@/../generated/prisma/client";
import {
  type ActorVia,
  recordActivity,
  registerVisibleEntities,
} from "@/api/features/core/activity/activity.service";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import type { ProjectViewer } from "@/api/features/tasks/projects/projects.service";
import type { FilterContext } from "@/api/features/tasks/tasks/tasks.filter";
import {
  readFilter,
  readSort,
  relevanceOf,
  type SearchPage,
  searchTasks,
} from "@/api/features/tasks/views/views.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import type { FilterNode, SortSpec } from "@/shared/filter-dsl";
import { parseId } from "@/shared/ids";
import {
  type SavedViewGrouping,
  savedViewGroupColumns,
  savedViewGroupOf,
} from "@/shared/saved-view-group";
import {
  type MissingField,
  type MissingOperand,
  missingOperands,
  namedOperands,
} from "@/shared/saved-view-missing";

// NOTE: A saved view is a named filter with its sort and presentation. Mine are mine alone: someone
// else's personal view answers 404 on every route, to an admin too, exactly like a private project.
// A shared view (`ownerId` null) is read by everyone and created, changed and deleted only with the
// admin scope. It is always read with the READER's `me` and time zone: a shared "assigned to me"
// shows each person their own tasks.

export const SLUG_PATTERN = "^[a-z0-9]+(-[a-z0-9]+)*$";
export const SLUG_MAX_LENGTH = 64;
const SLUG_RE = new RegExp(SLUG_PATTERN);

export class SavedViewNotFoundError extends Error {
  constructor() {
    super("saved view not found");
    this.name = "SavedViewNotFoundError";
  }
}

export class SavedViewForbiddenError extends Error {
  constructor() {
    super("a shared view is changed only with the admin scope");
    this.name = "SavedViewForbiddenError";
  }
}

export class SavedViewConflictError extends Error {
  constructor(readonly which: "slug" | "externalId") {
    super(`${which} is taken`);
    this.name = "SavedViewConflictError";
  }
}

export class SavedViewRuleError extends Error {
  constructor(readonly rule: "name_blank" | "slug_invalid") {
    super(`saved view rule violated: ${rule}`);
    this.name = "SavedViewRuleError";
  }
}

// NOTE: fazer-ai/projects#1049. The view came from an import with a label or a status that is nothing
// here, so it has no tasks to answer with until someone chooses: never a list nor a count, which
// would read as the whole filter's.
export class SavedViewIncompleteError extends Error {
  constructor(readonly missing: MissingOperand[]) {
    super("the saved view is incomplete");
    this.name = "SavedViewIncompleteError";
  }
}

// NOTE: The filter that would complete an imported view names a label or a status that is not this
// organization's, which would leave it empty with no mark.
export class SavedViewOperandError extends Error {
  constructor(
    readonly field: MissingField,
    readonly operandId: string,
  ) {
    super(`${field} ${operandId} is nothing here`);
    this.name = "SavedViewOperandError";
  }
}

export interface SavedViewActor {
  viewer: ProjectViewer;
  via: ActorVia;
}

export interface SavedViewDetail {
  id: string;
  ownerId: string | null;
  shared: boolean;
  name: string;
  slug: string;
  filter: FilterNode;
  // NOTE: the conditions still to be chosen here, empty for a complete view.
  missing: MissingOperand[];
  sort: SortSpec[];
  groupBy: SavedViewGrouping | null;
  layout: SavedViewLayout;
  externalId: string | null;
  createdAt: string;
  updatedAt: string;
}

const SELECT = {
  id: true,
  ownerId: true,
  name: true,
  slug: true,
  filter: true,
  sort: true,
  groupBy: true,
  groupBySubproject: true,
  layout: true,
  externalId: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.SavedViewSelect;

type Row = Prisma.SavedViewGetPayload<{ select: typeof SELECT }>;

function serialize(row: Row): SavedViewDetail {
  return {
    id: row.id.toString(),
    ownerId: row.ownerId?.toString() ?? null,
    shared: row.ownerId === null,
    name: row.name,
    slug: row.slug,
    filter: row.filter as unknown as FilterNode,
    missing: missingOperands(row.filter),
    sort: row.sort as unknown as SortSpec[],
    groupBy: savedViewGroupOf(row),
    layout: row.layout,
    externalId: row.externalId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// NOTE: A deleted view keeps its row (so `/changes` can still tell whose it was) and is gone for
// every route.
function readableWhere(viewer: ProjectViewer): Prisma.SavedViewWhereInput {
  return {
    orgId: viewer.orgId,
    deletedAt: null,
    OR: [{ ownerId: viewer.visibleAs }, { ownerId: null }],
  };
}

interface Ownership {
  ownerId: bigint | null;
  deletedAt: Date | null;
}

// NOTE: Who may CHANGE a view at all: its owner, or the shared ones with the admin scope. Deletion
// is deliberately not part of this: it is checked separately by whoever needs it, see
// `authorizeSavedViewWrite` and `assertWritable` below.
function assertOwnerOrAdmin(
  row: { ownerId: bigint | null },
  viewer: ProjectViewer,
) {
  if (row.ownerId === null) {
    if (!viewer.isAdmin) throw new SavedViewForbiddenError();
    return;
  }
  if (row.ownerId !== viewer.visibleAs) throw new SavedViewNotFoundError();
}

// NOTE: Only what a person may CHANGE right now: their own live views, and the shared ones with the
// admin scope. Used inside the write transaction, where a genuinely deleted view is still a 404.
function assertWritable(row: Ownership, viewer: ProjectViewer) {
  if (row.deletedAt !== null) throw new SavedViewNotFoundError();
  assertOwnerOrAdmin(row, viewer);
}

// NOTE: The name in lowercase ASCII words joined by hyphens: `Minhas da semana` is
// `minhas-da-semana`. A name with no letter or digit at all has no slug and must be given one.
export function slugify(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX_LENGTH)
    .replace(/-+$/, "");
}

function normalizeName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new SavedViewRuleError("name_blank");
  return name;
}

function normalizeSlug(raw: string): string {
  if (!SLUG_RE.test(raw) || raw.length > SLUG_MAX_LENGTH) {
    throw new SavedViewRuleError("slug_invalid");
  }
  return raw;
}

function conflictOf(error: unknown): SavedViewConflictError | null {
  if (
    typeof error !== "object" ||
    error === null ||
    (error as { code?: string }).code !== "P2002"
  ) {
    return null;
  }
  const detail = JSON.stringify((error as { meta?: unknown }).meta ?? "");
  return new SavedViewConflictError(
    detail.includes("external") ? "externalId" : "slug",
  );
}

// NOTE: per owner within the organization, like the index (docs/organizations.md, section 5).
async function slugTaken(
  tx: TransactionClient,
  orgId: bigint,
  ownerId: bigint | null,
  slug: string,
  exceptId?: bigint,
): Promise<boolean> {
  const row = await tx.savedView.findFirst({
    where: {
      orgId,
      ownerId,
      slug,
      deletedAt: null,
      ...(exceptId ? { NOT: { id: exceptId } } : {}),
    },
    select: { id: true },
  });
  return row !== null;
}

function inTransaction<T>(
  client: TransactionClient | undefined,
  run: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  return client ? run(client) : prisma.$transaction(run);
}

export async function listSavedViews(
  viewer: ProjectViewer,
): Promise<SavedViewDetail[]> {
  const rows = await prisma.savedView.findMany({
    where: readableWhere(viewer),
    orderBy: [
      { ownerId: { sort: "asc", nulls: "last" } },
      { name: "asc" },
      { id: "asc" },
    ],
    select: SELECT,
  });
  return rows.map(serialize);
}

export async function getSavedView(
  viewer: ProjectViewer,
  id: bigint,
  client: TransactionClient = prisma,
): Promise<SavedViewDetail> {
  const row = await client.savedView.findFirst({
    where: { AND: [{ id }, readableWhere(viewer)] },
    select: SELECT,
  });
  if (!row) throw new SavedViewNotFoundError();
  return serialize(row);
}

// NOTE: The `prepare` of every write that names a view, run BEFORE the idempotency ledger is
// consulted, a replay included (the ledger matches the person, not the key, so an admin session's
// recorded PATCH of a shared view must not replay for a key without the admin scope). Checks
// ownership and scope, not deletion, the same line `authorizeTasks` draws in tasks.service.ts: a
// replay of a DELETE finds its view already in the trash and still owes the 200 it recorded, while a
// write that is not a replay meets the deletion inside its own transaction (`assertWritable`), with
// the same 404.
export async function authorizeSavedViewWrite(
  viewer: ProjectViewer,
  id: bigint,
): Promise<void> {
  const row = await prisma.savedView.findFirst({
    where: { id, orgId: viewer.orgId },
    select: { ownerId: true },
  });
  if (!row) throw new SavedViewNotFoundError();
  assertOwnerOrAdmin(row, viewer);
}

export interface SavedViewInput {
  name: string;
  slug?: string;
  filter: FilterNode;
  sort?: SortSpec[];
  groupBy?: SavedViewGrouping | null;
  layout?: SavedViewLayout;
  shared?: boolean;
  externalId?: string | null;
}

export async function createSavedView(
  input: SavedViewInput,
  actor: SavedViewActor,
  client?: TransactionClient,
): Promise<SavedViewDetail> {
  const { viewer } = actor;
  if (input.shared && !viewer.isAdmin) throw new SavedViewForbiddenError();
  relevanceOf(input.filter, input.sort);
  const name = normalizeName(input.name);
  const slug = normalizeSlug(input.slug ?? slugify(name));
  const ownerId = input.shared ? null : viewer.visibleAs;
  return inTransaction(client, async (tx) => {
    if (await slugTaken(tx, viewer.orgId, ownerId, slug)) {
      throw new SavedViewConflictError("slug");
    }
    const data = {
      name,
      slug,
      filter: input.filter as unknown as Prisma.InputJsonValue,
      sort: (input.sort ?? []) as unknown as Prisma.InputJsonValue,
      ...savedViewGroupColumns(input.groupBy ?? null),
      layout: input.layout ?? "list",
      externalId: input.externalId ?? null,
    };
    const row = await tx.savedView
      .create({
        data: { ...data, ownerId, orgId: viewer.orgId },
        select: SELECT,
      })
      .catch((error: unknown) => {
        throw conflictOf(error) ?? error;
      });
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "SAVED_VIEW",
      entityId: row.id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "saved_view.created",
      after: activityOf({ ...data, shared: ownerId === null }),
      meta: { ownerId: ownerId?.toString() ?? null },
    });
    return serialize(row);
  });
}

// NOTE: an activity names the grouping as the API does, never the two columns it is stored in. `row`
// fills the side of a change that names only one of them.
function activityOf(
  fields: Record<string, unknown>,
  row?: Pick<Row, "groupBy" | "groupBySubproject">,
): Record<string, unknown> {
  if (!("groupBy" in fields) && !("groupBySubproject" in fields)) return fields;
  const { groupBySubproject, ...rest } = fields;
  return {
    ...rest,
    groupBy: savedViewGroupOf({
      groupBy: ("groupBy" in fields
        ? fields.groupBy
        : row?.groupBy) as Row["groupBy"],
      groupBySubproject: ("groupBySubproject" in fields
        ? groupBySubproject
        : row?.groupBySubproject) as boolean,
    }),
  };
}

// NOTE: Only what the new filter brings: an id the view already had is not this write's to refuse.
async function assertOperandsHere(
  tx: TransactionClient,
  orgId: bigint,
  before: unknown,
  after: FilterNode,
): Promise<void> {
  const had = namedOperands(before);
  const brings = namedOperands(after);
  const added = (field: MissingField) =>
    brings[field].filter((id) => !had[field].includes(id));
  const refuseUnknown = (
    field: MissingField,
    ids: string[],
    rows: Array<{ id: bigint }>,
  ) => {
    const here = new Set(rows.map((row) => row.id));
    const unknown = ids.find((id) => !here.has(parseId(id) ?? 0n));
    if (unknown !== undefined) throw new SavedViewOperandError(field, unknown);
  };
  const read = (ids: string[]) => ({
    where: {
      orgId,
      id: { in: ids.flatMap((id) => parseId(id) ?? []) },
    },
    select: { id: true },
  });
  const labels = added("label");
  refuseUnknown("label", labels, await tx.label.findMany(read(labels)));
  const statuses = added("status");
  refuseUnknown(
    "status",
    statuses,
    await tx.taskStatus.findMany(read(statuses)),
  );
}

export interface SavedViewPatch {
  name?: string;
  slug?: string;
  filter?: FilterNode;
  sort?: SortSpec[];
  groupBy?: SavedViewGrouping | null;
  layout?: SavedViewLayout;
  externalId?: string | null;
}

// NOTE: Partial: an omitted field never changes, `null` clears `groupBy` and `externalId`. A patch
// that changes nothing writes neither the row nor an activity. Whether a view is shared is fixed at
// creation.
export async function updateSavedView(
  id: bigint,
  patch: SavedViewPatch,
  actor: SavedViewActor,
  client?: TransactionClient,
): Promise<SavedViewDetail> {
  const { viewer } = actor;
  return inTransaction(client, async (tx) => {
    const row = await lockSavedView(tx, id, viewer.orgId);
    assertWritable(row, viewer);
    const next: Record<string, unknown> = {};
    if (patch.name !== undefined) next.name = normalizeName(patch.name);
    if (patch.slug !== undefined) next.slug = normalizeSlug(patch.slug);
    if (patch.filter !== undefined) next.filter = patch.filter;
    if (patch.sort !== undefined) next.sort = patch.sort;
    if (patch.groupBy !== undefined)
      Object.assign(next, savedViewGroupColumns(patch.groupBy));
    if (patch.layout !== undefined) next.layout = patch.layout;
    if (patch.externalId !== undefined) next.externalId = patch.externalId;
    const missing = missingOperands(row.filter);
    if (missing.length > 0) {
      if (patch.filter !== undefined)
        await assertOperandsHere(tx, viewer.orgId, row.filter, patch.filter);
      else if (patch.sort !== undefined)
        throw new SavedViewIncompleteError(missing);
    }
    if (patch.filter !== undefined || patch.sort !== undefined) {
      relevanceOf(
        patch.filter ?? readFilter(row.filter),
        patch.sort ?? readSort(row.sort),
      );
    }
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(next)) {
      const current = row[key as keyof Row];
      // NOTE: A deep comparison, not a string one: `jsonb` stores object keys in its own order, so
      // the same filter sent back reads differently as text.
      if (Bun.deepEquals(current, value)) continue;
      before[key] = current;
      after[key] = value;
    }
    if (Object.keys(after).length === 0) return serialize(row);
    if (
      typeof after.slug === "string" &&
      (await slugTaken(tx, actor.viewer.orgId, row.ownerId, after.slug, id))
    ) {
      throw new SavedViewConflictError("slug");
    }
    const updated = await tx.savedView
      .update({
        where: { id },
        data: after as Prisma.SavedViewUpdateInput,
        select: SELECT,
      })
      .catch((error: unknown) => {
        throw conflictOf(error) ?? error;
      });
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "SAVED_VIEW",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "saved_view.updated",
      before: activityOf(before, row),
      after: activityOf(after, updated),
      meta: { ownerId: row.ownerId?.toString() ?? null },
    });
    return serialize(updated);
  });
}

export async function deleteSavedView(
  id: bigint,
  actor: SavedViewActor,
  client?: TransactionClient,
): Promise<void> {
  const { viewer } = actor;
  await inTransaction(client, async (tx) => {
    const row = await lockSavedView(tx, id, viewer.orgId);
    assertWritable(row, viewer);
    await tx.savedView.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    await recordActivity(tx, {
      orgId: viewer.orgId,
      entityType: "SAVED_VIEW",
      entityId: id,
      actorId: viewer.userId,
      actorVia: actor.via,
      action: "saved_view.deleted",
      before: { name: row.name, slug: row.slug },
      meta: { ownerId: row.ownerId?.toString() ?? null },
    });
  });
}

// NOTE: The preimage of a write is read under the row lock, so two concurrent patches chain in the
// audit trail. Prisma has no `FOR UPDATE`, so the lock is taken raw.
async function lockSavedView(
  tx: TransactionClient,
  id: bigint,
  orgId: bigint,
): Promise<Row> {
  await tx.$queryRaw`SELECT "id" FROM "saved_views" WHERE "id" = ${id} AND "org_id" = ${orgId} FOR UPDATE`;
  const row = await tx.savedView.findFirst({
    where: { id, orgId },
    select: SELECT,
  });
  if (!row) throw new SavedViewNotFoundError();
  return row;
}

// NOTE: `GET /saved-views/:id/tasks` is `tasks/search` with the saved filter and sort, read with
// the reader's context. The stored filter is validated again: the grammar may have narrowed since
// it was saved, and an unreadable one is the reader's 422, not a 500.
export async function savedViewTasks(
  ctx: FilterContext,
  id: bigint,
  page: { limit: number; offset: number },
): Promise<SearchPage> {
  const view = await getSavedView(ctx.viewer, id);
  if (view.missing.length > 0) throw new SavedViewIncompleteError(view.missing);
  return searchTasks(ctx, {
    filter: readFilter(view.filter),
    sort: readSort(view.sort),
    ...page,
  });
}

// NOTE: `/changes` hides someone else's personal views, deleted ones included, which is why a
// delete keeps the row. Shared views (owner null) are everybody's to see, and so is an id with no
// row at all (fazer-ai/projects#22 kept that as it was).
registerVisibleEntities(
  "SAVED_VIEW",
  (principal) => Prisma.sql`NOT EXISTS (
    SELECT 1 FROM saved_views fv
    WHERE fv.id = a.entity_id AND fv.owner_id IS NOT NULL
      AND fv.owner_id <> ${visibilityUserIdOf(principal)})`,
);
