// NOTE: the codes an account's address has out: the reset codes (`password_reset_codes`, by account) and the
// sign-up and sign-in ones (`signup_codes`, by address, since no account may exist yet). Rules with no
// dependency on the application (AGENTS.md, `src/shared/`): every function takes the caller's transaction.
import type { Prisma } from "@/../generated/prisma/client";
import { normalizeEmail } from "@/shared/user-lookup";

// NOTE: first key of the two-key advisory lock, so the per-address locks live in their own space and never
// contend with the setup lock.
const ADDRESS_CODES_LOCK_NAMESPACE = 727275;

// NOTE: one writer at a time over an address's codes, until the transaction ends. There is no user row to
// lock: the address may have no account.
export async function lockAddressCodes(
  tx: Prisma.TransactionClient,
  email: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADDRESS_CODES_LOCK_NAMESPACE}::int, hashtext(${normalizeEmail(email)}))`;
}

// NOTE: fazer-ai/projects#1030. The first statement of every transaction that changes how the account signs
// in, before it writes the user's row: a code asked for while it runs is issued after it commits, so it
// works, and one being issued when it starts is committed by the time `spendOutstandingCodes` looks. Taken
// after the row's write, it would also deadlock with a transaction that takes it before.
export async function lockAccountCodes(
  tx: Prisma.TransactionClient,
  userId: bigint,
): Promise<void> {
  const row = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  if (row?.email) await lockAddressCodes(tx, row.email);
}

// NOTE: spends every code the account still has out, in the transaction that changes how it signs in: one
// left live would set a password or sign in under the new state. The caller holds `lockAccountCodes`.
export async function spendOutstandingCodes(
  tx: Prisma.TransactionClient,
  userId: bigint,
  now = new Date(),
): Promise<void> {
  await tx.passwordResetCode.updateMany({
    where: { userId, consumedAt: null },
    data: { consumedAt: now },
  });
  const row = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  if (!row?.email) return;
  await tx.signupCode.updateMany({
    where: { email: normalizeEmail(row.email), consumedAt: null },
    data: { consumedAt: now },
  });
}
