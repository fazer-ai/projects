import type { Prisma } from "@/../generated/prisma/client";
import { defaultOrganizationLimit } from "@/api/features/plans/plans";
import type { TransactionClient } from "@/api/lib/tx";

// How many organizations one person may own (fazer-ai/projects#859, docs/saas.md, section 3.8): a bound on
// abuse, not a plan's value. Shared code: the number comes from `defaultOrganizationLimit`, null with no
// plans (the self-hosted editions, the internal instance), where no one is ever refused.
//
// What counts is ownership, not creation, so an organization handed over counts too. A suspended one
// counts, and one whose deletion is scheduled until it is erased, since an owner may still cancel it.

export class OrganizationLimitError extends Error {
  // NOTE: `self`: the person is creating one for themselves; else an owner is making them an owner.
  constructor(readonly self: boolean) {
    super("The person already owns as many organizations as they may");
    this.name = "OrganizationLimitError";
  }
}

// NOTE: called in the transaction that writes the ownership, before it. The advisory lock is the
// person's, so two creations, or a creation and a promotion elsewhere, take turns and the second counts
// what the first left. It is the last lock its callers wait for that another organization may hold, so
// it closes no cycle.
export async function takeOwnership(
  tx: Pick<TransactionClient, "$queryRaw" | "$executeRaw" | "user">,
  userId: bigint,
  options: { self: boolean },
): Promise<void> {
  const byDefault = defaultOrganizationLimit();
  if (byDefault === null) return;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('organization_limit:' || ${userId.toString()}))`;
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { organizationLimit: true },
  });
  const [row] = await tx.$queryRaw<{ owned: number }[]>`
    SELECT owned_organizations_count(${userId}::bigint) AS owned`;
  if ((row?.owned ?? 0) >= (user?.organizationLimit ?? byDefault))
    throw new OrganizationLimitError(options.self);
}

export class OrganizationLimitTargetError extends Error {
  constructor() {
    super("no such person, or the instance has no plans");
    this.name = "OrganizationLimitTargetError";
  }
}

// NOTE: the operator's exception for one verified person, or null for the default. Lowering it removes no
// organization: `takeOwnership` only refuses the next one.
export async function setOrganizationLimit(
  db: Pick<Prisma.TransactionClient, "user" | "$queryRaw">,
  userId: bigint,
  limit: number | null,
): Promise<{ before: number | null; after: number | null }> {
  if (defaultOrganizationLimit() === null)
    throw new OrganizationLimitTargetError();
  const [row] = await db.$queryRaw<{ before: number | null }[]>`
    SELECT "organization_limit" AS before FROM "users"
    WHERE "id" = ${userId} AND "kind" = 'HUMAN' AND "email_verified_at" IS NOT NULL
    FOR NO KEY UPDATE`;
  if (!row) throw new OrganizationLimitTargetError();
  await db.user.update({
    where: { id: userId },
    data: { organizationLimit: limit },
  });
  return { before: row.before, after: limit };
}
