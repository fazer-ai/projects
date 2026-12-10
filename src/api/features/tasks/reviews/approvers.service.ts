import type { Prisma } from "@/../generated/prisma/client";
import {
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
  const audience = (await projectAudiences(prisma, [task.projectId])).get(
    task.projectId,
  );
  const notSelf: Prisma.UserWhereInput[] = [
    { id: { not: viewer.userId } },
    { OR: [{ ownerId: null }, { ownerId: { not: viewer.userId } }] },
  ];
  if (audience?.everyone) return { AND: notSelf };
  const people = [...(audience?.userIds ?? [])];
  return {
    AND: [
      ...notSelf,
      {
        OR: [
          { kind: "HUMAN", id: { in: people } },
          { kind: "AGENT", ownerId: { in: people } },
        ],
      },
    ],
  };
}
