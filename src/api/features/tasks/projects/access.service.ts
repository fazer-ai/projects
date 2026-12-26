import type { UserKind } from "@/../generated/prisma/client";
import {
  type PersonSummary,
  searchPeople,
} from "@/api/features/core/principals/principals.service";
import type { ProjectAudience } from "@/api/features/realtime/realtime.service";
import {
  type ProjectViewer,
  projectAudiences,
  visibleWhere,
} from "@/api/features/tasks/projects/projects.service";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: an agent sees what its owner sees, so the audience lists only people.
function isIn(
  audience: ProjectAudience | undefined,
  person: { id: bigint; kind: UserKind; ownerId: bigint | null },
): boolean {
  if (!audience) return false;
  if (audience.everyone) return true;
  const seesAs = person.kind === "AGENT" ? person.ownerId : person.id;
  return seesAs !== null && audience.userIds.includes(seesAs);
}

export type NamedAs = "assigned" | "mentioned";

export interface PersonWithoutAccess {
  id: string;
  handle: string;
  name: string | null;
  kind: UserKind;
  as: NamedAs[];
}

// NOTE: fazer-ai/projects#1126. Of the people a write just assigned or mentioned, the ones who cannot
// see its project, for the write's answer: nobody else tells the writer that they will not hear of it.
// The ids come from `resolveMentions` and `requireActiveUsers`, so only active people of the
// organization, whom the writer already finds in `GET /people`, are ever named.
export async function peopleWithoutAccess(
  tx: TransactionClient,
  projectId: bigint,
  named: { assigned?: readonly bigint[]; mentioned?: readonly bigint[] },
): Promise<PersonWithoutAccess[]> {
  const assigned = new Set(named.assigned ?? []);
  const mentioned = new Set(named.mentioned ?? []);
  const ids = [...new Set([...assigned, ...mentioned])];
  if (ids.length === 0) return [];
  const audience = (await projectAudiences(tx, [projectId])).get(projectId);
  if (audience?.everyone) return [];
  const people = await tx.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, handle: true, name: true, kind: true, ownerId: true },
    orderBy: { handle: "asc" },
  });
  return people
    .filter((person) => !isIn(audience, person))
    .map(({ id, handle, name, kind }) => ({
      id: id.toString(),
      handle,
      name,
      kind,
      as: [
        ...(assigned.has(id) ? (["assigned"] as const) : []),
        ...(mentioned.has(id) ? (["mentioned"] as const) : []),
      ],
    }));
}

// NOTE: fazer-ai/projects#1126. The people of the organization, each with whether they see project
// `id`, for a list that marks who does not without hiding them. Null when the reader cannot see it.
export async function searchPeopleOfProject(
  viewer: ProjectViewer,
  id: bigint,
  search: Omit<Parameters<typeof searchPeople>[0], "orgId" | "among">,
): Promise<{
  data: Array<PersonSummary & { hasAccess: boolean }>;
  total: number;
  limit: number;
  offset: number;
} | null> {
  const [page, audiences] = await Promise.all([
    searchPeople({ ...search, orgId: viewer.orgId }),
    projectAudiences(prisma, [id]),
  ]);
  // NOTE: checked after the audience is read, so a reader who loses the project meanwhile gets the 404.
  const project = await prisma.project.findFirst({
    where: { AND: [{ id }, visibleWhere(viewer)] },
    select: { id: true },
  });
  if (!project) return null;
  return {
    ...page,
    data: page.data.map((person) => ({
      ...person,
      hasAccess: isIn(audiences.get(id), {
        id: person.id,
        kind: person.kind,
        ownerId: person.owner?.id ?? null,
      }),
    })),
  };
}
