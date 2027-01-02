import { createHmac, randomUUID } from "node:crypto";
import { Prisma } from "@/../generated/prisma/client";
import { readChange } from "@/api/features/core/activity/activity.service";
import { PRINCIPAL_USER_SELECT } from "@/api/features/core/principals/principals.service";
import { effectiveScopes } from "@/api/features/mcp/oauth/tokens";
import {
  connectionScopes,
  DELIVERY_SELECT,
  dropPending,
  filterOf,
  serializeDelivery,
  stopsOf,
  WEBHOOK_SELECT,
  type WebhookAttempt,
  WebhookConflictError,
  type WebhookDeliveryView,
  type WebhookRow,
  webhookOf,
  webhookPolicy,
} from "@/api/features/webhooks/webhooks.service";
import {
  type Principal,
  type Scope,
  scopesForApiKey,
  scopesForOrgRole,
} from "@/api/lib/auth";
import { inBackground } from "@/api/lib/background";
import { decryptJson } from "@/api/lib/crypto";
import { reportError } from "@/api/lib/error-reporting";
import logger from "@/api/lib/logger";
import { runInOrganization } from "@/api/lib/org-context";
import {
  assertOutboundUrl,
  fetchOutbound,
  OutboundUrlError,
} from "@/api/lib/outbound-url";
import prisma from "@/api/lib/prisma";
import { isDraining } from "@/api/lib/shutdown";
// NOTE: fazer-ai/projects#684. The queue is every organization's: what is due, who sends it and how it
// went are read and written through the system client, always by a row's id. What a body says is read
// through the app's client, inside the organization and for the person the webhook belongs to.
import systemPrisma from "@/api/lib/system-prisma";
import type { TransactionClient } from "@/api/lib/tx";
import config from "@/config";
import { organizationRoleOf } from "@/shared/organizations";
import {
  WEBHOOK_ATTEMPTS,
  WEBHOOK_HISTORY_DAYS,
  WEBHOOK_RETRY_SECONDS,
  WEBHOOK_TEST_EVENT,
  WEBHOOK_TIMEOUT_MS,
} from "@/shared/webhooks";

// NOTE: How an activity reaches an address (docs/webhooks.md, "Sending").
// 1. The dispatcher writes one row per webhook that asked for the action, in the transaction that
//    dispatches the activity (`queueWebhookDeliveries`). It judges nobody's access, and skips a webhook
//    being deleted at that moment, whose foreign key would fail every notification of the batch.
// 2. Every second a job hands each webhook with something due to a lane (`sendDueWebhooks`). The lanes
//    run OUTSIDE the job round, which waits for its handlers: a receiver that takes ten seconds to fail
//    would otherwise hold every notification and reminder behind it.
// 3. A lane holds its webhook by a lease and sends what is due, one at a time and oldest first. Before
//    each attempt it reads the change as the owner would read it now; what they cannot see is dropped.

// NOTE: lanes only wait on the network, so there are many more than there are connections.
export const WEBHOOK_LANES = 32;
const LANE_BUDGET_MS = 30_000;
// NOTE: past an attempt's timeout with room to spare. A process that died mid-attempt gives the webhook
// back when it runs out, and the attempt is made again under the same `webhook-id`.
const LEASE_MS = 60_000;

const RUNNING_ORGANIZATION = Prisma.sql`o.suspended_at IS NULL AND o.deleted_at IS NULL`;

// NOTE: a project put in another place of the same list is a `project.moved` too, as is each sibling that
// made room. The manual order is nobody's event here, a task's included (src/shared/webhooks.ts).
export async function queueWebhookDeliveries(
  tx: TransactionClient,
  activityIds: readonly bigint[],
  now: Date,
): Promise<void> {
  if (activityIds.length === 0) return;
  await tx.$executeRaw`
    INSERT INTO webhook_deliveries (org_id, webhook_id, activity_id, event_id, type, next_attempt_at)
    SELECT a.org_id, w.id, a.id, 'evt_' || replace(gen_random_uuid()::text, '-', ''), a.action, ${now}
    FROM activities a
    JOIN webhooks w ON w.org_id = a.org_id AND w.enabled AND a.action = ANY(w.events)
    JOIN organizations o ON o.id = a.org_id AND ${RUNNING_ORGANIZATION}
    WHERE a.id = ANY(${[...activityIds]}::bigint[])
      AND a.entity_type IN ('TASK', 'PROJECT')
      AND NOT (a.action = 'project.moved'
        AND a.before->>'parentId' IS NOT DISTINCT FROM a.after->>'parentId')
      AND a.created_at >= w.created_at
    ORDER BY a.id, w.id
    FOR KEY SHARE OF w SKIP LOCKED
    ON CONFLICT (webhook_id, activity_id) DO NOTHING
  `;
}

interface Lease {
  id: bigint;
  seq: number;
}

async function claimWebhooks(limit: number, now: Date): Promise<Lease[]> {
  return systemPrisma.$queryRaw<Lease[]>`
    WITH due AS MATERIALIZED (
      SELECT w.id FROM webhooks w
      JOIN organizations o ON o.id = w.org_id AND ${RUNNING_ORGANIZATION}
      CROSS JOIN LATERAL (
        SELECT d.next_attempt_at FROM webhook_deliveries d
        WHERE d.webhook_id = w.id AND d.status = 'PENDING' AND d.next_attempt_at <= ${now}
        ORDER BY d.next_attempt_at, d.id LIMIT 1
      ) first
      WHERE w.leased_until IS NULL OR w.leased_until <= ${now}
      ORDER BY first.next_attempt_at, w.id
      LIMIT ${limit}
      FOR NO KEY UPDATE OF w SKIP LOCKED
    )
    UPDATE webhooks w
    SET lease_seq = w.lease_seq + 1, leased_until = ${new Date(now.getTime() + LEASE_MS)}
    FROM due WHERE w.id = due.id
    RETURNING w.id, w.lease_seq AS "seq"
  `;
}

// NOTE: who the webhook sends for, with the access they have NOW: the person by their role, an agent by
// what is left of its credential. Null when there is nobody to send for.
async function holderOf(row: WebhookRow, now: Date): Promise<Principal | null> {
  const owner = await systemPrisma.user.findUnique({
    where: { id: row.ownerId },
    select: { ...PRINCIPAL_USER_SELECT, deactivatedAt: true },
  });
  const role = await organizationRoleOf(systemPrisma, row.orgId, row.ownerId);
  if (!owner || owner.deactivatedAt || role === null) return null;
  const { deactivatedAt: _, ...person } = owner;
  if (row.agentId === null)
    return {
      user: person,
      via: "WEB",
      scopes: scopesForOrgRole(role),
      keyId: null,
      orgId: row.orgId,
    };
  const agent = await systemPrisma.user.findUnique({
    where: { id: row.agentId },
    select: PRINCIPAL_USER_SELECT,
  });
  if (!agent) return null;
  let scopes: Scope[];
  if (row.oauthClient) {
    scopes = effectiveScopes(
      await connectionScopes(systemPrisma, row, now),
      role,
    );
  } else {
    const key =
      row.keyId === null
        ? null
        : await systemPrisma.apiKey.findUnique({
            where: { id: row.keyId },
            select: { scopes: true, expiresAt: true },
          });
    scopes = key ? scopesForApiKey(key.scopes, role, key.expiresAt) : [];
  }
  return scopes.includes("read")
    ? {
        user: agent,
        via: "API_KEY",
        scopes,
        keyId: row.keyId,
        orgId: row.orgId,
      }
    : null;
}

const objectOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};

const idIn = (value: unknown, key: string): bigint[] => {
  const id = objectOf(value)[key];
  return typeof id === "string" && /^\d+$/.test(id) ? [BigInt(id)] : [];
};

// NOTE: whether the change happened inside the webhook's project or under it, as the tree was then: a
// task completed and moved right after was completed where it was. Every move is an activity (a task
// restored from the trash may come back elsewhere too), so the
// first one after this row says where the thing was until then. A task or a project that moved counts for
// where it left too, or the receiver would never hear that it is gone.
async function inProject(
  projectIds: readonly bigint[],
  activityId: bigint,
): Promise<boolean> {
  const row = await prisma.activity.findUnique({
    where: { id: activityId },
    select: { entityType: true, entityId: true, before: true, meta: true },
  });
  if (!row) return false;
  const from =
    row.entityType === "TASK"
      ? [
          ...(await taskProjectAt(row.entityId, activityId, row.meta)),
          ...idIn(row.before, "projectId"),
        ]
      : [row.entityId, ...idIn(row.before, "parentId")];
  const [found] = await prisma.$queryRaw<unknown[]>`
    WITH RECURSIVE up AS (
      SELECT unnest(${from}::bigint[]) AS id
      UNION
      SELECT CASE WHEN moved.id IS NULL THEN p.parent_id ELSE moved.parent_id END
      FROM up
      JOIN projects p ON p.id = up.id
      LEFT JOIN LATERAL (
        SELECT a.id, (a.before->>'parentId')::bigint AS parent_id FROM activities a
        WHERE a.entity_type = 'PROJECT' AND a.entity_id = p.id AND a.id > ${activityId}
          AND a.action = 'project.moved' AND jsonb_exists(a.before, 'parentId')
        ORDER BY a.id LIMIT 1
      ) moved ON true
    )
    SELECT 1 FROM up WHERE id = ANY(${[...projectIds]}::bigint[]) LIMIT 1
  `;
  return found !== undefined;
}

async function taskProjectAt(
  taskId: bigint,
  activityId: bigint,
  meta: Prisma.JsonValue,
): Promise<bigint[]> {
  const [later] = await prisma.$queryRaw<{ projectId: bigint }[]>`
    SELECT (a.before->>'projectId')::bigint AS "projectId" FROM activities a
    WHERE a.entity_type = 'TASK' AND a.entity_id = ${taskId} AND a.id > ${activityId}
      AND a.action IN ('task.moved', 'task.restored') AND jsonb_exists(a.before, 'projectId')
    ORDER BY a.id LIMIT 1
  `;
  if (later) return [later.projectId];
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { projectId: true },
  });
  return task ? [task.projectId] : idIn(meta, "projectId");
}

type Change = NonNullable<Awaited<ReturnType<typeof readChange>>>;

async function organizationOnWire(orgId: bigint) {
  const org = await systemPrisma.organization.findUniqueOrThrow({
    where: { id: orgId },
    select: { slug: true, name: true },
  });
  return { slug: org.slug, name: org.name };
}

interface Entity {
  type: string;
  id: string;
  url: string;
  title?: string | null;
  assignees?: { id: string; handle: string }[];
}

interface Told {
  body: string;
  entity: Entity | null;
}

// NOTE: what `/changes` leaves for the reader to look up, which a receiver would otherwise call back
// for: what the change is about, and who a person's id is.
async function describe(
  change: Change,
  activityId: bigint,
  slug: string,
): Promise<{ entity: Entity; [field: string]: unknown }> {
  const task = change.entityType === "TASK";
  const entity = {
    type: change.entityType,
    id: change.entityId,
    url: `${config.publicUrl}/${slug}/${task ? "t" : "p"}/${change.entityId}`,
  };
  if (change.redacted) return { entity };
  const { entityId } = await prisma.activity.findUniqueOrThrow({
    where: { id: activityId },
    select: { entityId: true },
  });
  if (!task) {
    const project = await prisma.project.findUnique({
      where: { id: entityId },
      select: { title: true },
    });
    return { entity: { ...entity, title: project?.title ?? null } };
  }
  const row = await prisma.task.findUnique({
    where: { id: entityId },
    select: {
      title: true,
      assignees: {
        orderBy: { userId: "asc" },
        select: { user: { select: { id: true, handle: true } } },
      },
    },
  });
  const named =
    change.action === "task.assigned" || change.action === "task.unassigned"
      ? idIn(change.meta, "userId")
      : [];
  const person =
    named.length === 0
      ? null
      : await prisma.user.findUnique({
          where: { id: named[0] },
          select: { id: true, handle: true },
        });
  const onWire = (who: { id: bigint; handle: string }) => ({
    id: who.id.toString(),
    handle: who.handle,
  });
  return {
    entity: {
      ...entity,
      title: row?.title ?? null,
      assignees: row?.assignees.map(({ user }) => onWire(user)) ?? [],
    },
    ...(person ? { person: onWire(person) } : {}),
  };
}

const envelope = (
  eventId: string,
  type: string,
  occurredAt: string,
  rest: Record<string, unknown>,
) => JSON.stringify({ version: 1, id: eventId, type, occurredAt, ...rest });

export function signWebhook(
  secret: string,
  id: string,
  timestamp: number,
  body: string,
): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

const isCertificate = (error: unknown): boolean =>
  /CERT|SSL|TLS/i.test(
    `${(error as { code?: unknown })?.code ?? ""} ${(error as Error)?.message ?? ""}`,
  );

async function post(
  webhook: { url: string; secret: string },
  eventId: string,
  body: string,
): Promise<WebhookAttempt> {
  const started = Date.now();
  const timeout = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS);
  const ended = (
    status: number | null,
    error: WebhookAttempt["error"],
  ): WebhookAttempt => ({
    at: new Date(started).toISOString(),
    status,
    error,
    ms: Date.now() - started,
  });
  try {
    const target = await assertOutboundUrl(webhook.url, webhookPolicy());
    const timestamp = Math.floor(started / 1000);
    const response = await fetchOutbound(target, {
      method: "POST",
      body,
      signal: timeout,
      headers: {
        "content-type": "application/json",
        "user-agent": "fazer.ai-projects-webhooks",
        "webhook-id": eventId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signWebhook(
          decryptJson<string>(webhook.secret),
          eventId,
          timestamp,
          body,
        ),
      },
    });
    await response.body?.cancel().catch(() => {});
    return ended(
      response.status,
      response.ok
        ? null
        : response.status >= 300 && response.status < 400
          ? "redirect"
          : "status",
    );
  } catch (error) {
    if (error instanceof OutboundUrlError)
      return ended(
        null,
        error.problem === "unresolvable"
          ? "address_unknown"
          : "address_refused",
      );
    if (timeout.aborted) return ended(null, "timeout");
    return ended(null, isCertificate(error) ? "certificate" : "network");
  }
}

// NOTE: up to a tenth more, so receivers that failed together are not tried together.
function waitAfter(tries: number): number {
  const seconds = WEBHOOK_RETRY_SECONDS[tries - 1] ?? 0;
  return Math.round(seconds * 1000 * (1 + Math.random() / 10));
}

type Due = {
  id: bigint;
  activityId: bigint | null;
  eventId: string;
  type: string;
  body: string | null;
  tries: number;
  attempts: Prisma.JsonValue;
};

// NOTE: a body written earlier, as far as its reader may still see it. One who left the audience still
// reads that it happened (`redacted`), never what was written while they were in it. One who lost sight
// of a part of it (the project a task came from, by its number) gets that part as `/changes` gives it now.
function toldNow(body: string, change: Change): string | null {
  const told = objectOf(JSON.parse(body));
  const data = objectOf(told.data);
  if (data.redacted === true) return body;
  if (change.redacted) return null;
  const { before, after, meta } = change;
  const now = { before, after, meta };
  const then = { before: data.before, after: data.after, meta: data.meta };
  return JSON.stringify(then) === JSON.stringify(now)
    ? body
    : JSON.stringify({ ...told, data: { ...data, ...now } });
}

// NOTE: the bytes to send, or null when the owner may not see the change now. The first time they can,
// the body is written and not rebuilt: a retry tells the same thing under the same id.
async function bodyFor(
  webhook: WebhookRow,
  due: Due,
  holder: Principal,
): Promise<Told | null> {
  const { activityId } = due;
  const kept = due.body === null ? null : { body: due.body, entity: null };
  if (activityId === null) return kept;
  return runInOrganization(webhook.orgId, webhook.ownerId, async () => {
    const change = await readChange(activityId, holder);
    if (!change) return null;
    if (kept) {
      const body = toldNow(kept.body, change);
      return body === null ? null : { ...kept, body };
    }
    // NOTE: the project itself too, for what happened before it was merged.
    const filter = filterOf(webhook);
    if (
      webhook.projectId !== null &&
      filter !== null &&
      !(await inProject([webhook.projectId, filter.id], activityId))
    )
      return null;
    const organization = await organizationOnWire(webhook.orgId);
    const described = await describe(change, activityId, organization.slug);
    return {
      entity: described.entity,
      body: envelope(due.eventId, due.type, change.at, {
        organization,
        ...described,
        data: change,
      }),
    };
  });
}

// NOTE: one due delivery of a leased webhook. False when nothing is left to do for it.
async function sendNext(lease: Lease, now: () => Date): Promise<boolean> {
  const renewed = await systemPrisma.$executeRaw`
    UPDATE webhooks SET leased_until = ${new Date(now().getTime() + LEASE_MS)}
    WHERE id = ${lease.id} AND lease_seq = ${lease.seq}
  `;
  if (renewed === 0) return false;
  const webhook = await systemPrisma.webhook.findUnique({
    where: { id: lease.id },
    select: {
      ...WEBHOOK_SELECT,
      secret: true,
      org: { select: { suspendedAt: true, deletedAt: true } },
    },
  });
  if (!webhook || webhook.org.suspendedAt || webhook.org.deletedAt)
    return false;
  const stopped = (await stopsOf(systemPrisma, [webhook], now())).size > 0;
  const holder = stopped ? null : await holderOf(webhook, now());
  if (!webhook.enabled || !holder) {
    // NOTE: nothing waits for one that stopped. That it stopped is never written: the same app connected
    // again starts it again, and the screen says why it stopped until then.
    await systemPrisma.$transaction((tx) => dropPending(tx, webhook.id));
    return false;
  }
  const due = await systemPrisma.webhookDelivery.findFirst({
    where: {
      webhookId: webhook.id,
      status: "PENDING",
      nextAttemptAt: { lte: now() },
    },
    orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      activityId: true,
      eventId: true,
      type: true,
      body: true,
      tries: true,
      attempts: true,
    },
  });
  if (!due) return false;
  const told = await bodyFor(webhook, due, holder);
  const pending = { id: due.id, status: "PENDING" } as const;
  if (told === null) {
    // NOTE: one already tried stays, whether or not its body was let go (an erased account's name).
    if ((due.attempts as unknown as WebhookAttempt[]).length === 0)
      await systemPrisma.webhookDelivery.deleteMany({ where: pending });
    else
      await systemPrisma.webhookDelivery.updateMany({
        where: pending,
        data: {
          status: "FAILED",
          attempts: [
            ...(due.attempts as unknown as WebhookAttempt[]),
            {
              at: now().toISOString(),
              status: null,
              error: "not_visible",
              ms: 0,
            },
          ] as unknown as Prisma.InputJsonValue,
        },
      });
    return true;
  }
  if (due.body === null)
    await systemPrisma.webhookDelivery.updateMany({
      where: pending,
      data: {
        body: told.body,
        preparedAt: now(),
        entityType: told.entity?.type,
        entityNumber: told.entity && BigInt(told.entity.id),
      },
    });
  const attempt = await post(webhook, due.eventId, told.body);
  const tries = due.tries + 1;
  const attempts = [
    ...(due.attempts as unknown as WebhookAttempt[]),
    attempt,
  ] as unknown as Prisma.InputJsonValue;
  if (attempt.error === null)
    // NOTE: whatever became of the row meanwhile (turned off mid-attempt), it was delivered.
    await systemPrisma.webhookDelivery.updateMany({
      where: { id: due.id },
      data: { status: "DELIVERED", body: null, tries, attempts },
    });
  else {
    const last = tries >= WEBHOOK_ATTEMPTS;
    const { count } = await systemPrisma.webhookDelivery.updateMany({
      where: pending,
      data: {
        tries,
        attempts,
        ...(last
          ? { status: "FAILED" }
          : { nextAttemptAt: new Date(now().getTime() + waitAfter(tries)) }),
      },
    });
    if (count === 0)
      await systemPrisma.webhookDelivery.updateMany({
        where: { id: due.id },
        data: { attempts },
      });
  }
  return true;
}

async function runLane(lease: Lease, now: () => Date): Promise<void> {
  const started = Date.now();
  try {
    while (
      !isDraining() &&
      Date.now() - started < LANE_BUDGET_MS &&
      (await sendNext(lease, now))
    );
  } catch (error) {
    logger.error(
      { err: error, webhookId: lease.id.toString() },
      "webhooks: a lane stopped",
    );
    reportError(error, { route: "webhooks lane" });
  } finally {
    await systemPrisma.$executeRaw`
      UPDATE webhooks SET leased_until = NULL
      WHERE id = ${lease.id} AND lease_seq = ${lease.seq}
    `.catch(() => {});
  }
}

let busy = 0;

// NOTE: answers once the lanes are started, never once they are done.
export async function sendDueWebhooks(
  now: () => Date = () => new Date(),
): Promise<number> {
  const free = WEBHOOK_LANES - busy;
  if (free <= 0 || isDraining()) return 0;
  const leases = await claimWebhooks(free, now());
  for (const lease of leases) {
    busy += 1;
    inBackground(async () => {
      try {
        await runLane(lease, now);
      } finally {
        busy -= 1;
      }
    });
  }
  return leases.length;
}

// NOTE: sent while the person waits, once, whether or not the webhook is on, and kept in the history with
// how it went.
export async function testWebhook(
  principal: Principal,
  id: bigint,
): Promise<WebhookDeliveryView> {
  const row = await webhookOf(prisma, principal, id);
  if ((await stopsOf(prisma, [row])).size > 0)
    throw new WebhookConflictError("stopped");
  const { secret } = await prisma.webhook.findUniqueOrThrow({
    where: { id: row.id },
    select: { secret: true },
  });
  const eventId = `evt_${randomUUID().replaceAll("-", "")}`;
  const at = new Date();
  const organization = await organizationOnWire(row.orgId);
  const body = envelope(eventId, WEBHOOK_TEST_EVENT, at.toISOString(), {
    organization,
    entity: null,
    data: null,
  });
  const attempt = await post({ url: row.url, secret }, eventId, body);
  const ok = attempt.error === null;
  return serializeDelivery(
    await prisma.webhookDelivery.create({
      data: {
        orgId: row.orgId,
        webhookId: row.id,
        eventId,
        type: WEBHOOK_TEST_EVENT,
        body: ok ? null : body,
        preparedAt: at,
        status: ok ? "DELIVERED" : "FAILED",
        tries: 1,
        attempts: [attempt] as unknown as Prisma.InputJsonValue,
      },
      select: DELIVERY_SELECT,
    }),
  );
}

export async function purgeOldDeliveries(now: Date): Promise<number> {
  const { count } = await systemPrisma.webhookDelivery.deleteMany({
    where: {
      createdAt: {
        lt: new Date(now.getTime() - WEBHOOK_HISTORY_DAYS * 86_400_000),
      },
    },
  });
  return count;
}
