import { openInviteSeats } from "@/api/features/organizations/invite-seats";
import { entitlementsOf } from "@/api/features/plans/plans";
import { occupiedSeats } from "@/api/features/plans/seat-count";
import type { TransactionClient } from "@/api/lib/tx";

// The seat rule (fazer-ai/projects#695, docs/saas.md, section 3.2). Shared code: the number of seats
// comes from `entitlementsOf`, which is null (unlimited) in the self-hosted editions and on the
// internal instance, so there the rule never refuses anyone.
//
// A seat is taken at the moment someone takes one, never removed afterwards: every action that adds
// an editing person (a membership created, and with S7, #650, an editing invite sent) calls
// `takeSeat` inside its own transaction, which checks `occupied + reserved + 1 <= seats` under the
// organization's row lock, so two of them in one organization take turns and the second counts what
// the first left. Accepting an invite takes no new seat: it converts that invite's own reservation
// (`converting: true`, `occupied + reserved <= seats`). An organization already above its seats
// keeps every member; it only cannot add one.

export class SeatLimitError extends Error {
  constructor(
    readonly plan: "free" | "pro" | null,
    readonly seats: number,
    readonly occupied: number,
    readonly reserved: number,
  ) {
    super(
      `The organization's plan has ${seats} seats, ${occupied} occupied and ${reserved} reserved`,
    );
    this.name = "SeatLimitError";
  }
}

type SeatClient = Pick<
  TransactionClient,
  "orgBilling" | "organizationMember" | "organizationInvite" | "$queryRaw"
>;

// NOTE: the seats the organization's open invites hold (S7, fazer-ai/projects#650): one per open
// invite that has not expired (`openInviteSeats`). A guest invite (C4, #696) will reserve nothing.
// `now` is the instant the caller judged its own invite by, so the count and that judgement agree.
export async function reservedSeats(
  db: SeatClient,
  orgId: bigint,
  now: Date = new Date(),
): Promise<number> {
  return openInviteSeats(db, orgId, now);
}

// NOTE: the one interface every seat taker calls, in the transaction that writes the membership or the
// invite and acting in that organization (its row-level security context): `takeSeat(tx, orgId)` for a
// new editing person (the sign-ups today, S7's editing invite, S8's sign-up in `multi`, C4's promotion
// of a guest, C10's domain join), and `takeSeat(tx, orgId, { converting: true })` for S7's acceptance
// of an invite that already reserved its seat.
export async function takeSeat(
  db: SeatClient,
  orgId: bigint,
  // NOTE: `now`, the instant the caller judged its invite open (or expired) by: the reservations are
  // counted at that same instant, so a converted invite that expires in between is still counted
  // (Codex r12 on #786).
  options: { converting?: boolean; now?: Date } = {},
): Promise<void> {
  // NOTE: with no seat limit (no plans) there is nothing to count, and no lock to take.
  if ((await entitlementsOf(orgId, db)).seats === null) return;
  // NOTE: `FOR NO KEY UPDATE`, as `lockOrganization` (src/shared/organizations.ts): it serializes the
  // seat takers and leaves alone the `FOR KEY SHARE` of every insert with a foreign key to the
  // organization, so a seat taker never holds up a task being created there.
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT "id" FROM "organizations" WHERE "id" = ${orgId} FOR NO KEY UPDATE`;
  if (rows.length === 0)
    throw new Error(`Organization ${orgId} does not exist`);
  // NOTE: read again under the lock, so a plan that changed in between is the one counted.
  const { plan, seats } = await entitlementsOf(orgId, db);
  if (seats === null) return;
  const occupied = await occupiedSeats(db, orgId);
  const reserved = await reservedSeats(db, orgId, options.now);
  if (occupied + reserved + (options.converting ? 0 : 1) > seats) {
    throw new SeatLimitError(plan, seats, occupied, reserved);
  }
}

// NOTE: the numbers the plan screen shows, read without the lock.
export async function seatUsage(db: SeatClient, orgId: bigint) {
  const [occupied, reserved] = await Promise.all([
    occupiedSeats(db, orgId),
    reservedSeats(db, orgId),
  ]);
  return { occupied, reserved };
}
