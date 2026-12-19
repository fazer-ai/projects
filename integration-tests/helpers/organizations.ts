import { createOrganization } from "@/shared/organizations";
import { prisma, resetUsers } from "@/tests/utils/integration-db";

// NOTE: a second organization the way the app creates one, with its default workflow and statuses
// (docs/organizations.md, section 5), so a project of it has a workflow of its own.
export async function openOrganization(id = 2n, slug = "outra") {
  const org = await createOrganization(prisma, { id, slug, name: "Outra" });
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
export async function dropOtherOrganizations() {
  await resetUsers();
  await prisma.$executeRaw`DELETE FROM "labels" WHERE "org_id" <> 1`;
  await prisma.$executeRaw`DELETE FROM "saved_views" WHERE "org_id" <> 1`;
  await prisma.$executeRaw`DELETE FROM "task_statuses" WHERE "org_id" <> 1`;
  await prisma.$executeRaw`DELETE FROM "task_workflows" WHERE "org_id" <> 1`;
  // NOTE: a job left due in another organization (a bug report's notices, fazer-ai/projects#1251) holds
  // it by a RESTRICT key, as the organization's own deletion finds it (organization-deletion.jobs.ts).
  await prisma.$executeRaw`DELETE FROM "jobs" WHERE "org_id" <> 1`;
  await prisma.organization.deleteMany({ where: { id: { not: 1n } } });
}
