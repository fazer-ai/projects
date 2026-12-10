import { StorageQuotaError } from "@/api/features/attachments/attachments.model";
import { entitlementsOf } from "@/api/features/plans/plans";
import type { TransactionClient } from "@/api/lib/tx";

// The organization's storage quota (fazer-ai/projects#694, docs/saas.md, section 3.3). Usage is the
// counter `organizations.storage_bytes` (the `attachments_storage_bytes` trigger keeps it, the nightly
// `storage_recount` repairs it), the ceiling is `entitlementsOf(orgId).storageBytes` (null: none). An
// upload is refused when it would pass the ceiling; nothing is ever deleted for being over it, so an
// organization above it keeps every file and uploads again once it is below.

// NOTE: the caller's client, so the plan (`org_billing`, with PLANS_ENABLED) is read on the connection the
// upload already holds: a second connection taken from inside a transaction can wait on a pool the
// transaction itself is exhausting.
type Db = Pick<
  TransactionClient,
  "$queryRaw" | "orgBilling" | "organizationMember"
>;

// NOTE: The upload's `begin` (and the inline tool before it writes the bucket): the declared size
// against the counter as it is now, no lock. `complete` checks the real size again under the lock.
export async function assertStorageRoom(
  db: Db,
  orgId: bigint,
  bytes: number,
): Promise<void> {
  const { storageBytes: allowed } = await entitlementsOf(orgId, db);
  if (allowed === null) return;
  const [row] = await db.$queryRaw<Array<{ used: bigint }>>`
    SELECT storage_bytes AS used FROM organizations WHERE id = ${orgId}
  `;
  check(row?.used ?? 0n, bytes, allowed);
}

// NOTE: `FOR NO KEY UPDATE` (as `lockOrganization`): the counter's trigger updates a non-key column, so
// this still serializes the completes, and an insert's `FOR KEY SHARE` on the row is never held up.
// NOTE: The step that turns a file READY (`completeUpload`, and `finishStaged` through its `holdRoom` hook), inside its transaction:
// the organization's row is locked, so two completes that each fit alone but not together take turns,
// and the second sees the first's bytes (the trigger adds them in the first's transaction, under the
// same lock). The organization's row is the one task numbering already locks, in the transaction's
// own organization, which the update policy of row-level security admits.
export async function holdStorageRoom(
  tx: TransactionClient,
  orgId: bigint,
  bytes: number,
): Promise<void> {
  // NOTE: with no ceiling there is nothing to lock for.
  if ((await entitlementsOf(orgId, tx)).storageBytes === null) return;
  const [row] = await tx.$queryRaw<Array<{ used: bigint }>>`
    SELECT storage_bytes AS used FROM organizations WHERE id = ${orgId} FOR NO KEY UPDATE
  `;
  // NOTE: the ceiling read again under the lock (Codex r3 on #786): a plan that drops (C8's grant
  // ending) takes the same lock, so what was read before waiting may be gone.
  const { storageBytes: allowed } = await entitlementsOf(orgId, tx);
  if (allowed === null) return;
  check(row?.used ?? 0n, bytes, allowed);
}

function check(used: bigint, bytes: number, allowed: bigint): void {
  if (used + BigInt(bytes) > allowed)
    throw new StorageQuotaError(used, allowed);
}
