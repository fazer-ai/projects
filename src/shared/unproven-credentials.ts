// NOTE: fazer-ai/projects#1053. Rules with no dependency on the application (AGENTS.md, `src/shared/`): every
// function takes the caller's transaction.
import type { Prisma } from "@/../generated/prisma/client";
import { normalizeEmail } from "@/shared/user-lookup";

// NOTE: The address's owner proved it (Google, a mailed code, a reset by code) on an account whose password
// an invite's link set with no code: whoever held the link may not be that owner, so the password goes, and
// with it what was added under it, the passkeys, the second step and the browsers subscribed to push. The
// sessions signed under the password end with it (`pwd` in the token). A no-op on any other account. Returns
// whether it dropped anything. The agents' keys go around it (`revokeAgentsAccess`, by the app's
// `revokeBeforeProof` and `cutUnprovenAccess`).
export async function dropUnprovenCredentials(
  tx: Prisma.TransactionClient,
  userId: bigint,
  // NOTE: the password the owner chose in the same proof (a reset), which takes the dropped one's place.
  replacement: string | null = null,
): Promise<boolean> {
  const { count } = await tx.user.updateMany({
    where: { id: userId, passwordUnproven: true },
    data: {
      passwordHash: replacement,
      passwordUnproven: false,
      totpSecret: null,
      totpPendingSecret: null,
      totpEnabledAt: null,
      totpLastStep: null,
    },
  });
  if (count !== 1) return false;
  await tx.passkey.deleteMany({ where: { userId } });
  await tx.twoFactorRecoveryCode.deleteMany({ where: { userId } });
  await tx.pushSubscription.deleteMany({ where: { userId } });
  // NOTE: fazer-ai/projects#1235. A forge account connected under the unproven password is the link
  // holder's, not the mailbox owner's: its repositories must not open for the owner (Codex r2 on
  // #1246).
  await tx.forgeConnection.deleteMany({ where: { userId } });
  // NOTE: Codex r4 on #1077. The codes still out are spent with it, as every password change spends them
  // (`updatePasswordHash`): a reset or sign-in code the link's holder asked for before the proof would
  // otherwise set a password or sign in after it.
  const now = new Date();
  await tx.passwordResetCode.updateMany({
    where: { userId, consumedAt: null },
    data: { consumedAt: now },
  });
  const row = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  if (row?.email) {
    await tx.signupCode.updateMany({
      where: { email: normalizeEmail(row.email), consumedAt: null },
      data: { consumedAt: now },
    });
  }
  return true;
}

// NOTE: Cuts the given agents off, in the caller's transaction: their API keys, the OAuth codes still out,
// the access and refresh tokens, and the approvals, so no client signed in as them keeps working and none
// comes back without the person approving it again. In one organization (`orgId`, the app's transactions,
// bound to it) or in all of them (a client that reads across organizations).
export async function revokeAgentsAccess(
  tx: Prisma.TransactionClient,
  agentIds: bigint[],
  orgId?: bigint,
): Promise<void> {
  if (agentIds.length === 0) return;
  const now = new Date();
  const inOrg = orgId === undefined ? {} : { orgId };
  await tx.apiKey.updateMany({
    where: { ...inOrg, userId: { in: agentIds }, revokedAt: null },
    data: { revokedAt: now },
  });
  await tx.mcpOAuthAuthorizationCode.updateMany({
    where: { ...inOrg, agentId: { in: agentIds }, consumedAt: null },
    data: { consumedAt: now },
  });
  await tx.mcpOAuthAccessToken.updateMany({
    where: { ...inOrg, agentId: { in: agentIds }, revokedAt: null },
    data: { revokedAt: now },
  });
  await tx.mcpOAuthRefreshToken.updateMany({
    where: { ...inOrg, agentId: { in: agentIds }, revokedAt: null },
    data: { revokedAt: now },
  });
  await tx.mcpOAuthClientApproval.deleteMany({
    where: { ...inOrg, agentId: { in: agentIds } },
  });
}

// NOTE: The person's agents, whose keys `revokeAgentsAccess` cuts.
export async function agentIdsOf(
  tx: Prisma.TransactionClient,
  ownerId: bigint,
): Promise<bigint[]> {
  const agents = await tx.user.findMany({
    where: { ownerId },
    select: { id: true },
  });
  return agents.map((a) => a.id);
}
