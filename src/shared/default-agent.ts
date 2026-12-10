// The default agent every human is born with (fazer-ai/projects#80), shared by every path that
// creates a human: Google sign-up, first-run setup and `bun set-admin`. Lives in `src/shared/`
// for the same reason as `handles.ts`: the CLI runs with DATABASE_URL alone, so nothing here may
// reach `@/config` or the app's Prisma singleton; the caller passes its own client, which is the
// transaction that creates the human, so the two rows commit together or not at all.

import type { Prisma } from "@/../generated/prisma/client";
import { HANDLE_MAX_LENGTH } from "@/shared/handles";
import { findUserIdByHandle } from "@/shared/user-lookup";

export const DEFAULT_AGENT_HANDLE_SUFFIX = "-agente";

type DefaultAgentClient = Pick<Prisma.TransactionClient, "user">;

export interface DefaultAgentOwner {
  id: bigint;
  handle: string;
  name: string | null;
  timezone: string;
}

export interface CreatedDefaultAgent {
  id: bigint;
  handle: string;
  name: string;
}

// NOTE: The TypeScript twin of step 2 of migration `agents_per_user`: `<owner>-agente`, then
// `<owner>-agente-2`, `-3`, ..., the owner's handle trimmed so the whole fits 32 characters. The
// owner's handle already starts with a letter or digit, so the result is always a valid handle.
export function defaultAgentHandleCandidate(
  ownerHandle: string,
  n: number,
): string {
  const suffix =
    n <= 1
      ? DEFAULT_AGENT_HANDLE_SUFFIX
      : `${DEFAULT_AGENT_HANDLE_SUFFIX}-${n}`;
  return `${ownerHandle.slice(0, HANDLE_MAX_LENGTH - suffix.length)}${suffix}`;
}

// NOTE: "Agente de <first name>", or the handle for a person with no name. "de" and not "do"/"da":
// the article would guess the person's gender from their name. The owner renames it at will.
export function defaultAgentName(owner: {
  handle: string;
  name: string | null;
}): string {
  const first = owner.name?.trim().split(/\s+/)[0];
  return `Agente de ${first || owner.handle}`;
}

async function freeDefaultAgentHandle(
  db: DefaultAgentClient,
  ownerHandle: string,
): Promise<string> {
  let n = 1;
  let candidate = defaultAgentHandleCandidate(ownerHandle, n);
  while (await findUserIdByHandle(db, candidate)) {
    n += 1;
    candidate = defaultAgentHandleCandidate(ownerHandle, n);
  }
  return candidate;
}

// NOTE: Call it with the transaction that inserted the human. No activity is recorded: the agent is
// part of the account being created, and creating an account records none either. The handle is
// read and then written with no lock in between, like every derived handle: a concurrent insert of
// the same one dies on
// `users_handle_key` and rolls back the whole transaction, human included, which the sign-up paths
// already retry (`withDerivedHandle`). `users_default_agent_owner_key` is what keeps a second
// default agent for the same person out, whoever writes it.
export async function createDefaultAgent(
  db: DefaultAgentClient,
  owner: DefaultAgentOwner,
): Promise<CreatedDefaultAgent> {
  const handle = await freeDefaultAgentHandle(db, owner.handle);
  const name = defaultAgentName(owner);
  const agent = await db.user.create({
    data: {
      kind: "AGENT",
      handle,
      name,
      timezone: owner.timezone,
      ownerId: owner.id,
      isDefaultAgent: true,
    },
    select: { id: true, handle: true },
  });
  return { id: agent.id, handle, name };
}
