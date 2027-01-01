import type { TransactionClient } from "@/api/lib/tx";

// NOTE: An agent writing its owner's row records an activity whose actor is the agent, and that
// foreign key takes KEY SHARE on the agent's row. Taken after the owner's FOR UPDATE, it inverts the
// order of the owner editing that agent in Settings (the agent's FOR UPDATE, then KEY SHARE on the
// owner through its activity), and Postgres aborts one of the two. The order every write keeps is the
// agent's row before its owner's: so an agent writing its owner holds its own row first, with the same
// KEY SHARE the foreign key would take (Codex r2 on #593), and an owner writing its agent, a photo
// included, takes nothing early, since its lock on the agent already comes first and the KEY SHARE
// on the owner after (Codex r3 on #593). A write on one's own row has nothing to order.
// A reactivation takes both by id instead (fazer-ai/projects#1690), at a strength that lets KEY SHARE through.
export async function holdActorFirst(
  tx: TransactionClient,
  subjectId: bigint,
  actorId: bigint | undefined,
): Promise<void> {
  if (actorId === undefined || actorId === subjectId) return;
  await tx.$queryRaw`
    SELECT 1 FROM users WHERE id = ${actorId} AND owner_id = ${subjectId} FOR KEY SHARE
  `;
}
