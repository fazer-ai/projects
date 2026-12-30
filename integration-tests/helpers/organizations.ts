import { createOrganization } from "@/shared/organizations";
import {
  prisma,
  resetUsers,
  resetUsersBesideServer,
} from "@/tests/utils/integration-db";

// NOTE: a second organization the way the app creates one, with its default workflow and statuses
// (docs/organizations.md, section 5), so a project of it has a workflow of its own.
export async function openOrganization(id = 2n, slug = "outra") {
  const org = await createOrganization(prisma, { id, slug, name: "Outra" });
  // NOTE: fazer-ai/projects#1598. The ids the app takes come from the sequence, which knows nothing of an
  // id chosen here: past it, or the app's next organization would be given one already in use.
  await prisma.$queryRaw`
    SELECT setval('organizations_id_seq', GREATEST(last_value, ${id}))::text FROM organizations_id_seq`;
  const statuses = await prisma.taskStatus.findMany({
    where: { workflowId: org.workflowId },
    orderBy: { sortOrder: "asc" },
    select: { id: true, isDefault: true },
  });
  const status = statuses.find((row) => row.isDefault)?.id as bigint;
  return { ...org, status };
}

// NOTE: every organization but 1, after the rows that point at it. `resetUsers` clears everything
// that reaches a person; what is left in another organization (its workflows, statuses, labels)
// goes here, before the organization itself.
async function dropAfter(reset: () => Promise<void>) {
  await reset();
  await prisma.$executeRaw`DELETE FROM "labels" WHERE "org_id" <> 1`;
  await prisma.$executeRaw`DELETE FROM "saved_views" WHERE "org_id" <> 1`;
  await prisma.$executeRaw`DELETE FROM "task_statuses" WHERE "org_id" <> 1`;
  await prisma.$executeRaw`DELETE FROM "task_workflows" WHERE "org_id" <> 1`;
  // NOTE: a job left due in another organization (a bug report's notices, fazer-ai/projects#1251) holds
  // it by a RESTRICT key, as the organization's own deletion finds it (organization-deletion.jobs.ts).
  await prisma.$executeRaw`DELETE FROM "jobs" WHERE "org_id" <> 1`;
  await prisma.organization.deleteMany({ where: { id: { not: 1n } } });
}

export async function dropOtherOrganizations() {
  await dropAfter(resetUsers);
}

// NOTE: fazer-ai/projects#1645. For the layout tests, whose server may still be writing.
export async function dropOtherOrganizationsBesideServer() {
  await dropAfter(resetUsersBesideServer);
}
