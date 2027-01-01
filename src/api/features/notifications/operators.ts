import { ACTIVE_USER_WHERE } from "@/api/features/core/principals/active-user";
import type { TransactionClient } from "@/api/lib/tx";

export interface OperatorHome {
  userId: bigint;
  orgId: bigint;
  timeZone: string;
}

// NOTE: fazer-ai/projects#1251. The instance operators (`users.role` ADMIN) and the organization each is
// told in: the one they were in last (`users.last_org_id`, while still a member of it), else the oldest
// one they are a member of, which is where their Inbox opens. One hidden for deletion does not count. An
// operator with no organization has no Inbox and is left out. The memberships are in their own
// organizations, so `tx` is one of the instance (`instanceTransaction`).
export async function operatorHomes(
  tx: TransactionClient,
  except?: bigint,
): Promise<OperatorHome[]> {
  const operators = await tx.user.findMany({
    where: {
      role: "ADMIN",
      kind: "HUMAN",
      ...(except === undefined ? {} : { id: { not: except } }),
      ...ACTIVE_USER_WHERE,
    },
    select: {
      id: true,
      lastOrgId: true,
      timezone: true,
      organizationMemberships: {
        where: { organization: { deletedAt: null } },
        orderBy: [{ createdAt: "asc" }, { orgId: "asc" }],
        select: {
          orgId: true,
          organization: { select: { suspendedAt: true } },
        },
      },
    },
    orderBy: { id: "asc" },
  });
  return operators.flatMap((operator) => {
    // NOTE: an organization suspended since is one the operator cannot open (`OrganizationGate`) and
    // whose push never goes, so an active one comes first, and a suspended one only when it is all
    // they have.
    const memberships = operator.organizationMemberships;
    const active = memberships.filter((m) => !m.organization.suspendedAt);
    const orgs = (active.length > 0 ? active : memberships).map((m) => m.orgId);
    const home = orgs.find((orgId) => orgId === operator.lastOrgId) ?? orgs[0];
    return home === undefined
      ? []
      : [{ userId: operator.id, orgId: home, timeZone: operator.timezone }];
  });
}
