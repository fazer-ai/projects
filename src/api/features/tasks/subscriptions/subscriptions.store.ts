import type {
  SubscriptionReason,
  UserKind,
} from "@/../generated/prisma/client";
import {
  type ActorVia,
  recordActivities,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import { ACTIVE_USER_WHERE } from "@/api/features/core/principals/active-user";
import {
  AVATAR_SELECT,
  type AvatarSource,
  avatarUrlOf,
  type OwnerSource,
  type OwnerView,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import type prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: The subscription primitives every writer shares (a task's create and patch, a comment, the
// subscription routes), with no knowledge of what the entity is. A subscription is one row per
// person and entity whose `reasons` accumulate; the visibility of the entity is the caller's to
// check, and the fase-2 dispatcher checks it again when it delivers.

export interface SubscribedEntity {
  type: "TASK" | "PROJECT";
  id: bigint;
}

export interface SubscriptionChange {
  userId: bigint;
  reason: SubscriptionReason;
  before: SubscriptionReason[] | null;
  after: SubscriptionReason[];
}

// NOTE: A single write (a comment, a task create or patch) often grants several REASONS to
// overlapping people in separate statements (COMMENTER then MENTIONED; AUTHOR then ASSIGNEE then
// MENTIONED), each its own `ON CONFLICT` upsert. Two such writes that name each other's people (A
// comments mentioning B while B concurrently comments mentioning A) take those rows in the
// opposite order across their two statements and deadlock; there is no row to lock FOR UPDATE
// ahead of time when the subscription does not exist yet, and even an existing pair can deadlock
// across two unordered multi-row upserts. Same shape as `PROJECT_TREE_LOCK_KEY` and
// `TASK_LINK_TREE_LOCK_KEY`: one advisory lock around the whole grant, so the second writer waits
// for the first to commit instead of racing it for the same rows in a different order.
export const SUBSCRIPTION_LOCK_KEY = 727_503;

// NOTE: Adds `reason` to each person's subscription, creating it when there is none. One statement,
// `ON CONFLICT`, so two writers subscribing the same person at once cannot collide on the primary
// key, and a reason the person already has changes nothing and is not returned: only real changes
// come back, in the order the ids were given, for the caller to record.
export async function addSubscriptions(
  tx: TransactionClient,
  // NOTE: The writing principal's organization, stamped on every subscription the call creates.
  orgId: bigint,
  entity: SubscribedEntity,
  userIds: readonly bigint[],
  reason: SubscriptionReason,
): Promise<SubscriptionChange[]> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return [];
  // NOTE: $executeRaw (not $queryRaw): pg_advisory_xact_lock returns `void`, which $queryRaw
  // cannot deserialize (measured: "Failed to deserialize column of type 'void'").
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${SUBSCRIPTION_LOCK_KEY}::bigint)`;
  const rows = await tx.$queryRaw<
    Array<{ userId: bigint; reasons: SubscriptionReason[] }>
  >`
    INSERT INTO "entity_subscriptions" ("entity_type", "entity_id", "user_id", "reasons", "org_id", "updated_at")
    SELECT ${entity.type}::"EntityType", ${entity.id}, "u", ARRAY[${reason}::"SubscriptionReason"], ${orgId}, CURRENT_TIMESTAMP
    FROM unnest(${unique}::bigint[]) AS "u"
    ON CONFLICT ("entity_type", "entity_id", "user_id") DO UPDATE
      SET "reasons" = array_append("entity_subscriptions"."reasons", ${reason}::"SubscriptionReason"),
          "updated_at" = CURRENT_TIMESTAMP
      WHERE NOT (${reason}::"SubscriptionReason" = ANY("entity_subscriptions"."reasons"))
    RETURNING "user_id" AS "userId", "reasons"::text[] AS "reasons"
  `;
  const byUser = new Map(rows.map((row) => [row.userId, row.reasons]));
  return unique.flatMap((userId) => {
    const after = byUser.get(userId);
    if (!after) return [];
    return [
      {
        userId,
        reason,
        before: after.length > 1 ? after.slice(0, -1) : null,
        after,
      },
    ];
  });
}

// NOTE: Unsubscribing drops the row whatever its reasons. `null` when there was nothing to drop.
export async function removeSubscription(
  tx: TransactionClient,
  entity: SubscribedEntity,
  userId: bigint,
): Promise<SubscriptionReason[] | null> {
  const [row] = await tx.$queryRaw<Array<{ reasons: SubscriptionReason[] }>>`
    DELETE FROM "entity_subscriptions"
    WHERE "entity_type" = ${entity.type}::"EntityType" AND "entity_id" = ${entity.id} AND "user_id" = ${userId}
    RETURNING "reasons"::text[] AS "reasons"
  `;
  return row?.reasons ?? null;
}

export interface SubscriptionActor {
  actorId: bigint;
  via: ActorVia;
  orgId: bigint;
}

// NOTE: fazer-ai/projects#736. Someone put on, or taken off, the list by hand by another person: the only
// subscription changes the task's activity shows (`listTaskActivity`), which reads this mark.
function byAnother(
  byHand: boolean,
  userId: bigint,
  actor: SubscriptionActor,
): { byAnother?: true } {
  return byHand && userId !== actor.actorId ? { byAnother: true } : {};
}

// NOTE: One `subscription.added` per reason a person gained, on the entity they follow, with the
// person in `meta.userId`: `before` is null when the subscription is new. `recordActivities`, not
// `recordActivity` in a loop: a comment or a description mentioning hundreds of people would
// otherwise hold the FIRST row's commit hostage to the whole loop, long enough to cross
// `CHANGES_VISIBILITY_DELAY_MS` and let /changes skip it (docs/api.md's own rule for this exact
// shape: a membership write touching many users).
export async function recordSubscriptionChanges(
  tx: TransactionClient,
  entity: SubscribedEntity,
  changes: readonly SubscriptionChange[],
  actor: SubscriptionActor,
): Promise<void> {
  await recordActivities(
    tx,
    changes.map((change) => ({
      orgId: actor.orgId,
      entityType: entity.type,
      entityId: entity.id,
      actorId: actor.actorId,
      actorVia: actor.via,
      action: "subscription.added",
      before: change.before === null ? undefined : { reasons: change.before },
      after: { reasons: change.after },
      meta: {
        userId: change.userId.toString(),
        reason: change.reason,
        // NOTE: whoever already followed the task was not put on its list by this.
        ...byAnother(
          change.reason === "MANUAL" && change.before === null,
          change.userId,
          actor,
        ),
      },
    })),
  );
}

export async function recordSubscriptionRemoved(
  tx: TransactionClient,
  entity: SubscribedEntity,
  userId: bigint,
  reasons: readonly SubscriptionReason[],
  actor: SubscriptionActor,
): Promise<void> {
  await recordActivity(tx, {
    orgId: actor.orgId,
    entityType: entity.type,
    entityId: entity.id,
    actorId: actor.actorId,
    actorVia: actor.via,
    action: "subscription.removed",
    before: { reasons },
    meta: { userId: userId.toString(), ...byAnother(true, userId, actor) },
  });
}

export interface Subscriber {
  user: {
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
    avatarUrl: string | null;
    owner: OwnerView | null;
  };
  reason: SubscriptionReason;
  reasons: SubscriptionReason[];
  createdAt: string;
}

const SUBSCRIBER_SELECT = {
  reasons: true,
  createdAt: true,
  user: { select: { id: true, handle: true, name: true, ...AVATAR_SELECT } },
} as const;

interface SubscriberRow {
  reasons: SubscriptionReason[];
  createdAt: Date;
  user: { id: bigint; handle: string; name: string | null } & AvatarSource &
    OwnerSource;
}

// NOTE: `reason` is the most recent of `reasons`: why the person is subscribed, as of the last
// thing that subscribed them.
function serializeSubscriber(row: SubscriberRow): Subscriber {
  return {
    user: {
      id: row.user.id.toString(),
      handle: row.user.handle,
      name: row.user.name,
      kind: row.user.kind,
      avatarUrl: avatarUrlOf(row.user),
      owner: ownerOf(row.user),
    },
    reason: row.reasons.at(-1) as SubscriptionReason,
    reasons: row.reasons,
    createdAt: row.createdAt.toISOString(),
  };
}

// NOTE: Active people only, like `/people`: a deactivated account receives nothing, and comes back
// with its subscriptions intact if it is reactivated.
export async function listSubscribers(
  db: TransactionClient | typeof prisma,
  entity: SubscribedEntity,
): Promise<Subscriber[]> {
  const rows = await db.entitySubscription.findMany({
    where: {
      entityType: entity.type,
      entityId: entity.id,
      user: ACTIVE_USER_WHERE,
    },
    orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
    select: SUBSCRIBER_SELECT,
  });
  return rows.map(serializeSubscriber);
}

export async function readSubscriber(
  db: TransactionClient | typeof prisma,
  entity: SubscribedEntity,
  userId: bigint,
): Promise<Subscriber | null> {
  const row = await db.entitySubscription.findUnique({
    where: {
      entityType_entityId_userId: {
        entityType: entity.type,
        entityId: entity.id,
        userId,
      },
    },
    select: SUBSCRIBER_SELECT,
  });
  return row ? serializeSubscriber(row) : null;
}
