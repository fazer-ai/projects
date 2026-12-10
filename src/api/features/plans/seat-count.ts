import type { TransactionClient } from "@/api/lib/tx";

// NOTE: fazer-ai/projects#695 (docs/saas.md, section 3.2). Who holds a seat: an owner, admin or
// member who is an active human. A guest (C4, #696) and an agent never do; agents are never members,
// by trigger. Shared: the seat rule counts it, and the Cloud's Pro sizes its storage by it.
export async function occupiedSeats(
  db: Pick<TransactionClient, "organizationMember">,
  orgId: bigint,
): Promise<number> {
  return db.organizationMember.count({ where: seatHolderWhere(orgId) });
}

// NOTE: the memberships that hold a seat, for the count above and for the plan screen's faces.
export function seatHolderWhere(orgId: bigint) {
  return {
    orgId,
    role: { in: ["owner" as const, "admin" as const, "member" as const] },
    user: { kind: "HUMAN" as const, deactivatedAt: null },
  };
}
