import type { Prisma } from "@/../generated/prisma/client";
import { SessionEndedError } from "@/api/lib/errors";
import { sessionPasswordMatches } from "@/api/lib/password-fingerprint";

// NOTE: fazer-ai/projects#1685 (docs/auth.md). The session a credential is issued from, read again in the
// transaction that issues it. The proof of an address drops the password an invite's link set and then
// revokes what the person's agents hold (`cutUnprovenAccess`), so an issue already running commits before
// that revocation reads it, and one that starts later finds the password changed and is refused. Both
// rows at once and by id, before any other lock: the removal of a member takes them in that order.
export async function holdIssuingSession(
  tx: Prisma.TransactionClient,
  // NOTE: `sessionPwd` absent is a request that came with the agent's own credential: the rows are held, and
  // there is no session to read again.
  params: { ownerId: bigint; agentId: bigint; sessionPwd?: string | null },
): Promise<void> {
  const rows = await tx.$queryRaw<
    { id: bigint; passwordHash: string | null }[]
  >`
    SELECT "id", "password_hash" AS "passwordHash" FROM "users"
    WHERE "id" IN (${params.ownerId}, ${params.agentId}) ORDER BY "id" FOR SHARE`;
  const owner = rows.find((row) => row.id === params.ownerId);
  if (
    !owner ||
    (params.sessionPwd !== undefined &&
      !sessionPasswordMatches(
        params.sessionPwd ?? undefined,
        owner.passwordHash,
      ))
  )
    throw new SessionEndedError();
}
