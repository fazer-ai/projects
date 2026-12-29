import { Prisma } from "@/../generated/prisma/client";
import {
  recordActivity,
  registerVisibleEntities,
} from "@/api/features/core/activity/activity.service";
import {
  linksOfTasks,
  type TaskLinkView,
} from "@/api/features/tasks/links/links.read";
import {
  type CanonicalLink,
  canonicalLink,
  type LinkKindInput,
  LinkRuleError,
} from "@/api/features/tasks/links/links.rules";
import {
  ensureInbox,
  type ProjectViewer,
  privacyWhere,
  recordInboxCreated,
} from "@/api/features/tasks/projects/projects.service";
import { compareIds } from "@/api/features/tasks/tasks/tasks.rules";
import {
  type CreatePlace,
  isTaskVisible,
  lockCreateDestination,
  requireVisibleTask,
  type TaskActor,
  type TaskChange,
  taskVisibleSql,
  taskVisibleWhere,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { closesSubtaskCycle, TASK_LINK_TREE_LOCK_KEY } from "./links.tree";

// NOTE: Links between tasks. A pair is ONE row in the canonical direction of its kind
// (`links.rules.ts`); each side reads it under its own name. A link is visible only to a reader
// who sees BOTH of its tasks: its activities are recorded under its own entity (`LINK`) and the
// feed hides them from anyone who cannot see one of the ends, so neither the list, the count nor
// `/changes` ever names a task the reader could not open.

// NOTE: the lock key and the cycle walk live in links.tree.ts, which a CLI can share (it cannot
// import this service); re-exported for the tests that hold the lock from outside.
export { TASK_LINK_TREE_LOCK_KEY } from "./links.tree";

export class LinkNotFoundError extends Error {
  constructor() {
    super("link not found");
    this.name = "LinkNotFoundError";
  }
}

function linkMeta(row: CanonicalLink) {
  return {
    fromType: "TASK",
    fromId: row.fromId.toString(),
    toType: "TASK",
    toId: row.toId.toString(),
    kind: row.kind,
  };
}

// NOTE: A link's activities are visible unless one of the link's own activity rows names, on either
// end, a task this reader cannot see by privacy (fazer-ai/projects#22). Read from those activity
// rows, never from `entity_links`: a deleted link is gone from that table, and `link.deleted` must
// stay as hidden as `link.created` was. An end that is not a task never hides it.
registerVisibleEntities(
  "LINK",
  (principal) => Prisma.sql`NOT EXISTS (
    SELECT 1 FROM activities fl
    WHERE fl.entity_type = 'LINK' AND fl.entity_id = a.entity_id
      AND (
        (fl.meta->>'fromType' = 'TASK'
          AND NOT ${taskVisibleSql(principal, Prisma.sql`(fl.meta->>'fromId')::bigint`)})
        OR (fl.meta->>'toType' = 'TASK'
          AND NOT ${taskVisibleSql(principal, Prisma.sql`(fl.meta->>'toId')::bigint`)})
      ))`,
);

// NOTE: `null` when the task itself is not visible, which the route answers as a 404. The check
// and the link read run in one REPEATABLE READ transaction, not a plain pre-check followed by an
// unguarded query: Postgres freezes the snapshot at the transaction's first statement, so the task
// turning invisible between the two cannot leak links the check itself would have refused.
export async function listTaskLinks(
  viewer: ProjectViewer,
  taskId: bigint,
): Promise<TaskLinkView[] | null> {
  return prisma.$transaction(
    async (tx) => {
      if (!(await isTaskVisible(viewer, taskId, tx))) return null;
      const links = await linksOfTasks(tx, [taskId], taskVisibleWhere(viewer));
      return links.get(taskId) ?? [];
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

// NOTE: `taskWrite`'s `reauthorize` for `POST /tasks/:id/links`: rebuilds the embedded `task` from
// the CURRENT viewer, like `reauthorizedTask` does for a task detail. `authorizeTasks` in the
// route's own `prepare` already refuses a replay whose EITHER side the caller can no longer see at
// all, but a task that is still visible can have moved to a different project since the original
// call, and the cached body's `task.projectId` (and `title`/`doneAt`) would otherwise answer with
// whatever the credential that ran the original request saw, not what THIS one is allowed to.
export async function reauthorizeCreatedLink(
  viewer: ProjectViewer,
  taskId: bigint,
  link: TaskLinkView,
): Promise<TaskLinkView> {
  const links = await linksOfTasks(prisma, [taskId], taskVisibleWhere(viewer));
  const fresh = (links.get(taskId) ?? []).find((row) => row.id === link.id);
  if (!fresh) throw new LinkNotFoundError();
  return fresh;
}

// NOTE: Creates the canonical row, or hands back the one that already exists in either spelling.
// `ON CONFLICT DO NOTHING` is what settles two requests writing the same pair at once: the second
// insert waits for the conflicting row's own in-flight transaction and then finds its row, where a
// plain insert would fail the unique index and abort the transaction as a 500. That wait only
// happens when there IS an in-flight transaction to wait for; a request that finds the pair already
// there and committed (no conflicting transaction in progress) has its insert no-op immediately,
// taking no lock at all, which left a window open for a concurrent DELETE of that exact row to land
// between the no-op insert and the plain read that used to follow it (`findUniqueOrThrow` throwing
// not-found, a 500). `SELECT ... FOR UPDATE` on the loop's second branch closes that window the same
// way `deleteTaskLink`'s own `FOR UPDATE` does: it either locks the row before a concurrent DELETE
// can start on it (serializing the delete behind this transaction, proven below), or, if the row is
// already gone by the time the lock is granted, loops back to a fresh insert instead of reading a
// row that no longer exists.
// NOTE: fazer-ai/projects#317. A link made or removed is announced as `tasks.changed` with the
// action `links` for each of its two ends, each to its own task's audience, after the commit like
// every task event: the panel of either task and every board that nests or draws it reread it. A
// reader who sees only one end hears about that task alone, never the other's id. Ids and the verb
// only.
async function announce(
  tx: TransactionClient,
  changes: TaskChange[] | undefined,
  taskIds: readonly bigint[],
): Promise<void> {
  if (!changes) return;
  const tasks = await tx.task.findMany({
    where: { id: { in: [...taskIds] } },
    select: { id: true, projectId: true },
  });
  changes.push(
    ...(await withAudiences(
      tx,
      tasks.map((task) => ({
        taskId: task.id,
        projectId: task.projectId,
        action: "links" as const,
      })),
    )),
  );
}

export async function createTaskLink(
  taskId: bigint,
  input: { toTaskId: bigint; kind: LinkKindInput },
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<{ created: boolean; link: TaskLinkView }> {
  const link = canonicalLink(taskId, input.toTaskId, input.kind);
  const { viewer } = actor;
  for (const id of [taskId, input.toTaskId].sort(compareIds)) {
    await requireVisibleTask(tx, viewer, id);
  }
  if (link.kind === "SUBTASK_OF") {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`;
    if (await closesSubtaskCycle(tx, link)) throw new LinkRuleError("cycle");
  }
  const { id, created } = await insertLink(tx, link, viewer);
  const views = await linksOfTasks(tx, [taskId], taskVisibleWhere(viewer));
  const view = views.get(taskId)?.find((l) => l.id === id.toString());
  if (!view) throw new Error(`link ${id} is not readable from task ${taskId}`);
  if (created) {
    await recordLinkCreated(tx, id, link, actor);
    await announce(tx, changes, [link.fromId, link.toId]);
  }
  return { created, link: view };
}

async function recordLinkCreated(
  tx: TransactionClient,
  id: bigint,
  link: CanonicalLink,
  actor: TaskActor,
): Promise<void> {
  await recordActivity(tx, {
    orgId: actor.viewer.orgId,
    entityType: "LINK",
    entityId: id,
    actorId: actor.viewer.userId,
    actorVia: actor.via,
    action: "link.created",
    meta: linkMeta(link),
  });
}

// NOTE: the canonical row, inserted or found. See the NOTE on `createTaskLink` for the loop.
async function insertLink(
  tx: TransactionClient,
  link: CanonicalLink,
  viewer: ProjectViewer,
): Promise<{ id: bigint; created: boolean }> {
  for (;;) {
    const [inserted] = await tx.$queryRaw<Array<{ id: bigint }>>`
      INSERT INTO "entity_links" ("from_type", "from_id", "to_type", "to_id", "kind", "created_by_id", "org_id")
      VALUES ('TASK', ${link.fromId}, 'TASK', ${link.toId}, ${link.kind}::"LinkKind", ${viewer.userId}, ${viewer.orgId})
      ON CONFLICT ("from_type", "from_id", "to_type", "to_id", "kind") DO NOTHING
      RETURNING "id"
    `;
    if (inserted) return { id: inserted.id, created: true };
    const [existing] = await tx.$queryRaw<Array<{ id: bigint }>>`
      SELECT "id" FROM "entity_links"
      WHERE "from_type" = 'TASK' AND "from_id" = ${link.fromId}
        AND "to_type" = 'TASK' AND "to_id" = ${link.toId} AND "kind" = ${link.kind}::"LinkKind"
      FOR UPDATE
    `;
    if (existing) return { id: existing.id, created: false };
    // The row we conflicted with is gone by the time we locked for it: a concurrent DELETE won the
    // race and committed while we waited. Loop back and insert fresh.
  }
}

// NOTE: fazer-ai/projects#1242. The links a task is created with (`POST /tasks`, MCP `task_create`),
// each read from the new task's side, written in the creation's own transaction, so one refused
// link rolls the task back with it. The caller runs the whole create inside one `activitiesLast`,
// so the task's activities and the links' wait for every lock below (Codex r2 on #1346).
export interface NewTaskLink {
  kind: LinkKindInput;
  taskId: bigint;
}

// NOTE: the locks of a linked create, taken before the create's own: the ones `createTask` takes, in
// its order, down to the destination's order lock, and every task a link names, FOR SHARE. The other
// writes take these same locks in orders that contradict each other (a move holds its task and then
// the order lock, a reorder holds the order lock and then every task of the project, a merge holds
// its two tasks in id order wherever they are), so no fixed order fits all three
// (fazer-ai/projects#1356). The create waits for the order lock as a plain create does, with only its
// project, status and labels held, and then takes the tasks without waiting. When one is held it lets
// go of everything, waits for that one alone, lets go of it too and starts again: it never waits for
// the order lock or a task while holding the other, so none of those writes can deadlock with it. The
// order lock it waited for is kept, never let go and tried again: each of several creates queued
// behind one would hand it to the next in the queue and go back to its end (Codex r1 on #1358).
// Each target is checked visible once held (the check `createTaskLink` runs). A create with no
// project goes to the Inbox, whose locks are these too.
// The subtask tree's lock comes after them when a link is a SUBTASK_OF, as a merge holds its tasks,
// then that lock, then the subscriptions' one, which the create takes later.
// NOTE: fazer-ai/projects#1360. An Inbox that does not exist yet has no order to hold, and it is
// created last, so its insert's number counter is never held while waiting for the tree. One born
// meanwhile may have its order held by a create that waits for the tree this one holds, so this one
// starts again with it. One created here is seen by nobody until the commit.
// `createTask` and `linkCreatedTask` take these locks again, which a transaction already holding
// them passes straight through. The caller runs all of it in one `activitiesLast`, which holds the
// Inbox's own activity to the end.
export async function lockLinkTargets(
  tx: TransactionClient,
  viewer: ProjectViewer,
  links: readonly NewTaskLink[],
  place: CreatePlace,
): Promise<void> {
  if (links.length === 0) return;
  const ids = [...new Set(links.map((link) => link.taskId))].sort(compareIds);
  // NOTE: rolling back to a savepoint is what releases a lock before the transaction ends.
  await tx.$executeRaw`SAVEPOINT linked_create`;
  for (;;) {
    const destination = await lockCreateDestination(tx, viewer, place);
    const rows = await tx.$queryRaw<
      Array<{ id: bigint }>
    >`SELECT "id" FROM "tasks" WHERE "id" = ANY(${ids}::bigint[]) ORDER BY "id" FOR SHARE SKIP LOCKED`;
    const held = new Set(rows.map((row) => row.id));
    const busy = ids.find((id) => !held.has(id));
    if (busy !== undefined) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT linked_create`;
      // NOTE: a task that is gone is refused here, since it would never be free.
      await requireVisibleTask(tx, viewer, busy);
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT linked_create`;
      continue;
    }
    for (const id of ids) await requireVisibleTask(tx, viewer, id);
    if (links.some((link) => isSubtaskLink(link.kind))) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`;
    }
    if (destination !== null) break;
    const { visibleAs, orgId } = viewer;
    const inbox = await ensureInbox(visibleAs, orgId, tx);
    // NOTE: none for an agent with no person behind it, which `createTask` refuses.
    if (inbox === null) break;
    if (inbox.created) {
      await recordInboxCreated(tx, inbox.id, visibleAs, orgId);
      break;
    }
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT linked_create`;
  }
  await tx.$executeRaw`RELEASE SAVEPOINT linked_create`;
}

function isSubtaskLink(kind: LinkKindInput): boolean {
  return kind === "SUBTASK_OF" || kind === "PARENT_OF";
}

// NOTE: the batch's own path, not `createTaskLink` per item: the targets are already locked and
// checked (`lockLinkTargets`), the tree lock is taken once, nothing rereads the links already
// written (the create's answer is reread after the commit) and the ends are announced once.
export async function linkCreatedTask(
  taskId: bigint,
  links: readonly NewTaskLink[],
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<void> {
  if (links.length === 0) return;
  const rows = links.map((link) =>
    canonicalLink(taskId, link.taskId, link.kind),
  );
  if (rows.some((row) => row.kind === "SUBTASK_OF")) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TASK_LINK_TREE_LOCK_KEY}::bigint)`;
  }
  const ends = new Set<bigint>([taskId]);
  for (const row of rows) {
    if (row.kind === "SUBTASK_OF" && (await closesSubtaskCycle(tx, row))) {
      throw new LinkRuleError("cycle");
    }
    const { id, created } = await insertLink(tx, row, actor.viewer);
    if (!created) continue;
    await recordLinkCreated(tx, id, row, actor);
    ends.add(row.fromId);
    ends.add(row.toId);
  }
  if (ends.size > 1) await announce(tx, changes, [...ends]);
}

// NOTE: The other end of a link named by (taskId, linkId), whether or not the link still exists.
// `deleteTaskLink`'s own row is gone after it commits, so a replay reauthorizing the SAME deletion
// (see `reauthorizeLinkDeletion` below) reads it back from the `link.deleted`/`link.created`
// activity's own meta, which recorded the same fromId/toId and outlives the row.
async function otherLinkEndId(
  taskId: bigint,
  linkId: bigint,
): Promise<bigint | null> {
  const row = await prisma.entityLink.findUnique({
    where: { id: linkId },
    select: { fromType: true, fromId: true, toType: true, toId: true },
  });
  if (row) {
    if (row.fromType !== "TASK" || row.toType !== "TASK") return null;
    if (row.fromId !== taskId && row.toId !== taskId) return null;
    return row.fromId === taskId ? row.toId : row.fromId;
  }
  const activity = await prisma.activity.findFirst({
    where: { entityType: "LINK", entityId: linkId },
    select: { meta: true },
  });
  const meta = activity?.meta as Record<string, unknown> | undefined;
  if (
    meta?.fromType !== "TASK" ||
    meta.toType !== "TASK" ||
    typeof meta.fromId !== "string" ||
    typeof meta.toId !== "string"
  ) {
    return null;
  }
  const fromId = BigInt(meta.fromId);
  const toId = BigInt(meta.toId);
  if (fromId !== taskId && toId !== taskId) return null;
  return fromId === taskId ? toId : fromId;
}

// NOTE: The reauthorization DELETE /tasks/:id/links/:linkId runs BEFORE the idempotency ledger,
// replays included, the same shape as `authorizeTasks`: it checks the other end's PRIVACY, not its
// deletion, so a replay of an already-succeeded delete still owes the 200 it recorded even if that
// task is in the trash by now (the same task/trash line `authorizeTasks` draws). Without this, only
// `deleteTaskLink` checked the other end, and that only runs on a fresh call: a link deleted by an
// admin session between a public task and someone else's private one, replayed by that admin's own
// narrower key, returned the cached 200 with no re-check at all, confirming a link the narrower key
// was never allowed to see existed.
export async function reauthorizeLinkDeletion(
  viewer: ProjectViewer,
  taskId: bigint,
  linkId: bigint,
): Promise<void> {
  const otherId = await otherLinkEndId(taskId, linkId);
  if (otherId === null) throw new LinkNotFoundError();
  const visible = await prisma.task.count({
    where: { id: otherId, project: privacyWhere(viewer) },
  });
  if (visible === 0) throw new LinkNotFoundError();
}

// NOTE: Either side removes the link. It has to be a link of `taskId`, and its other end has to be
// visible too: a link the caller cannot see in the list is a 404 here, like everything hidden.
export async function deleteTaskLink(
  taskId: bigint,
  linkId: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<void> {
  const { viewer } = actor;
  await requireVisibleTask(tx, viewer, taskId);
  await tx.$queryRaw`SELECT "id" FROM "entity_links" WHERE "id" = ${linkId} FOR UPDATE`;
  const row = await tx.entityLink.findUnique({
    where: { id: linkId },
    select: {
      fromType: true,
      fromId: true,
      toType: true,
      toId: true,
      kind: true,
    },
  });
  if (!row) throw new LinkNotFoundError();
  if (
    row.fromType !== "TASK" ||
    row.toType !== "TASK" ||
    (row.fromId !== taskId && row.toId !== taskId)
  ) {
    throw new LinkNotFoundError();
  }
  const otherId = row.fromId === taskId ? row.toId : row.fromId;
  const other = await tx.task.findFirst({
    where: { AND: [{ id: otherId }, taskVisibleWhere(viewer)] },
    select: { id: true },
  });
  if (!other) throw new LinkNotFoundError();
  await tx.entityLink.delete({ where: { id: linkId } });
  await recordActivity(tx, {
    orgId: viewer.orgId,
    entityType: "LINK",
    entityId: linkId,
    actorId: viewer.userId,
    actorVia: actor.via,
    action: "link.deleted",
    meta: linkMeta(row),
  });
  await announce(tx, changes, [row.fromId, row.toId]);
}
