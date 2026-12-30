import { AccountGoneError } from "@/api/lib/errors";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: fazer-ai/projects#1654. Taken first by a write that puts the person in an organization, before
// any organization, the order of the account's erasure (`executeAccountDeletion`): either the erasure
// waits and then judges the new membership, or this waits and finds the account gone.
export async function lockPerson(
  tx: Pick<TransactionClient, "$queryRaw">,
  userId: bigint,
): Promise<void> {
  const rows = await tx.$queryRaw<{ id: bigint }[]>`
    SELECT "id" FROM "users" WHERE "id" = ${userId} AND "deactivated_at" IS NULL
    FOR NO KEY UPDATE`;
  if (rows.length === 0) throw new AccountGoneError();
}
