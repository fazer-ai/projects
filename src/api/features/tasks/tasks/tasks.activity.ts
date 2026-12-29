import { Prisma } from "@/../generated/prisma/client";
import {
  ACTIVITY_SELECT,
  type ActivityRow,
  activitiesOnWire,
  serializeActivity,
} from "@/api/features/core/activity/activity.service";
import type { ProjectViewer } from "@/api/features/tasks/projects/projects.service";
import {
  taskActivityFilter,
  taskVisibleWhere,
} from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { isErasedHandle } from "@/shared/handles";

export const TASK_ACTIVITY_DEFAULT_LIMIT = 50;
export const TASK_ACTIVITY_MAX_LIMIT = 200;

// NOTE: One task's history for the task panel: its own activity rows (the ones whose entity is the
// task, comments included), newest first. `/changes` is the feed a poller walks forward from a
// cursor and cannot be filtered by one entity, which is why this is a route of its own rather than
// the panel paging the whole feed. Who follows the task (`subscription.*`, written on the task too)
// is left out, since it says something about a person and not about the task, except when someone put
// another person on the list or took them off it (`byAnother`, fazer-ai/projects#736): that is news to
// that person, and the row names them. Visibility is the task's, so
// a task the caller cannot see is null (the route's 404) and nothing about its history leaks. It
// reads without the feed's two-second window: the panel rereads the first page on every change
// instead of resuming from a cursor, so a row that commits late is simply in the next read.
export async function listTaskActivity(
  viewer: ProjectViewer,
  id: bigint,
  page: { limit: number; offset: number },
): Promise<{
  data: ReturnType<typeof serializeActivity>[];
  total: number;
  limit: number;
  offset: number;
} | null> {
  // NOTE: the visibility check and the activity queries below run in one REPEATABLE READ
  // transaction, not as a plain pre-check: Postgres freezes the snapshot at the transaction's first
  // statement, so a project turning private (or membership being revoked, or the task moving into an
  // inaccessible project) between the check and the fetch cannot reveal history the check itself
  // would have refused, including changes committed after access was revoked. A bare `prisma`
  // pre-check followed by unguarded queries left exactly that window open (round 27 review), the
  // same shape `listComments` already closed.
  return prisma.$transaction(
    async (tx) => {
      const task = await tx.task.findFirst({
        where: { AND: [{ id }, taskVisibleWhere(viewer)] },
        select: { id: true },
      });
      if (!task) return null;
      const where = {
        entityType: "TASK" as const,
        entityId: id,
        // NOTE: nor a reaction to a comment (fazer-ai/projects#407): it answers the comment, and
        // says nothing new about the task.
        NOT: { action: { in: ["comment.reacted", "comment.unreacted"] } },
        OR: [
          { NOT: { action: { startsWith: "subscription." } } },
          { meta: { path: ["byAnother"], equals: true } },
        ],
      };
      const [total, rows] = await Promise.all([
        tx.activity.count({ where }),
        tx.activity.findMany({
          where,
          orderBy: { id: "desc" },
          skip: page.offset,
          take: page.limit,
          select: ACTIVITY_SELECT,
        }),
      ]);
      return {
        // NOTE: where a move took the task from or to is named only when the reader sees that
        // project (fazer-ai/projects#371), as in `/changes`, read on this transaction.
        data: await withPeople(
          tx,
          await activitiesOnWire(
            tx,
            rows as unknown as ActivityRow[],
            await taskActivityFilter(
              viewer,
              (rows as unknown as ActivityRow[]).map(serializeActivity),
              tx,
            ),
          ),
        ),
        total,
        limit: page.limit,
        offset: page.offset,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

// NOTE: which id of a row is the person it was done to: who was added or removed as a follower or an
// assignee, and whom a review was asked of (fazer-ai/projects#1636). A stalled request's reminder goes to
// whoever asked, so it names nobody.
function personIdOf(row: { action: string; meta: unknown }): string | null {
  const meta = (row.meta ?? {}) as Record<string, unknown>;
  const id =
    row.action.startsWith("subscription.") ||
    row.action === "task.assigned" ||
    row.action === "task.unassigned"
      ? meta.userId
      : row.action === "review.requested" ||
          row.action === "review.nudged" ||
          (row.action === "review.reminded" && meta.event === "reminder")
        ? meta.approverId
        : null;
  return typeof id === "string" ? id : null;
}

// NOTE: that person, `meta.person`, read now and never stored: the log keeps the id alone, so a name that
// changed, or an account that was erased, is not left behind in it. Null once the account is erased.
async function withPeople<T extends { action: string; meta: unknown }>(
  tx: TransactionClient,
  rows: T[],
): Promise<T[]> {
  const ids = new Set(rows.flatMap((row) => personIdOf(row) ?? []));
  if (ids.size === 0) return rows;
  const people = new Map(
    (
      await tx.user.findMany({
        where: { id: { in: [...ids].map(BigInt) } },
        select: { id: true, handle: true, name: true },
      })
    )
      .filter(({ handle }) => !isErasedHandle(handle))
      .map(({ id, handle, name }) => [id.toString(), { handle, name }]),
  );
  return rows.map((row) => {
    const id = personIdOf(row);
    if (id === null) return row;
    return {
      ...row,
      meta: { ...(row.meta as object), person: people.get(id) ?? null },
    };
  });
}
