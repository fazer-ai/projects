import type { TransactionClient } from "@/api/lib/tx";

// NOTE: fazer-ai/projects#650 (docs/saas.md, section 3.2). The seats the organization's invites hold:
// one per open invite that has not expired, whatever its role, since both roles an invite can carry
// (`admin`, `member`) edit. An expired invite holds nothing until it is sent again, which takes its
// seat back through `takeSeat`. Its own module, with no imports of the app, so the seat rule
// (`reservedSeats` in `src/api/features/plans/seats.ts`) and the invites service read it without
// importing each other.
export async function openInviteSeats(
  db: Pick<TransactionClient, "organizationInvite">,
  orgId: bigint,
  now: Date = new Date(),
): Promise<number> {
  return db.organizationInvite.count({
    where: {
      orgId,
      acceptedAt: null,
      revokedAt: null,
      expiresAt: { gt: now },
    },
  });
}
