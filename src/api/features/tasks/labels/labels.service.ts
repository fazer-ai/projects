import {
  type RecordActivityInput,
  recordActivities,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import { publishTaskChange } from "@/api/features/realtime/realtime.service";
import { normalizeColor } from "@/api/features/tasks/projects/projects.rules";
import {
  compareTitles,
  type TaskActor,
  type TaskChange,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: An organization's labels. A title is unique in the organization regardless of case (the
// unique index on `(org_id, lower(title))` is the authority, see the migrations), and keeps the case
// it was written in.

export class LabelNotFoundError extends Error {
  constructor() {
    super("label not found");
    this.name = "LabelNotFoundError";
  }
}

export class LabelTitleTakenError extends Error {
  constructor() {
    super("a label with this title already exists");
    this.name = "LabelTitleTakenError";
  }
}

export class LabelTitleBlankError extends Error {
  constructor() {
    super("label title cannot be blank");
    this.name = "LabelTitleBlankError";
  }
}

export interface LabelDetail {
  id: string;
  title: string;
  color: string | null;
}

const LABEL_SELECT = { id: true, title: true, color: true } as const;

function serializeLabel(row: {
  id: bigint;
  title: string;
  color: string | null;
}): LabelDetail {
  return { id: row.id.toString(), title: row.title, color: row.color };
}

function normalizeTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new LabelTitleBlankError();
  return title;
}

function inTransaction<T>(
  client: TransactionClient | undefined,
  run: (tx: TransactionClient) => Promise<T>,
): Promise<T> {
  return client ? run(client) : prisma.$transaction(run);
}

// NOTE: The friendly answer to a duplicate. It is only a pre-check: two creations racing past it
// both reach the insert, and the unique index answers the loser (see `isTitleConflict`). Within the
// organization, like the index (docs/organizations.md, section 5).
async function titleTaken(
  tx: TransactionClient,
  orgId: bigint,
  title: string,
  exceptId?: bigint,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: bigint }>>`
    SELECT "id" FROM "labels" WHERE "org_id" = ${orgId} AND lower("title") = lower(${title})
  `;
  return rows.some((row) => row.id !== exceptId);
}

export function isTitleConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "P2002"
  );
}

export async function listLabels(orgId: bigint): Promise<LabelDetail[]> {
  const rows = await prisma.label.findMany({
    where: { orgId },
    select: LABEL_SELECT,
  });
  return rows
    .sort((a, b) => compareTitles(a.title, b.title) || (a.id < b.id ? -1 : 1))
    .map(serializeLabel);
}

export async function createLabel(
  input: { title: string; color?: string | null },
  actor: TaskActor,
  client?: TransactionClient,
): Promise<LabelDetail> {
  const title = normalizeTitle(input.title);
  const color = input.color ? normalizeColor(input.color) : null;
  return inTransaction(client, async (tx) => {
    if (await titleTaken(tx, actor.viewer.orgId, title)) {
      throw new LabelTitleTakenError();
    }
    const row = await tx.label
      .create({
        data: { title, color, orgId: actor.viewer.orgId },
        select: LABEL_SELECT,
      })
      .catch((error: unknown) => {
        throw isTitleConflict(error) ? new LabelTitleTakenError() : error;
      });
    await recordActivity(tx, {
      orgId: actor.viewer.orgId,
      entityType: "LABEL",
      entityId: row.id,
      actorId: actor.viewer.userId,
      actorVia: actor.via,
      action: "label.created",
      after: { title, color },
    });
    return serializeLabel(row);
  });
}

// NOTE: answers the label as it is under its row lock, for a caller that must read the state a
// write in the same transaction is about to change (the MCP's label_update before, Codex r4 on
// #585). updateLabel takes the same lock again, which the transaction already holds.
export async function lockedLabel(
  tx: TransactionClient,
  id: bigint,
  orgId: bigint,
): Promise<LabelDetail> {
  return serializeLabel(await lockLabel(tx, id, orgId));
}

// NOTE: another organization's label is the same 404 as one that does not exist (fazer-ai/projects
// #646, docs/organizations.md section 6).
async function lockLabel(tx: TransactionClient, id: bigint, orgId: bigint) {
  await tx.$queryRaw`SELECT "id" FROM "labels" WHERE "id" = ${id} AND "org_id" = ${orgId} FOR UPDATE`;
  const row = await tx.label.findFirst({
    where: { id, orgId },
    select: LABEL_SELECT,
  });
  if (!row) throw new LabelNotFoundError();
  return row;
}

export async function updateLabel(
  id: bigint,
  patch: { title?: string; color?: string | null },
  actor: TaskActor,
  client?: TransactionClient,
): Promise<LabelDetail> {
  return inTransaction(client, async (tx) => {
    const row = await lockLabel(tx, id, actor.viewer.orgId);
    const data: { title?: string; color?: string | null } = {};
    if (patch.title !== undefined) {
      const title = normalizeTitle(patch.title);
      if (title !== row.title) {
        if (await titleTaken(tx, actor.viewer.orgId, title, id)) {
          throw new LabelTitleTakenError();
        }
        data.title = title;
      }
    }
    if (patch.color !== undefined) {
      const color = patch.color === null ? null : normalizeColor(patch.color);
      if (color !== row.color) data.color = color;
    }
    const fields = Object.keys(data) as Array<keyof typeof data>;
    if (fields.length === 0) return serializeLabel(row);
    const updated = await tx.label
      .update({ where: { id }, data, select: LABEL_SELECT })
      .catch((error: unknown) => {
        throw isTitleConflict(error) ? new LabelTitleTakenError() : error;
      });
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const field of fields) {
      before[field] = row[field];
      after[field] = data[field];
    }
    await recordActivity(tx, {
      orgId: actor.viewer.orgId,
      entityType: "LABEL",
      entityId: id,
      actorId: actor.viewer.userId,
      actorVia: actor.via,
      action: "label.updated",
      before,
      after,
    });
    return serializeLabel(updated);
  });
}

// NOTE: A hard delete: the label leaves every task that had it (the `task_labels` rows cascade).
// Each of those tasks records the change of its label set as a `task.updated`, exactly as if the
// label had been removed from it by hand, so a client caching tasks through `/changes` hears about
// each one, and the ones it may not see stay hidden from it.
export async function deleteLabel(
  id: bigint,
  actor: TaskActor,
  client?: TransactionClient,
  changes?: TaskChange[],
): Promise<LabelDetail> {
  // NOTE: answers the label as it was under its lock, which the MCP returns as `before`: read in
  // the delete's own transaction, a replay never has to find a label that is gone.
  let deleted: LabelDetail | undefined;
  const run = async (tx: TransactionClient) => {
    const row = await lockLabel(tx, id, actor.viewer.orgId);
    deleted = serializeLabel(row);
    // NOTE: The tagged tasks are locked (id order) before their label sets are read, so the
    // `before` each one records is the set a concurrent PATCH committed, not the one it replaced.
    await tx.$queryRaw`
      SELECT t."id" FROM "tasks" t
      JOIN "task_labels" tl ON tl."task_id" = t."id"
      WHERE tl."label_id" = ${id}
      ORDER BY t."id" FOR UPDATE OF t
    `;
    const tagged = await tx.task.findMany({
      where: { deletedAt: null, labels: { some: { labelId: id } } },
      select: {
        id: true,
        projectId: true,
        labels: { select: { labelId: true }, orderBy: { labelId: "asc" } },
      },
      orderBy: { id: "asc" },
    });
    await tx.label.delete({ where: { id } });
    if (tagged.length > 0) {
      // NOTE: The cascade on `task_labels` drops the join rows, but a cascaded delete is not an
      // `UPDATE` on `tasks` itself, so it never touches their `updatedAt` (Prisma's `@updatedAt`
      // only fires from an `update()` Prisma itself builds, the same gap fixed on the PATCH-only
      // paths in tasks.service.ts and projects.service.ts). A tagged task's labels plainly changed
      // and its own `task.updated` is recorded below, so its `updatedAt` has to move too.
      await tx.task.updateMany({
        where: { id: { in: tagged.map((task) => task.id) } },
        data: { updatedAt: new Date() },
      });
    }
    // NOTE: One batch insert, not `recordActivity` per tagged task: a label removed from many
    // tasks at once would otherwise hold the first task's activity row uncommitted for the whole
    // loop, the same class of bug documented on `recordActivities` in the activity service.
    const taskUpdates: RecordActivityInput[] = tagged.map((task) => {
      const before = task.labels.map((l) => l.labelId.toString());
      return {
        orgId: actor.viewer.orgId,
        entityType: "TASK",
        entityId: task.id,
        actorId: actor.viewer.userId,
        actorVia: actor.via,
        action: "task.updated",
        before: { labelIds: before },
        after: {
          labelIds: before.filter((labelId) => labelId !== id.toString()),
        },
      };
    });
    await recordActivities(tx, [
      ...taskUpdates,
      {
        orgId: actor.viewer.orgId,
        entityType: "LABEL",
        entityId: id,
        actorId: actor.viewer.userId,
        actorVia: actor.via,
        action: "label.deleted",
        before: { title: row.title, color: row.color },
        meta: { removedFrom: tagged.length },
      },
    ]);
    return withAudiences(
      tx,
      tagged.map((task) => ({
        taskId: task.id,
        projectId: task.projectId,
        action: "updated" as const,
      })),
    );
  };
  if (client) {
    changes?.push(...(await run(client)));
  } else {
    for (const change of await prisma.$transaction(run)) {
      publishTaskChange(change);
    }
  }
  if (!deleted) throw new LabelNotFoundError();
  return deleted;
}
