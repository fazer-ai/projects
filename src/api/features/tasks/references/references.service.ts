import type { ProjectViewer } from "@/api/features/tasks/projects/projects.service";
import { visibleWhere } from "@/api/features/tasks/projects/projects.service";
import { CLOSING } from "@/api/features/tasks/statuses/statuses.rules";
import { taskVisibleWhere } from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";

// NOTE: fazer-ai/projects#571. What a `#123` or a pasted app link in someone's markdown stands for,
// read with the READER's access: an id the reader cannot see (no such row, the trash, a private
// project) is simply absent from the answer, the same absence for every one of those reasons, so a
// reference never says that a hidden task exists or what it is called.
export const REFERENCES_MAX_IDS = 100;

export type ReferenceClosed = "DONE" | "CANCELED" | null;

export interface TaskReference {
  id: string;
  title: string;
  projectId: string;
  closed: ReferenceClosed;
}

export interface ProjectReference {
  id: string;
  title: string;
  // NOTE: so a reader's own personal project shows in their language (fazer-ai/projects#84), as
  // everywhere else (Codex r4 on #577).
  kind: string;
}

// NOTE: `numbers` are the tasks' and projects' numbers in the reader's organization, their ids on
// the wire (S4b); the answer names them the same way.
export async function resolveReferences(
  viewer: ProjectViewer,
  numbers: { tasks: bigint[]; projects: bigint[] },
): Promise<{ tasks: TaskReference[]; projects: ProjectReference[] }> {
  const [tasks, projects] = await Promise.all([
    numbers.tasks.length === 0
      ? []
      : prisma.task.findMany({
          where: {
            AND: [
              { orgId: viewer.orgId, number: { in: numbers.tasks } },
              taskVisibleWhere(viewer),
            ],
          },
          select: {
            number: true,
            title: true,
            project: { select: { number: true } },
            doneAt: true,
            status: { select: { category: true } },
          },
          orderBy: { number: "asc" },
        }),
    numbers.projects.length === 0
      ? []
      : prisma.project.findMany({
          where: {
            AND: [
              { orgId: viewer.orgId, number: { in: numbers.projects } },
              visibleWhere(viewer),
            ],
          },
          select: { number: true, title: true, kind: true },
          orderBy: { number: "asc" },
        }),
  ]);
  return {
    tasks: tasks.map((row) => ({
      id: row.number.toString(),
      title: row.title,
      projectId: row.project.number.toString(),
      closed: closedOf(row),
    })),
    projects: projects.map((row) => ({
      id: row.number.toString(),
      title: row.title,
      kind: row.kind,
    })),
  };
}

// NOTE: a completed task is DONE even in an open status (completing stamps `doneAt`), and a task in
// a closing status is that status's category.
function closedOf(row: {
  doneAt: Date | null;
  status: { category: string };
}): ReferenceClosed {
  const category = row.status.category;
  if (CLOSING.includes(category as (typeof CLOSING)[number]))
    return category as "DONE" | "CANCELED";
  return row.doneAt ? "DONE" : null;
}
