import type { Prisma } from "@/../generated/prisma/client";
import { parsePositiveInt } from "@/shared/positive-int";

// The agents-per-person limit (fazer-ai/projects#694, docs/saas.md, section 3.5), shared so every
// path that makes a live agent holds it: the web routes (`principals.service.ts`, with the limit from
// `config.limits`) and `bun mint-agent-key` (with the limit parsed from its own environment, since
// the CLIs never import `@/config`).

export class AgentLimitError extends Error {
  constructor(readonly limit: number) {
    super(`agent limit of ${limit} per person reached`);
    this.name = "AgentLimitError";
  }
}

export const AGENTS_PER_PERSON_DEFAULT = 10;

// NOTE: `AGENTS_PER_PERSON_MAX`, read the same way by the server (`limits.settings.ts`) and the CLI.
export function parseAgentsPerPerson(raw: string | undefined): number {
  return parsePositiveInt(
    raw,
    "AGENTS_PER_PERSON_MAX",
    AGENTS_PER_PERSON_DEFAULT,
    "It caps the agents one person may own, so an invalid value is not something to guess at.",
  );
}

type AgentLimitClient = Pick<Prisma.TransactionClient, "$queryRaw" | "user">;

// NOTE: The person's row is locked first, so two creations (or a creation and a reactivation) for the
// same person count one after the other, whichever path each comes from: with one place left, two at
// once give one agent and one refusal, never one too many. The default agent counts, it is a live
// agent like any other. An agent belongs to its person, not to an organization, so the count is
// across the instance (`users` is global). Call it inside the transaction that makes the agent live.
// The lock lets a foreign key to the person through: an activity of theirs has nothing to wait for.
export async function holdAgentRoom(
  tx: AgentLimitClient,
  ownerId: bigint,
  limit: number,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${ownerId} FOR NO KEY UPDATE`;
  const live = await tx.user.count({
    where: { kind: "AGENT", ownerId, deactivatedAt: null },
  });
  if (live >= limit) throw new AgentLimitError(limit);
}
