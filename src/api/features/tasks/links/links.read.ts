import type { Prisma } from "@/../generated/prisma/client";
import type { TaskNews } from "@/api/features/tasks/links/links.news";
import {
  type LinkKindInput,
  linkFromSide,
} from "@/api/features/tasks/links/links.rules";
import type prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: How a task's links are read, for its own route and for every task a route returns. Kept
// apart from the link writes so the tasks service can embed links without importing the service
// that imports it; the caller hands in its own task visibility (`taskVisibleWhere`).

export interface TaskLinkView {
  id: string;
  kind: LinkKindInput;
  direction: "out" | "in";
  task: {
    id: string;
    title: string;
    projectId: string;
    doneAt: string | null;
    // NOTE: fazer-ai/projects#1238. On a single task's read only (`getTaskWith`): what others did
    // on this linked task after the task being read last changed. Absent when nothing did.
    news?: TaskNews;
  };
  createdAt: string;
}

// NOTE: The links of each of `taskIds`, from its own side, oldest first. A link is left out when
// the task on the OTHER side does not match `visibleTask` (a private project the reader cannot
// see, or the trash): its title and its id never reach a reader who could not open it, and a
// deleted task simply disappears from its partners. `taskIds` are tasks the caller already knows
// the reader sees.
export async function linksOfTasks(
  db: TransactionClient | typeof prisma,
  taskIds: readonly bigint[],
  visibleTask: Prisma.TaskWhereInput,
): Promise<Map<bigint, TaskLinkView[]>> {
  const ids = [...new Set(taskIds)];
  const result = new Map<bigint, TaskLinkView[]>(ids.map((id) => [id, []]));
  if (ids.length === 0) return result;
  const rows = await db.entityLink.findMany({
    where: {
      fromType: "TASK",
      toType: "TASK",
      OR: [{ fromId: { in: ids } }, { toId: { in: ids } }],
    },
    orderBy: { id: "asc" },
    select: { id: true, fromId: true, toId: true, kind: true, createdAt: true },
  });
  if (rows.length === 0) return result;
  const partners = new Set<bigint>();
  for (const row of rows) {
    partners.add(row.fromId);
    partners.add(row.toId);
  }
  const visible = await db.task.findMany({
    where: { AND: [{ id: { in: [...partners] } }, visibleTask] },
    select: {
      id: true,
      number: true,
      title: true,
      doneAt: true,
      project: { select: { number: true } },
    },
  });
  const byId = new Map(visible.map((task) => [task.id, task]));
  for (const row of rows) {
    for (const side of [row.fromId, row.toId]) {
      const list = result.get(side);
      if (!list) continue;
      const view = linkFromSide(row, side);
      const other = byId.get(view.otherId);
      if (!other) continue;
      list.push({
        id: row.id.toString(),
        kind: view.kind,
        direction: view.direction,
        // NOTE: the partner and its project by number, their ids on the wire (S4b).
        task: {
          id: other.number.toString(),
          title: other.title,
          projectId: other.project.number.toString(),
          doneAt: other.doneAt?.toISOString() ?? null,
        },
        createdAt: row.createdAt.toISOString(),
      });
    }
  }
  return result;
}
