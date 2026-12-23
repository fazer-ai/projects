import type { Prisma } from "@/../generated/prisma/client";
import { instanceTransaction } from "@/api/lib/cross-org";
import { translate } from "@/api/lib/i18n";
import {
  type OffsetPage,
  offsetPage,
  type PageRequest,
  readPageSize,
} from "@/api/lib/offset-page";
import prisma from "@/api/lib/prisma";
import { SNAPSHOT_READ_LIMITS } from "@/api/lib/transaction-start";
import {
  MCP_CLIENTS_PAGE_SIZE,
  MCP_TOKENS_PAGE_SIZE,
} from "@/shared/page-limits";
import {
  isUnverified,
  newClientId,
  validateRedirectUris,
} from "./oauth/clients";
import { lockGrant, revokeAgentClientTokens } from "./oauth/tokens";

// NOTE: The management side of the MCP authorization server (fazer-ai/projects#190): a person's
// connected apps, across their agents, and the instance-wide clients and live tokens (admin). A
// grant belongs to an agent, so every self-service query is fenced by the agent's OWNER in its
// WHERE clause; there is no other fence.

export class McpServiceError extends Error {
  constructor(
    readonly status: 400 | 404,
    message: string,
  ) {
    super(message);
    this.name = "McpServiceError";
  }
}

// NOTE: A connection is an agent+client pair with an approval OR a live grant: a trusted client can
// skip consent and leave no new approval behind, and listing approvals alone would hide it from the
// one screen where the person can cut it off. A refresh token that is neither rotated, revoked nor
// expired is what still lets a client in.
// NOTE: fazer-ai/projects#648 (Codex r16 on #747). An agent's grants live in every organization it
// connected in, and the person manages them from one screen: the reads and the disconnect go through
// the instance's transaction, fenced by the agent's owner, so a pair in another organization is
// listed and cut too.
export async function listMyConnections(ownerId: bigint) {
  return instanceTransaction((tx) => listConnectionsIn(tx, ownerId));
}

async function listConnectionsIn(
  db: Prisma.TransactionClient,
  ownerId: bigint,
) {
  const now = new Date();
  const agentFence = { kind: "AGENT" as const, ownerId };
  const [approvals, liveRefresh, liveAccess] = await Promise.all([
    db.mcpOAuthClientApproval.findMany({
      where: { agent: agentFence },
      select: {
        agentId: true,
        clientId: true,
        scopes: true,
        instanceOperator: true,
        updatedAt: true,
      },
    }),
    db.mcpOAuthRefreshToken.findMany({
      where: {
        agent: agentFence,
        revokedAt: null,
        rotatedAt: null,
        expiresAt: { gt: now },
      },
      select: {
        agentId: true,
        clientId: true,
        scopes: true,
        instanceOperator: true,
        createdAt: true,
      },
    }),
    db.mcpOAuthAccessToken.groupBy({
      by: ["agentId", "clientId"],
      where: { agent: agentFence, revokedAt: null, expiresAt: { gt: now } },
      _count: { _all: true },
    }),
  ]);
  const pairKey = (agentId: bigint, clientId: string) =>
    `${agentId}:${clientId}`;
  const pairs = new Map<
    string,
    {
      agentId: bigint;
      clientId: string;
      scopes: Set<string>;
      instanceOperator: boolean;
      since: Date;
    }
  >();
  for (const row of [
    ...approvals.map((a) => ({ ...a, at: a.updatedAt })),
    ...liveRefresh.map((r) => ({ ...r, at: r.createdAt })),
  ]) {
    const key = pairKey(row.agentId, row.clientId);
    const pair = pairs.get(key);
    if (!pair) {
      pairs.set(key, {
        agentId: row.agentId,
        clientId: row.clientId,
        scopes: new Set(row.scopes),
        instanceOperator: row.instanceOperator,
        since: row.at,
      });
      continue;
    }
    for (const scope of row.scopes) pair.scopes.add(scope);
    if (row.instanceOperator) pair.instanceOperator = true;
    if (row.at > pair.since) pair.since = row.at;
  }
  if (pairs.size === 0) return [];
  const liveByPair = new Map(
    liveAccess.map((r) => [pairKey(r.agentId, r.clientId), r._count._all]),
  );
  const [clients, agents] = await Promise.all([
    db.mcpOAuthClient.findMany({
      where: {
        clientId: {
          in: [...new Set([...pairs.values()].map((p) => p.clientId))],
        },
      },
      select: {
        clientId: true,
        name: true,
        firstParty: true,
        dynamicallyRegistered: true,
      },
    }),
    db.user.findMany({
      where: {
        ...agentFence,
        id: { in: [...new Set([...pairs.values()].map((p) => p.agentId))] },
      },
      select: { id: true, handle: true, name: true },
    }),
  ]);
  const clientById = new Map(clients.map((c) => [c.clientId, c]));
  const agentById = new Map(agents.map((a) => [a.id, a]));
  return [...pairs.values()]
    .flatMap((pair) => {
      const client = clientById.get(pair.clientId);
      const agent = agentById.get(pair.agentId);
      if (!client || !agent) return [];
      return [
        {
          clientId: client.clientId,
          clientName: client.name,
          unverified: isUnverified(client),
          agent: {
            id: agent.id.toString(),
            handle: agent.handle,
            name: agent.name,
          },
          scopes: [...pair.scopes].sort(),
          instanceOperator: pair.instanceOperator,
          activeTokenCount:
            liveByPair.get(pairKey(pair.agentId, pair.clientId)) ?? 0,
          lastApprovedAt: pair.since.toISOString(),
        },
      ];
    })
    .sort((a, b) => b.lastApprovedAt.localeCompare(a.lastApprovedAt));
}

// NOTE: Forgets the approval (the next connection asks again) and kills every live token the agent
// holds for the client, in one transaction. Idempotent. Null when the agent is not the caller's,
// so another person's agent answers the same 404 as one that does not exist.
export async function disconnectClient(
  ownerId: bigint,
  agentId: bigint,
  clientId: string,
) {
  return instanceTransaction(async (tx) => {
    const agent = await tx.user.findFirst({
      where: { id: agentId, kind: "AGENT", ownerId },
      select: { id: true },
    });
    if (!agent) return null;
    // NOTE: The pair's lock before the approval row, the order every other path takes them in (see
    // `lockGrant`); deleting first and locking second deadlocks against a consent widening it.
    await lockGrant(tx, agentId, clientId);
    const approval = await tx.mcpOAuthClientApproval.deleteMany({
      where: { agentId, clientId },
    });
    const revoked = await revokeAgentClientTokens(tx, agentId, clientId);
    return { removedApproval: approval.count > 0, ...revoked };
  });
}

function clientDto(row: {
  clientId: string;
  name: string;
  redirectUris: string[];
  firstParty: boolean;
  dynamicallyRegistered: boolean;
  createdAt: Date;
}) {
  return {
    clientId: row.clientId,
    name: row.name,
    redirectUris: row.redirectUris,
    firstParty: row.firstParty,
    dynamicallyRegistered: row.dynamicallyRegistered,
    unverified: isUnverified(row),
    createdAt: row.createdAt.toISOString(),
  };
}

export type McpClientDto = ReturnType<typeof clientDto>;

// NOTE: fazer-ai/projects#985 (docs/pagination.md). The clients by page number, newest first, the count
// and the rows from one snapshot. Their live tokens are a list of their own (`listActiveTokens`, which
// a reader asks for the clients of its page), so no ceiling hides one.
export async function listClients(
  options: PageRequest = {},
): Promise<OffsetPage<McpClientDto>> {
  const pageSize = readPageSize(options.pageSize, MCP_CLIENTS_PAGE_SIZE);
  // NOTE: fazer-ai/projects#997. `mcp_oauth_clients` has no `org_id` and the app role reads it, so the
  // page is read through the app's client: the system client (BYPASSRLS) has a pool of its own, which
  // token resolution and the jobs need, and a page of clients has no business taking a connection
  // from it. The app client bounds its lock waits from `timeout` by itself.
  return prisma.$transaction(
    async (tx) => {
      const page = await offsetPage({
        page: options.page,
        pageSize,
        count: () => tx.mcpOAuthClient.count(),
        read: (window) =>
          tx.mcpOAuthClient.findMany({
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            ...window,
          }),
      });
      return { ...page, items: page.items.map(clientDto) };
    },
    {
      isolationLevel: "RepeatableRead",
      ...SNAPSHOT_READ_LIMITS,
    },
  );
}

const clientNotFound = () =>
  new McpServiceError(
    404,
    translate("errors.mcpClientNotFound", "MCP client not found"),
  );

function cleanName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new McpServiceError(
      400,
      translate("errors.mcpClientNameRequired", "The client needs a name"),
    );
  }
  return trimmed;
}

// NOTE: The reason from `validateRedirectUris` is English on purpose (it is also the
// `error_description` a registering client reads), so the admin sees it after a translated lead-in.
function cleanRedirectUris(uris: string[]): string[] {
  const unique = [...new Set(uris.map((u) => u.trim()).filter(Boolean))];
  const reason = validateRedirectUris(unique);
  if (reason) {
    throw new McpServiceError(
      400,
      translate(
        "errors.mcpInvalidRedirectUri",
        "Invalid redirect URI ({{reason}})",
        { reason },
      ),
    );
  }
  return unique;
}

// NOTE: Both doors in: an admin pre-registering a client, and a client registering itself (RFC
// 7591), which is what `dynamicallyRegistered` records.
export async function createClient(input: {
  name: string;
  redirectUris: string[];
  firstParty?: boolean;
  dynamicallyRegistered?: boolean;
}) {
  const row = await prisma.mcpOAuthClient.create({
    data: {
      clientId: newClientId(),
      name: cleanName(input.name),
      redirectUris: cleanRedirectUris(input.redirectUris),
      firstParty: input.firstParty ?? false,
      dynamicallyRegistered: input.dynamicallyRegistered ?? false,
    },
  });
  return clientDto(row);
}

export async function updateClient(
  clientId: string,
  patch: { name?: string; redirectUris?: string[]; firstParty?: boolean },
) {
  const data = {
    ...(patch.name !== undefined && { name: cleanName(patch.name) }),
    ...(patch.redirectUris !== undefined && {
      redirectUris: cleanRedirectUris(patch.redirectUris),
    }),
    ...(patch.firstParty !== undefined && { firstParty: patch.firstParty }),
  };
  const { count } = await prisma.mcpOAuthClient.updateMany({
    where: { clientId },
    data,
  });
  if (count === 0) throw clientNotFound();
  const row = await prisma.mcpOAuthClient.findUniqueOrThrow({
    where: { clientId },
  });
  return clientDto(row);
}

// NOTE: Every code, token and approval references the client with ON DELETE CASCADE, so the delete
// is also the revocation: a token whose row is gone fails verification on its next request. The
// activities it wrote keep their history with the client reference set to null.
export async function deleteClient(clientId: string) {
  const { count } = await prisma.mcpOAuthClient.deleteMany({
    where: { clientId },
  });
  if (count === 0) throw clientNotFound();
}

// NOTE: fazer-ai/projects#648. The tokens are the instance's to the operator (`requireOperator`), every
// organization's alike: through the instance's transaction, since the operator's session is in
// organization 1 and row-level security would hide the others.
const TOKEN_INCLUDE = {
  client: { select: { name: true } },
  agent: {
    select: {
      handle: true,
      owner: { select: { handle: true, email: true } },
    },
  },
} as const;

function tokenDto(
  r: Prisma.McpOAuthAccessTokenGetPayload<{ include: typeof TOKEN_INCLUDE }>,
) {
  return {
    id: r.id.toString(),
    clientId: r.clientId,
    clientName: r.client.name,
    agentId: r.agentId.toString(),
    agentHandle: r.agent.handle,
    ownerHandle: r.agent.owner?.handle ?? null,
    ownerEmail: r.agent.owner?.email ?? null,
    scopes: r.scopes,
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
  };
}

export type McpTokenDto = ReturnType<typeof tokenDto>;

// NOTE: fazer-ai/projects#985 (docs/pagination.md). The live access tokens (neither revoked nor
// expired), newest first, by page number, with no ceiling past the page: the count and the rows from
// one snapshot, the cutoff taken once the transaction holds its connection. `clientIds` narrows them to
// those clients (the Admin page asks for the clients it shows), through the partial index on the
// client and the creation of the tokens not revoked.
export async function listActiveTokens(
  options: PageRequest & { clientIds?: string[]; now?: Date } = {},
): Promise<OffsetPage<McpTokenDto>> {
  const pageSize = readPageSize(options.pageSize, MCP_TOKENS_PAGE_SIZE);
  return instanceTransaction(
    async (tx) => {
      const now = options.now ?? new Date();
      const where = {
        revokedAt: null,
        expiresAt: { gt: now },
        ...(options.clientIds ? { clientId: { in: options.clientIds } } : {}),
      };
      const page = await offsetPage({
        page: options.page,
        pageSize,
        count: () => tx.mcpOAuthAccessToken.count({ where }),
        read: (window) =>
          tx.mcpOAuthAccessToken.findMany({
            where,
            include: TOKEN_INCLUDE,
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            ...window,
          }),
      });
      return { ...page, items: page.items.map(tokenDto) };
    },
    {
      isolationLevel: "RepeatableRead",
      ...SNAPSHOT_READ_LIMITS,
      lockWaitsFromTimeout: true,
    },
  );
}

// NOTE: Revoking one access token would be undone by the client's next refresh, so this cuts the
// whole agent+client pair, same as a disconnect minus forgetting the approval.
export async function revokeTokenById(id: bigint) {
  return instanceTransaction(async (tx) => {
    const row = await tx.mcpOAuthAccessToken.findUnique({
      where: { id },
      select: { agentId: true, clientId: true },
    });
    if (!row) {
      throw new McpServiceError(
        404,
        translate("errors.mcpTokenNotFound", "MCP token not found"),
      );
    }
    return revokeAgentClientTokens(tx, row.agentId, row.clientId);
  });
}
