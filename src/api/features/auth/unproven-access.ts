import { closeUserSockets } from "@/api/features/realtime/realtime.service";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { runInOrganization } from "@/api/lib/org-context";
import prisma from "@/api/lib/prisma";
import { organizationsOf } from "@/api/lib/request-organization";
import { agentIdsOf, revokeAgentsAccess } from "@/shared/unproven-credentials";

// NOTE: fazer-ai/projects#1053. Whoever held an invite's link with no code may have connected an agent or
// kept a tab open on the password it set, and neither depends on that password: when the address's owner
// proves it (`dropUnprovenCredentials`), the person's agents lose their keys and grants, and their webhooks go, in every
// organization the person is in (one they left already took them, `removeMember`), and the sockets close.
// Each organization is its own transaction (row-level security binds one organization per transaction),
// so they cannot share the proof's: the keys go BEFORE it (`revokeBeforeProof`), while the account still
// carries the mark, so a revocation that fails fails the proof and the next one runs it all again (Codex r2
// on #1077), and once more after its commit (`cutUnprovenAccess`), for a key minted in between.
async function revokeAgentsEverywhere(userId: bigint): Promise<void> {
  for (const organization of await organizationsOf(userId)) {
    const orgId = BigInt(organization.id);
    await runInOrganization(orgId, null, () =>
      prisma.$transaction(async (tx) => {
        await revokeAgentsAccess(tx, await agentIdsOf(tx, userId), orgId);
        // NOTE: fazer-ai/projects#684. An address that hears what the person can read, whoever set it.
        await tx.webhook.deleteMany({ where: { orgId, ownerId: userId } });
      }),
    );
  }
}

// NOTE: before a proof's transaction: a no-op unless the account's password is still unproven.
export async function revokeBeforeProof(userId: bigint): Promise<void> {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordUnproven: true },
  });
  if (row?.passwordUnproven) await revokeAgentsEverywhere(userId);
}

// NOTE: after the commit of a proof that dropped the password. The sockets this process holds close now
// (another process's close on its sweep, `sweepRevokedSessionSockets`). The second revocation only catches
// a key minted between the first and the commit, so its failure is logged and does not fail a proof that
// already committed.
export async function cutUnprovenAccess(userId: bigint): Promise<void> {
  closeUserSockets(userId);
  try {
    await revokeAgentsEverywhere(userId);
  } catch (error) {
    logger.error(
      { error, userId: userId.toString() },
      "revoking an unproven account's agents after its proof failed",
    );
    reportError(error, { route: "unproven account agents", lost: true });
  }
}
