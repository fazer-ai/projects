import type { Prisma } from "@/../generated/prisma/client";

// NOTE: Who counts as an active account wherever a person or an agent is picked, listed or
// notified: not deactivated, and for an agent, an owner who is not deactivated either
// (fazer-ai/projects#80). The same rule `verifyApiKeyToken` applies to a key on every request, so
// an agent whose owner left stops being offered in `/people`, as an assignee, a member, a mention
// or a subscriber at the same moment its keys stop working. A human has no owner, and the negated
// relation filter holds for a null `ownerId`.
export const ACTIVE_USER_WHERE = {
  deactivatedAt: null,
  NOT: { owner: { deactivatedAt: { not: null } } },
} satisfies Prisma.UserWhereInput;

// NOTE: Who is IN an organization wherever a person or an agent is picked, listed, mentioned or
// assigned there (fazer-ai/projects#646, docs/organizations.md section 6): a human member, or an
// agent whose owner is one. Users are global, so this is the only thing that keeps the people of
// another organization out of `/people`, the `@` completion and the pickers.
export function memberWhere(orgId: bigint): Prisma.UserWhereInput {
  return {
    OR: [
      { kind: "HUMAN", organizationMemberships: { some: { orgId } } },
      {
        kind: "AGENT",
        owner: { organizationMemberships: { some: { orgId } } },
      },
    ],
  };
}

// NOTE: how many of these people are in the organization (`memberWhere`), for the writes that name
// someone (an assignee, a project member, an approver, a reminder's recipient): fewer than asked is
// the 422 `not_a_member`, checked after the 422 for an unknown or inactive account.
export async function memberCount(
  db: {
    user: {
      count: (args: { where: Prisma.UserWhereInput }) => Promise<number>;
    };
  },
  orgId: bigint,
  ids: readonly bigint[],
): Promise<number> {
  if (ids.length === 0) return 0;
  return db.user.count({
    where: { AND: [{ id: { in: [...ids] } }, memberWhere(orgId)] },
  });
}
