import { randomBytes } from "node:crypto";
import type { OAuthResource, Prisma } from "@/../generated/prisma/client";
import { visibilityUserIdOf } from "@/api/features/core/principals/principals.service";
import {
  viewerOf,
  visibleWhere,
} from "@/api/features/tasks/projects/projects.service";
import type { Principal, Scope } from "@/api/lib/auth";
import { decryptJson, encryptJson } from "@/api/lib/crypto";
import { SessionEndedError } from "@/api/lib/errors";
import { holdIssuingSession } from "@/api/lib/issuing-session";
import {
  assertOutboundUrl,
  type OutboundPolicy,
  OutboundUrlError,
  type OutboundUrlProblem,
} from "@/api/lib/outbound-url";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { organizationRoleOf } from "@/shared/organizations";
import {
  WEBHOOKS_PER_PERSON,
  type WebhookAttemptError,
  type WebhookEvent,
  type WebhookStop,
} from "@/shared/webhooks";

// NOTE: fazer-ai/projects#684 (docs/webhooks.md). The webhooks of one person in one organization: who may
// touch them, what they look like on the wire, and whether the credential that made one still stands.
// What is sent, and when, is webhooks.delivery.ts.

export class WebhookNotFoundError extends Error {
  constructor(readonly what: "webhook" | "delivery" = "webhook") {
    super(`${what} not found`);
  }
}

// NOTE: an agent that may not read would be handed here what its own requests are refused.
export class WebhookReadScopeError extends Error {}

export class WebhookConflictError extends Error {
  constructor(readonly rule: "limit" | "off" | "stopped" | "not_failed") {
    super(`webhook refused: ${rule}`);
  }
}

export class WebhookInputError extends Error {
  constructor(readonly rule: `url_${OutboundUrlProblem}` | "project") {
    super(`webhook refused: ${rule}`);
  }
}

export function webhookPolicy(): OutboundPolicy {
  return {
    production: config.env === "production",
    allowedHosts: config.webhookAllowedHosts,
  };
}

// NOTE: resolves a name, so it runs before a write's transaction, never inside it.
export async function checkWebhookUrl(raw: string): Promise<string> {
  try {
    return (await assertOutboundUrl(raw, webhookPolicy())).url.href;
  } catch (error) {
    if (error instanceof OutboundUrlError)
      throw new WebhookInputError(`url_${error.problem}`);
    throw error;
  }
}

export const newWebhookSecret = () =>
  `whsec_${randomBytes(32).toString("base64")}`;

export const WEBHOOK_SELECT = {
  id: true,
  orgId: true,
  ownerId: true,
  url: true,
  events: true,
  enabled: true,
  createdAt: true,
  updatedAt: true,
  agentId: true,
  keyId: true,
  oauthClientId: true,
  oauthResource: true,
  projectId: true,
  agent: {
    select: { id: true, handle: true, name: true, deactivatedAt: true },
  },
  key: { select: { revokedAt: true, expiresAt: true } },
  oauthClient: { select: { clientId: true, name: true } },
  project: {
    select: {
      number: true,
      title: true,
      mergedInto: { select: { id: true, number: true, title: true } },
    },
  },
} satisfies Prisma.WebhookSelect;

export type WebhookRow = Prisma.WebhookGetPayload<{
  select: typeof WEBHOOK_SELECT;
}>;

// NOTE: what an app's connection still grants: the scopes of its refresh tokens that are neither spent,
// revoked nor past their end, for the one resource the webhook was made through. Never the approval's: it
// remembers what was approved and outlives the seven days of a connection with `admin`. Empty once the
// connection ended.
export async function connectionScopes(
  db: TransactionClient,
  row: WebhookRow,
  now: Date,
): Promise<Scope[]> {
  if (row.agentId === null || !row.oauthClient || !row.oauthResource) return [];
  const grants = await db.mcpOAuthRefreshToken.findMany({
    where: {
      orgId: row.orgId,
      agentId: row.agentId,
      clientId: row.oauthClient.clientId,
      resource: row.oauthResource,
      rotatedAt: null,
      revokedAt: null,
      expiresAt: { gt: now },
    },
    select: { scopes: true },
  });
  return [...new Set(grants.flatMap((grant) => grant.scopes))];
}

// NOTE: whether the credential a webhook was made with still stands. A key that leaked must not go on
// sending once it is revoked, so the webhook ends with the credential, not with the agent.
export async function stopsOf(
  db: TransactionClient,
  rows: readonly WebhookRow[],
  now = new Date(),
): Promise<Map<bigint, WebhookStop>> {
  const stops = new Map<bigint, WebhookStop>();
  for (const row of rows) {
    if (row.agentId === null) continue;
    if (row.agent?.deactivatedAt) stops.set(row.id, "agent_deactivated");
    else if (row.oauthResource !== null) {
      if ((await connectionScopes(db, row, now)).length === 0)
        stops.set(row.id, "connection_ended");
    } else if (
      !row.key ||
      row.key.revokedAt ||
      (row.key.expiresAt && row.key.expiresAt <= now)
    )
      stops.set(row.id, "api_key_ended");
  }
  return stops;
}

// NOTE: a project merged into another gave it its tasks and what was inside, so the filter follows.
export function filterOf(row: WebhookRow) {
  if (row.projectId === null || row.project === null) return null;
  const { mergedInto, number, title } = row.project;
  return mergedInto ?? { id: row.projectId, number, title };
}

function serialize(
  row: WebhookRow,
  stop: WebhookStop | undefined,
  seen: ReadonlySet<bigint>,
) {
  const filter = filterOf(row);
  return {
    id: row.id.toString(),
    url: row.url,
    events: row.events as WebhookEvent[],
    project: filter
      ? {
          id: filter.number.toString(),
          // NOTE: the filter stays when the project goes out of the reader's sight, its name does not.
          title: seen.has(filter.id) ? filter.title : null,
        }
      : null,
    // NOTE: one whose credential ended reads as off, which is what it is, and turning it on is what
    // gives it to whoever does.
    enabled: row.enabled && stop === undefined,
    stopped: stop ?? null,
    createdBy: row.agent
      ? {
          id: row.agent.id.toString(),
          handle: row.agent.handle,
          name: row.agent.name,
          app: row.oauthClient?.name ?? null,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export type WebhookView = ReturnType<typeof serialize>;

async function viewsOf(
  db: TransactionClient,
  principal: Principal,
  rows: readonly WebhookRow[],
): Promise<WebhookView[]> {
  const stops = await stopsOf(db, rows);
  const filters = rows.flatMap((row) => filterOf(row)?.id ?? []);
  const seen =
    filters.length === 0
      ? []
      : await db.project.findMany({
          where: {
            AND: [{ id: { in: filters } }, visibleWhere(viewerOf(principal))],
          },
          select: { id: true },
        });
  const ids = new Set(seen.map((project) => project.id));
  return rows.map((row) => serialize(row, stops.get(row.id), ids));
}

async function viewOf(
  db: TransactionClient,
  principal: Principal,
  row: WebhookRow,
): Promise<WebhookView> {
  const [view] = await viewsOf(db, principal, [row]);
  return view as WebhookView;
}

const mine = (principal: Principal) => ({
  orgId: principal.orgId,
  ownerId: visibilityUserIdOf(principal),
});

export async function listWebhooks(
  principal: Principal,
): Promise<WebhookView[]> {
  const rows = await prisma.webhook.findMany({
    where: mine(principal),
    orderBy: { id: "asc" },
    select: WEBHOOK_SELECT,
  });
  return viewsOf(prisma, principal, rows);
}

export async function webhookOf(
  db: TransactionClient,
  principal: Principal,
  id: bigint,
  { lock = false }: { lock?: boolean } = {},
): Promise<WebhookRow> {
  // NOTE: not FOR UPDATE, which the dispatcher reads as a webhook on its way out
  // (`queueWebhookDeliveries`): an edit at that moment would lose the event.
  if (lock)
    await db.$queryRaw`SELECT 1 FROM webhooks WHERE id = ${id} FOR NO KEY UPDATE`;
  const row = await db.webhook.findFirst({
    where: { id, ...mine(principal) },
    select: WEBHOOK_SELECT,
  });
  if (!row) throw new WebhookNotFoundError();
  return row;
}

async function projectIdOf(
  db: TransactionClient,
  principal: Principal,
  number: bigint,
): Promise<bigint> {
  const project = await db.project.findFirst({
    where: { AND: [{ number }, visibleWhere(viewerOf(principal))] },
    select: { id: true },
  });
  if (!project) throw new WebhookInputError("project");
  return project.id;
}

// NOTE: whoever makes a webhook, turns on one that stopped, or as an agent sends it elsewhere, is who it
// sends for from then on.
function heldBy(principal: Principal) {
  const agent = principal.user.kind === "AGENT";
  return {
    agentId: agent ? principal.user.id : null,
    keyId: agent ? principal.keyId : null,
    oauthClientId: agent ? (principal.oauthClientId ?? null) : null,
    oauthResource:
      agent && principal.oauthClientId != null ? resourceOf(principal) : null,
  };
}

// NOTE: the resource an app's token opened (`verifyAccessToken`).
const resourceOf = (principal: Principal): OAuthResource =>
  principal.via === "MCP" ? "MCP" : "REST";

// NOTE: an agent that points a webhook elsewhere, or learns its secret, takes it: what a webhook of the
// person, or of another credential, may read must never reach an address this one chose.
async function takenBy(
  tx: TransactionClient,
  principal: Principal,
  row: WebhookRow,
) {
  if (principal.user.kind !== "AGENT") return {};
  requireReader(principal);
  const holder = heldBy(principal);
  const same =
    row.agentId === holder.agentId &&
    row.keyId === holder.keyId &&
    row.oauthClientId === holder.oauthClientId &&
    row.oauthResource === holder.oauthResource;
  if (same) return {};
  // NOTE: one that had stopped is off, and only being turned on starts it again.
  const stopped = (await stopsOf(tx, [row])).size > 0;
  return stopped ? { ...holder, enabled: false } : holder;
}

function requireReader(principal: Principal): void {
  if (!principal.scopes.includes("read")) throw new WebhookReadScopeError();
}

export async function createWebhook(
  principal: Principal,
  input: {
    url: string;
    events: readonly WebhookEvent[];
    projectNumber?: bigint | null;
  },
  tx: TransactionClient,
): Promise<WebhookView & { secret: string }> {
  requireReader(principal);
  const { orgId, ownerId } = mine(principal);
  // NOTE: the address was looked up between the sign-in's check and here, for as long as its name takes to
  // answer. A proof of the person's address or their leaving the organization deletes their webhooks, so
  // both are asked again, holding the rows those take first: one made after them would go on sending.
  await holdIssuingSession(tx, {
    ownerId,
    agentId: principal.user.id,
    sessionPwd:
      principal.user.kind === "AGENT"
        ? undefined
        : (principal.sessionPwd ?? null),
  });
  if ((await organizationRoleOf(tx, orgId, ownerId)) === null)
    throw new SessionEndedError();
  // NOTE: one creation at a time per person and organization, or two would both count nine.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`webhooks:${orgId}:${ownerId}`}, 0))`;
  if (
    (await tx.webhook.count({ where: { orgId, ownerId } })) >=
    WEBHOOKS_PER_PERSON
  )
    throw new WebhookConflictError("limit");
  const secret = newWebhookSecret();
  const row = await tx.webhook.create({
    data: {
      orgId,
      ownerId,
      ...heldBy(principal),
      url: input.url,
      secret: encryptJson(secret),
      events: [...new Set(input.events)],
      projectId:
        input.projectNumber == null
          ? null
          : await projectIdOf(tx, principal, input.projectNumber),
    },
    select: WEBHOOK_SELECT,
  });
  return { ...(await viewOf(tx, principal, row)), secret };
}

// NOTE: what had not gone out when a webhook is turned off. One never tried is dropped; one that failed
// at least once stays in the history as a failure, to be sent again by hand.
export async function dropPending(
  db: TransactionClient,
  webhookId: bigint,
): Promise<void> {
  await db.webhookDelivery.deleteMany({
    where: { webhookId, status: "PENDING", attempts: { equals: [] } },
  });
  await db.webhookDelivery.updateMany({
    where: { webhookId, status: "PENDING" },
    data: { status: "FAILED" },
  });
}

export async function updateWebhook(
  principal: Principal,
  id: bigint,
  patch: {
    url?: string;
    events?: readonly WebhookEvent[];
    projectNumber?: bigint | null;
    enabled?: boolean;
  },
  tx: TransactionClient,
): Promise<{ before: WebhookView; after: WebhookView }> {
  const row = await webhookOf(tx, principal, id, { lock: true });
  const before = await viewOf(tx, principal, row);
  const revived = patch.enabled === true && before.stopped !== null;
  if (revived) requireReader(principal);
  if (patch.enabled === false && row.enabled) await dropPending(tx, row.id);
  const updated = await tx.webhook.update({
    where: { id: row.id },
    data: {
      url: patch.url,
      events: patch.events && [...new Set(patch.events)],
      projectId:
        patch.projectNumber == null
          ? patch.projectNumber
          : // NOTE: the filter it already has is kept, even by who no longer sees the project.
            patch.projectNumber === filterOf(row)?.number
            ? undefined
            : await projectIdOf(tx, principal, patch.projectNumber),
      enabled: patch.enabled,
      ...(revived
        ? heldBy(principal)
        : patch.url !== undefined && patch.url !== row.url
          ? await takenBy(tx, principal, row)
          : {}),
    },
    select: WEBHOOK_SELECT,
  });
  return { before, after: await viewOf(tx, principal, updated) };
}

export async function deleteWebhook(
  principal: Principal,
  id: bigint,
  tx: TransactionClient,
): Promise<WebhookView> {
  const row = await webhookOf(tx, principal, id, { lock: true });
  const before = await viewOf(tx, principal, row);
  await tx.webhook.delete({ where: { id: row.id } });
  return before;
}

export async function readWebhookSecret(
  principal: Principal,
  id: bigint,
): Promise<string> {
  const row = await prisma.webhook.findFirst({
    where: { id, ...mine(principal) },
    select: { secret: true },
  });
  if (!row) throw new WebhookNotFoundError();
  return decryptJson<string>(row.secret);
}

export async function rotateWebhookSecret(
  principal: Principal,
  id: bigint,
  tx: TransactionClient,
): Promise<{ before: WebhookView; after: WebhookView; secret: string }> {
  const row = await webhookOf(tx, principal, id, { lock: true });
  const before = await viewOf(tx, principal, row);
  const secret = newWebhookSecret();
  const updated = await tx.webhook.update({
    where: { id: row.id },
    data: {
      secret: encryptJson(secret),
      ...(await takenBy(tx, principal, row)),
    },
    select: WEBHOOK_SELECT,
  });
  return { before, after: await viewOf(tx, principal, updated), secret };
}

export interface WebhookAttempt {
  at: string;
  status: number | null;
  error: WebhookAttemptError | null;
  ms: number;
}

export const DELIVERY_SELECT = {
  id: true,
  eventId: true,
  type: true,
  status: true,
  entityType: true,
  entityNumber: true,
  attempts: true,
  nextAttemptAt: true,
  createdAt: true,
} satisfies Prisma.WebhookDeliverySelect;

export function serializeDelivery(
  row: Prisma.WebhookDeliveryGetPayload<{ select: typeof DELIVERY_SELECT }>,
) {
  return {
    id: row.id.toString(),
    eventId: row.eventId,
    type: row.type as WebhookEvent | "webhook.test",
    entity:
      row.entityType !== null && row.entityNumber !== null
        ? {
            type: row.entityType as "TASK" | "PROJECT",
            id: row.entityNumber.toString(),
          }
        : null,
    status: row.status.toLowerCase() as "pending" | "delivered" | "failed",
    attempts: row.attempts as unknown as WebhookAttempt[],
    nextAttemptAt:
      row.status === "PENDING" ? row.nextAttemptAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export type WebhookDeliveryView = ReturnType<typeof serializeDelivery>;

// NOTE: only what the owner was found to see. A row not prepared yet may be about something they
// cannot, and it says that something happened.
const shown = { preparedAt: { not: null } } as const;

export async function listDeliveries(
  principal: Principal,
  id: bigint,
  page: { limit: number; offset: number },
) {
  await webhookOf(prisma, principal, id);
  const where = { orgId: principal.orgId, webhookId: id, ...shown };
  const [rows, total] = await Promise.all([
    prisma.webhookDelivery.findMany({
      where,
      orderBy: { id: "desc" },
      take: page.limit,
      skip: page.offset,
      select: DELIVERY_SELECT,
    }),
    prisma.webhookDelivery.count({ where }),
  ]);
  return { data: rows.map(serializeDelivery), total, ...page };
}

// NOTE: queued, not sent here: the sender checks again what the owner may see before each attempt.
export async function redeliver(
  principal: Principal,
  id: bigint,
  deliveryId: bigint,
  tx: TransactionClient,
): Promise<WebhookDeliveryView> {
  const view = await viewOf(
    tx,
    principal,
    await webhookOf(tx, principal, id, { lock: true }),
  );
  if (view.stopped) throw new WebhookConflictError("stopped");
  if (!view.enabled) throw new WebhookConflictError("off");
  const where = {
    id: deliveryId,
    orgId: principal.orgId,
    webhookId: id,
    ...shown,
  };
  const { count } = await tx.webhookDelivery.updateMany({
    where: { ...where, status: "FAILED" },
    data: { status: "PENDING", tries: 0, nextAttemptAt: new Date() },
  });
  const row = await tx.webhookDelivery.findFirst({
    where,
    select: DELIVERY_SELECT,
  });
  if (!row) throw new WebhookNotFoundError("delivery");
  if (count === 0) throw new WebhookConflictError("not_failed");
  return serializeDelivery(row);
}
