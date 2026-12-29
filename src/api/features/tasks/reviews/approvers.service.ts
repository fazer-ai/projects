import type { Prisma } from "@/../generated/prisma/client";
import {
  isProjectVisible,
  type ProjectViewer,
  projectAudiences,
} from "@/api/features/tasks/projects/projects.service";
import { taskVisibleWhere } from "@/api/features/tasks/tasks/tasks.service";
import prisma from "@/api/lib/prisma";

// NOTE: Who the caller may ask to review task `id` (fazer-ai/projects#273), as a filter over people
// for `searchPeople`, so a picker offers only who `requestReview` accepts and its page is not spent
// on anyone it would refuse: not the caller nor an agent of theirs (`review_self`), and only who sees
// the task (`review_approver_cannot_see`). "Sees" is the project's audience, the rule realtime routes
// `tasks.changed` by (`projectAudiences`): its people along the access chain plus the admins, or
// everyone on a public chain; an agent sees as its owner, so it is in when its owner is. Null when
// the caller cannot see the task, which is the route's 404.
export async function approverCandidatesWhere(
  viewer: ProjectViewer,
  id: bigint,
): Promise<Prisma.UserWhereInput | null> {
  const task = await prisma.task.findFirst({
    where: { AND: [{ id }, taskVisibleWhere(viewer)] },
    select: { projectId: true },
  });
  if (!task) return null;
  const notSelf: Prisma.UserWhereInput[] = [
    { id: { not: viewer.userId } },
    { OR: [{ ownerId: null }, { ownerId: { not: viewer.userId } }] },
  ];
  return { AND: [...notSelf, await seesProjectWhere(task.projectId)] };
}

async function seesProjectWhere(
  projectId: bigint,
): Promise<Prisma.UserWhereInput> {
  const audience = (await projectAudiences(prisma, [projectId])).get(projectId);
  if (audience?.everyone) return {};
  const people = [...(audience?.userIds ?? [])];
  return {
    OR: [
      { kind: "HUMAN", id: { in: people } },
      { kind: "AGENT", ownerId: { in: people } },
    ],
  };
}

// NOTE: fazer-ai/projects#736. Everyone who sees the task, the caller included, by the same rule: who can
// be put on the list of its followers. Null when the caller cannot see it.
export async function followerCandidatesWhere(
  viewer: ProjectViewer,
  id: bigint,
): Promise<Prisma.UserWhereInput | null> {
  const task = await prisma.task.findFirst({
    where: { AND: [{ id }, taskVisibleWhere(viewer)] },
    select: { projectId: true },
  });
  return task && seesProjectWhere(task.projectId);
}

// NOTE: fazer-ai/projects#1564. The same for a project's comment thread.
export async function projectFollowerCandidatesWhere(
  viewer: ProjectViewer,
  id: bigint,
): Promise<Prisma.UserWhereInput | null> {
  return (await isProjectVisible(viewer, id)) ? seesProjectWhere(id) : null;
}
