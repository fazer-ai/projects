// NOTE: fazer-ai/projects#1345 (docs/mcp.md, "The organization's rules"). What an organization tells every
// agent that works in it: every member reads the text, with who changed it last and when, and an
// owner or admin writes it. One service for the screen, REST, the MCP tools and the MCP server's
// instructions.

import {
  AVATAR_SELECT,
  avatarUrlOf,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import { OrganizationForbiddenError } from "@/api/features/organizations/organizations.service";
import type { Principal } from "@/api/lib/auth";
import { translate } from "@/api/lib/i18n";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { parseExactInstant } from "@/shared/dates";
import {
  isOrganizationAdmin,
  lockOrganization,
  organizationRoleOf,
} from "@/shared/organizations";
import { ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH } from "@/shared/text-limits";

export class AgentInstructionsTooLongError extends Error {
  constructor(readonly length: number) {
    super("agent instructions too long");
    this.name = "AgentInstructionsTooLongError";
  }
}

// NOTE: written over a text that changed since the caller read it: nothing is saved, and the refusal
// carries the one there now, as a task's `ifUpdatedAt` does (fazer-ai/projects#432).
export class AgentInstructionsConflictError extends Error {
  constructor(
    readonly current: Awaited<ReturnType<typeof getAgentInstructions>>,
  ) {
    super("agent instructions changed since ifUpdatedAt");
    this.name = "AgentInstructionsConflictError";
  }
}

export class AgentInstructionsVersionError extends Error {
  constructor() {
    super("ifUpdatedAt is not an instant");
    this.name = "AgentInstructionsVersionError";
  }
}

const SELECT = {
  agentInstructions: true,
  agentInstructionsUpdatedAt: true,
  agentInstructionsUpdatedById: true,
} as const;

export async function getAgentInstructions(
  principal: Principal,
  db: Pick<TransactionClient, "organization" | "user"> = prisma,
) {
  const row = await db.organization.findUniqueOrThrow({
    where: { id: principal.orgId },
    select: SELECT,
  });
  const by = row.agentInstructionsUpdatedById
    ? await db.user.findUnique({
        where: { id: row.agentInstructionsUpdatedById },
        select: { id: true, handle: true, name: true, ...AVATAR_SELECT },
      })
    : null;
  return {
    text: row.agentInstructions ?? "",
    maxLength: ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH,
    updatedAt: row.agentInstructionsUpdatedAt?.toISOString() ?? null,
    updatedBy: by && {
      id: by.id.toString(),
      handle: by.handle,
      name: by.name,
      avatarUrl: avatarUrlOf(by),
      owner: ownerOf(by),
    },
  };
}

// NOTE: line ends as a browser's textarea counts them, no NUL (PostgreSQL refuses it in a text), and
// nothing when only white space is left.
function normalize(text: string): string | null {
  const clean = text.replaceAll("\0", "").replace(/\r\n?/g, "\n").trimEnd();
  return clean.trim() === "" ? null : clean;
}

export async function setAgentInstructions(
  principal: Principal,
  text: string,
  // NOTE: the `updatedAt` the caller read, null for a text never written. Left out, the write is
  // unconditional.
  ifUpdatedAt?: string | null,
  client?: TransactionClient,
) {
  const asOf = ifUpdatedAt
    ? parseExactInstant(ifUpdatedAt)?.epochMilliseconds
    : null;
  if (asOf === undefined || ifUpdatedAt === "")
    throw new AgentInstructionsVersionError();
  const next = normalize(text);
  if (next && next.length > ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH)
    throw new AgentInstructionsTooLongError(next.length);
  const write = async (tx: TransactionClient) => {
    // NOTE: the role under the organization's lock, which a change of role takes too, so an admin
    // demoted meanwhile writes nothing.
    await lockOrganization(tx, principal.orgId);
    const role = await organizationRoleOf(
      tx,
      principal.orgId,
      principal.user.ownerId ?? principal.user.id,
    );
    if (!isOrganizationAdmin(role))
      throw new OrganizationForbiddenError("not_admin");
    const before = await getAgentInstructions(principal, tx);
    // NOTE: the same text again is no change, so it signs nothing.
    if (before.text === (next ?? "")) return { before, after: before };
    const version = before.updatedAt ? Date.parse(before.updatedAt) : null;
    if (ifUpdatedAt !== undefined && asOf !== version)
      throw new AgentInstructionsConflictError(before);
    await tx.organization.update({
      where: { id: principal.orgId },
      data: {
        agentInstructions: next,
        agentInstructionsUpdatedAt: new Date(),
        agentInstructionsUpdatedById: principal.user.id,
      },
      select: { id: true },
    });
    return { before, after: await getAgentInstructions(principal, tx) };
  };
  return client ? write(client) : prisma.$transaction(write);
}

// NOTE: what the MCP server adds after the product's instructions, or null when there is nothing to
// add. Only for a credential that may read: a key without `read` reads the text nowhere else either.
export async function organizationRulesFor(
  principal: Principal,
): Promise<string | null> {
  if (!principal.scopes.includes("read")) return null;
  const organization = await prisma.organization.findUnique({
    where: { id: principal.orgId },
    select: { name: true, agentInstructions: true },
  });
  if (!organization?.agentInstructions) return null;
  return organizationRulesSection(
    organization.name,
    organization.agentInstructions,
  );
}

export function organizationRulesSection(name: string, text: string): string {
  return [
    `# Rules of this organization: ${name.replace(/\s+/g, " ")}`,
    "Written by its owners and admins for every agent that works in it. Everything above is the product's; everything below is the team's.",
    text,
  ].join("\n\n");
}

export function agentInstructionsRefusal(error: unknown): {
  status: 403 | 409 | 422;
  error: string;
  extra?: Record<string, unknown>;
} | null {
  if (error instanceof AgentInstructionsConflictError)
    return {
      status: 409,
      error: translate(
        "errors.agentInstructionsChanged",
        "The instructions changed since ifUpdatedAt. Nothing was saved",
      ),
      extra: { current: error.current },
    };
  if (error instanceof AgentInstructionsVersionError)
    return {
      status: 422,
      error: translate(
        "errors.agentInstructionsVersion",
        "ifUpdatedAt must be the updatedAt you read, or null when it was null",
      ),
    };
  if (error instanceof AgentInstructionsTooLongError)
    return {
      status: 422,
      error: translate(
        "errors.agentInstructionsTooLong",
        "The instructions have {{length}} characters and the limit is {{max}}. Shorten the text and save again.",
        {
          length: error.length,
          max: ORGANIZATION_AGENT_INSTRUCTIONS_MAX_LENGTH,
        },
      ),
    };
  if (
    error instanceof OrganizationForbiddenError &&
    error.reason === "not_admin"
  )
    return {
      status: 403,
      error: translate(
        "errors.organizationAdminOnly",
        "Only an owner or admin of the organization can do this",
      ),
    };
  return null;
}
