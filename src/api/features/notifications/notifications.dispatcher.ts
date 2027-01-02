import type {
  EntityType,
  NotificationChannel,
  NotificationKind,
  UserRole,
} from "@/../generated/prisma/client";
import { ACTIVE_USER_WHERE } from "@/api/features/core/principals/active-user";
import {
  DISPATCH_LOCK_KEY,
  mentionHolders,
  retractCommentNotifications,
  supersedeUnseenComments,
} from "@/api/features/notifications/comment-retraction";
import {
  announceNotifications,
  announceTo,
  type CreatedNotification,
  createNotifications,
  type NotificationDraft,
  recipientViewer,
} from "@/api/features/notifications/notifications.service";
import {
  COMMENT_EXCERPT_LENGTH,
  excerptOf,
} from "@/api/features/tasks/comments/comments.service";
import { visibleWhere } from "@/api/features/tasks/projects/projects.service";
import { sweepReviews } from "@/api/features/tasks/reviews/reviews.service";
import { taskVisibleWhere } from "@/api/features/tasks/tasks/tasks.service";
import { queueWebhookDeliveries } from "@/api/features/webhooks/webhooks.delivery";
// NOTE: fazer-ai/projects#648 (docs/organizations.md, section 7.3). A batch claims the pending
// activities of every organization under one lock held to its commit (the comment retractions depend
// on it, Codex r5 on #429), so it runs on the system client; every row it writes names the
// activity's own organization (S3a), and the sweep of reviews it starts runs each task in its own.
import prisma from "@/api/lib/system-prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { formatInstant } from "@/shared/dates";
import { parseId } from "@/shared/ids";
import { organizationRoleOf } from "@/shared/organizations";

// The fan-out from the activity outbox to notifications (docs/notifications.md). It reads
// `activities WHERE dispatched_at IS NULL` (the partial index `activities_pending_idx` keeps that a
// scan of the tail), decides who hears about each one and on which channels, writes the rows and
// stamps `dispatched_at`, all in one transaction: a crash before the commit leaves the activities
// pending and the next pass redoes them. An activity is fanned out once (`fanned_out_at`, stamped in
// the same transaction and never cleared): a replay, `dispatched_at` reset by hand, creates nothing,
// not even for someone who subscribed or gained visibility since. Every row's dedupeKey also names
// the activity and the person.
//
// The rules:
// - `task.assigned`: the person assigned hears `assignment`; `agent_created` instead when an agent,
//   the person's default one included, created the task for them in that same request
//   (`meta.atCreation`), which is the signal R3 asks for.
// - a new mention, in a task's description (`task.created`, `task.updated`) or in a comment
//   (`comment.created`, `comment.updated`, which only carries the mentions an edit added): `mention`.
// - `comment.created`: every subscriber of the entity hears `comment`; a reply also the people in
//   its thread (`meta.threadUserIds`: the root's author and whoever replied), subscribed or not.
// - Never the actor. For this rule only, a person's DEFAULT agent is that person (it is the key their
//   own interactive sessions use), so it never notifies its owner; any other agent of theirs (an
//   n8n, a scheduled job) does, which is what makes "my automation created this for me" visible.
// - Only active humans, and only for what they can see right now: visibility is checked here, at
//   delivery, because membership changes after a mention was written. A comment deleted, or a task
//   sent to the trash (`taskVisibleWhere` leaves it out), before the dispatch notifies nobody.
// - A mention in a description carries the text around it (`mentionExcerpt`), like a comment's
//   first characters.
// - One notification per person, channel and activity: a subscriber who is also mentioned in the
//   same comment hears the mention, not both.
// - a review request (fazer-ai/projects#259): the activity names who hears of it
//   (`meta.notifyUserIds`: the approver when it is made or no longer needed, whoever asked when it
//   is approved or the approver loses the task) and which event it is, and they hear `review`. A
//   comment that asks for changes carries the same under `meta.review`, so the assignees and
//   whoever asked hear `review` from it, once, instead of a comment.
// - Never an imported activity (`actor_via = IMPORT`): an import replays history, nothing in it
//   happened now. The importer writes them already stamped; one that reaches a tick unstamped is
//   stamped with the rest and fans out to nobody (fazer-ai/projects#206).

export const DISPATCH_BATCH_SIZE = 200;

// NOTE: When one activity gives a person two reasons, the more specific wins.
const PRECEDENCE: Record<NotificationKind, number> = {
  review: 5,
  agent_created: 4,
  assignment: 3,
  mention: 2,
  comment: 1,
  reminder: 0,
  // NOTE: fazer-ai/projects#979: written by its own job, never from an activity.
  export_request: 0,
  // NOTE: fazer-ai/projects#1251: written by its own job (bug-reports.notices.ts), never from an activity.
  bug_report: 0,
  // NOTE: fazer-ai/projects#1374: written with the operator's reply or status change, never from an activity.
  bug_report_update: 0,
  // NOTE: fazer-ai/projects#843: written by its own job (storage-notices.ts), never from an activity.
  storage_threshold: 0,
  // NOTE: fazer-ai/projects#1671: written after the attempts (attempt-watch.ts), never from an activity.
  auth_burst: 0,
  // NOTE: fazer-ai/projects#1241: the only kind `task.merged_here` gives.
  merged: 0,
};

interface PendingActivity {
  id: bigint;
  entityType: EntityType;
  entityId: bigint;
  // NOTE: Null only for an identity activity, which notifies nobody; every notification is written
  // in its activity's organization.
  orgId: bigint | null;
  actorId: bigint | null;
  action: string;
  before: unknown;
  after: unknown;
  meta: unknown;
  // NOTE: Read by the batch only: `decide` is handed the activities not fanned out yet.
  fannedOut?: boolean;
  // NOTE: Read by the batch only: an imported activity is stamped and never fanned out.
  imported?: boolean;
  // NOTE: Read by the batch only (fazer-ai/projects#470): who subscribed by a mention after it.
  createdAt?: Date;
}

interface ActorInfo {
  id: bigint;
  kind: "HUMAN" | "AGENT";
  ownerId: bigint | null;
  isDefaultAgent: boolean;
}

interface Candidate {
  activity: PendingActivity;
  userId: bigint;
  kind: NotificationKind;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function idList(value: unknown): bigint[] {
  if (!Array.isArray(value)) return [];
  const ids: bigint[] = [];
  for (const item of value) {
    if (typeof item === "string" && /^\d+$/.test(item)) ids.push(BigInt(item));
  }
  return ids;
}

function idOf(value: unknown): bigint | null {
  return typeof value === "string" && /^\d+$/.test(value)
    ? BigInt(value)
    : null;
}

// NOTE: The person an actor acts as for the no-self rule: the owner for a default agent, the actor
// itself otherwise.
function effectiveActor(actor: ActorInfo | undefined): bigint | null {
  if (!actor) return null;
  if (actor.kind === "AGENT" && actor.isDefaultAgent && actor.ownerId !== null)
    return actor.ownerId;
  return actor.id;
}

const LEAD_BEFORE_MENTION = 60;

// NOTE: The text of a description around the recipient's first `@handle`, at most
// `COMMENT_EXCERPT_LENGTH` code points with the ellipses, cut at a word before the mention. A text
// where the handle is not found (it only sits in code, say) gives its first characters.
export function mentionExcerpt(text: string, handle: string): string {
  const chars = Array.from(text);
  const escaped = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(^|[^\\w@.-])@${escaped}(?![\\w-])`, "iu").exec(
    text,
  );
  if (!match) return excerptOf(text);
  const at = Array.from(
    text.slice(0, match.index + (match[1] ?? "").length),
  ).length;
  let start = Math.max(0, at - LEAD_BEFORE_MENTION);
  if (start > 0) {
    const space = chars.slice(start, at).findIndex((char) => /\s/.test(char));
    if (space >= 0) start += space + 1;
  }
  const head = start > 0 ? "…" : "";
  let end = start + COMMENT_EXCERPT_LENGTH - head.length;
  let tail = "";
  if (end < chars.length) {
    end -= 1;
    tail = "…";
  }
  return `${head}${chars.slice(start, end).join("")}${tail}`;
}

async function subscribersOf(
  tx: TransactionClient,
  entities: ReadonlyArray<{ type: EntityType; id: bigint }>,
): Promise<Map<string, bigint[]>> {
  const byEntity = new Map<string, bigint[]>();
  if (entities.length === 0) return byEntity;
  const rows = await tx.entitySubscription.findMany({
    where: {
      OR: entities.map((entity) => ({
        entityType: entity.type,
        entityId: entity.id,
      })),
    },
    select: { entityType: true, entityId: true, userId: true },
  });
  for (const row of rows) {
    const key = `${row.entityType}:${row.entityId}`;
    byEntity.set(key, [...(byEntity.get(key) ?? []), row.userId]);
  }
  return byEntity;
}

// NOTE: fazer-ai/projects#470 (Codex r3 and r4 on #473). The people a `comment.created` does not
// notify as subscribers, keyed `activity:user`, among those subscribed to the entity by nothing but a
// mention: whoever the comment named and an edit no longer does, and whoever subscribed after the
// comment was written (a mention added by a later edit, maybe removed again since). Both still hear
// of the comment by a mention while it names them.
async function unheardByMention(
  tx: TransactionClient,
  activities: readonly PendingActivity[],
  unnamed: Map<bigint, Set<bigint>>,
): Promise<Set<string>> {
  const created = activities.filter(
    (activity) => activity.action === "comment.created",
  );
  if (created.length === 0) return new Set();
  const rows = await tx.entitySubscription.findMany({
    where: {
      OR: created.map((activity) => ({
        entityType: activity.entityType,
        entityId: activity.entityId,
      })),
      reasons: { equals: ["MENTIONED"] },
    },
    select: { entityType: true, entityId: true, userId: true, createdAt: true },
  });
  const out = new Set<string>();
  for (const activity of created) {
    // NOTE: fazer-ai/projects#490. Someone in the reply's thread hears of it as a member of the
    // thread, not as a subscriber, so a subscription that only that mention made takes nothing away.
    const thread = new Set(idList(record(activity.meta).threadUserIds));
    for (const row of rows) {
      if (
        row.entityType !== activity.entityType ||
        row.entityId !== activity.entityId ||
        thread.has(row.userId)
      )
        continue;
      const late =
        activity.createdAt !== undefined && row.createdAt > activity.createdAt;
      if (late || unnamed.get(activity.id)?.has(row.userId))
        out.add(`${activity.id}:${row.userId}`);
    }
  }
  return out;
}

function candidatesOf(
  activity: PendingActivity,
  actor: ActorInfo | undefined,
  subscribers: Map<string, bigint[]>,
): Candidate[] {
  const after = record(activity.after);
  const before = record(activity.before);
  const meta = record(activity.meta);
  const out: Candidate[] = [];
  const push = (userIds: readonly bigint[], kind: NotificationKind) => {
    for (const userId of userIds) out.push({ activity, userId, kind });
  };
  switch (activity.action) {
    case "task.assigned": {
      const userId = idOf(meta.userId);
      if (userId === null) break;
      push(
        [userId],
        meta.atCreation === true && actor?.kind === "AGENT"
          ? "agent_created"
          : "assignment",
      );
      break;
    }
    case "task.created":
      push(idList(after.mentionUserIds), "mention");
      break;
    case "task.updated": {
      if (!("mentionUserIds" in after)) break;
      const previous = new Set(idList(before.mentionUserIds));
      push(
        idList(after.mentionUserIds).filter((id) => !previous.has(id)),
        "mention",
      );
      break;
    }
    case "comment.created":
      push(idList(meta.mentionedUserIds), "mention");
      push(
        subscribers.get(`${activity.entityType}:${activity.entityId}`) ?? [],
        "comment",
      );
      // NOTE: fazer-ai/projects#458. A reply also reaches the root's author and whoever replied in
      // the thread, followers of the entity or not.
      push(idList(meta.threadUserIds), "comment");
      push(idList(record(meta.review).notifyUserIds), "review");
      break;
    case "comment.updated":
      push(idList(meta.mentionedUserIds), "mention");
      break;
    // NOTE: fazer-ai/projects#1241. Every follower of the source, told once on the target, which is
    // the task they follow now.
    case "task.merged_here":
      push(idList(meta.notifyUserIds), "merged");
      break;
    case "review.requested":
    case "review.approved":
    case "review.canceled":
    case "review.cleared":
    case "review.reminded":
    case "review.nudged":
      push(idList(meta.notifyUserIds), "review");
      break;
  }
  return out;
}

interface TaskSnapshot {
  id: bigint;
  number: bigint;
  title: string;
  projectId: bigint;
  dueAt: Date | null;
  timezone: string;
  project: { id: bigint; number: bigint; title: string };
}

// NOTE: The recipients who may see each entity now, asked once per recipient over all the entities
// that concern them, with the same predicates every read of the API uses.
async function visibleTo(
  tx: TransactionClient,
  recipients: Map<bigint, UserRole>,
  wanted: Map<
    string,
    { userId: bigint; orgId: bigint; tasks: Set<bigint>; projects: Set<bigint> }
  >,
): Promise<Set<string>> {
  const visible = new Set<string>();
  for (const { userId, orgId, ...entities } of wanted.values()) {
    if (!recipients.has(userId)) continue;
    const viewer = recipientViewer(
      userId,
      await organizationRoleOf(tx, orgId, userId),
      orgId,
    );
    if (entities.tasks.size > 0) {
      const tasks = await tx.task.findMany({
        where: {
          AND: [{ id: { in: [...entities.tasks] } }, taskVisibleWhere(viewer)],
        },
        select: { id: true },
      });
      for (const task of tasks) visible.add(`${userId}:TASK:${task.id}`);
    }
    if (entities.projects.size > 0) {
      const projects = await tx.project.findMany({
        where: {
          AND: [{ id: { in: [...entities.projects] } }, visibleWhere(viewer)],
        },
        select: { id: true },
      });
      for (const project of projects)
        visible.add(`${userId}:PROJECT:${project.id}`);
    }
  }
  return visible;
}

// NOTE: fazer-ai/projects#259. What an activity says about a review request: on a review activity
// itself, or under `review` on the comment that asked for changes. Read from one place, whatever
// carried it (Codex r1 on fazer-ai/projects#277).
function reviewMetaOf(activity: PendingActivity): Record<string, unknown> {
  const meta = record(activity.meta);
  return activity.action.startsWith("review.") ? meta : record(meta.review);
}

type ReviewPerson = { id: bigint; handle: string; name: string | null };

// NOTE: who a request is with and who asked, as the notification will name them: a reminder has
// no actor, and "your request is still waiting" has to say with whom (the verifier on #277).
function reviewPartyIds(activity: PendingActivity): bigint[] {
  const { approverId, requestedById } = reviewMetaOf(activity);
  return [approverId, requestedById].flatMap((raw) => {
    const id = typeof raw === "string" ? parseId(raw) : null;
    return id === null ? [] : [id];
  });
}

function payloadFor(
  activity: PendingActivity,
  tasks: Map<bigint, TaskSnapshot>,
  projects: Map<bigint, { id: bigint; number: bigint; title: string }>,
  people: Map<bigint, ReviewPerson>,
): Record<string, unknown> {
  const meta = record(activity.meta);
  const excerpt = typeof meta.excerpt === "string" ? meta.excerpt : undefined;
  const { event, reviewId, approverId, requestedById } = reviewMetaOf(activity);
  const party = (raw: unknown) => {
    const person =
      typeof raw === "string" ? people.get(parseId(raw) ?? -1n) : undefined;
    return person
      ? { id: person.id.toString(), handle: person.handle, name: person.name }
      : undefined;
  };
  const review =
    typeof event === "string"
      ? {
          review: {
            event,
            ...(typeof reviewId === "string" ? { id: reviewId } : {}),
            approver: party(approverId),
            requestedBy: party(requestedById),
          },
        }
      : {};
  if (activity.entityType === "TASK") {
    const task = tasks.get(activity.entityId);
    if (!task) return {};
    // NOTE: the snapshot names the task and its project by number, their ids on the wire (S4b);
    // nothing on the server reads it back.
    return {
      task: {
        id: task.number.toString(),
        title: task.title,
        projectId: task.project.number.toString(),
      },
      project: {
        id: task.project.number.toString(),
        title: task.project.title,
      },
      ...(task.dueAt
        ? { dueAt: formatInstant(task.dueAt, task.timezone) }
        : {}),
      ...(excerpt !== undefined ? { excerpt } : {}),
      ...(typeof meta.commentId === "string"
        ? { commentId: meta.commentId }
        : {}),
      ...(activity.action === "task.merged_here" &&
      typeof meta.sourceNumber === "string"
        ? { mergedFrom: { id: meta.sourceNumber } }
        : {}),
      ...review,
    };
  }
  const project = projects.get(activity.entityId);
  return {
    ...(project
      ? { project: { id: project.number.toString(), title: project.title } }
      : {}),
    ...(excerpt !== undefined ? { excerpt } : {}),
    ...(typeof meta.commentId === "string"
      ? { commentId: meta.commentId }
      : {}),
  };
}

// NOTE: A mention in a description, from the description the activity recorded: the text around
// the recipient's handle.
function descriptionExcerpt(
  candidate: Candidate,
  recipient: { handle: string } | undefined,
): { excerpt?: string } {
  const { action } = candidate.activity;
  if (candidate.kind !== "mention" || !recipient) return {};
  if (action !== "task.created" && action !== "task.updated") return {};
  const description = record(candidate.activity.after).description;
  if (typeof description !== "string") return {};
  return { excerpt: mentionExcerpt(description, recipient.handle) };
}

// NOTE: fazer-ai/projects#259. An agent that is deactivated can no longer answer a review request,
// and neither can any agent of a person who is. The principals module is core and cannot import the
// reviews, so this rides the outbox like a timezone change does: the batch that holds the
// `agent.updated` names who was deactivated, and once it has committed their requests are ended in
// a transaction of their own (`sweepReviews`), whose `review.cleared` is the next pass's. Not inside
// the batch: its activities would wait uncommitted behind the rest of the batch, and the tabs
// showing those tasks could not be told (Codex r1 on #262). A pass that dies in between leaves the
// requests to the planner's sweep.
function deactivatedIn(activities: readonly PendingActivity[]): bigint[] {
  return activities
    .filter(
      (activity) =>
        activity.entityType === "USER" &&
        typeof record(activity.after).deactivatedAt === "string",
    )
    .map((activity) => activity.entityId);
}

// NOTE: Pure decision over what was read: which (person, kind) each activity yields, after the
// no-self rule, the recipient rules and the precedence. Exported for the unit suite.
export function decide(
  activities: readonly PendingActivity[],
  actors: Map<bigint, ActorInfo>,
  subscribers: Map<string, bigint[]>,
): Candidate[] {
  const best = new Map<string, Candidate>();
  for (const activity of activities) {
    const actor =
      activity.actorId === null ? undefined : actors.get(activity.actorId);
    const self = effectiveActor(actor);
    for (const candidate of candidatesOf(activity, actor, subscribers)) {
      if (candidate.userId === self || candidate.userId === activity.actorId)
        continue;
      const key = `${activity.id}:${candidate.userId}`;
      const current = best.get(key);
      if (!current || PRECEDENCE[candidate.kind] > PRECEDENCE[current.kind]) {
        best.set(key, candidate);
      }
    }
  }
  return [...best.values()];
}

// NOTE: The batch cut after every `comment.updated` and `comment.deleted` (see `fanOut`).
export function commentSegments(
  activities: readonly PendingActivity[],
): PendingActivity[][] {
  const segments: PendingActivity[][] = [];
  let current: PendingActivity[] = [];
  for (const activity of activities) {
    current.push(activity);
    if (
      activity.action === "comment.updated" ||
      activity.action === "comment.deleted"
    ) {
      segments.push(current);
      current = [];
    }
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

export interface DispatchResult {
  activities: number;
  created: CreatedNotification[];
  // NOTE: something was left pending on purpose (a full batch, or one cut at the segment budget).
  more: boolean;
}

// NOTE: Each comment edit or deletion closes a segment that costs its own round trips (the
// comment's notifications, its excerpt, the retraction), so a batch of 200 edits would outrun the
// transaction's time budget and roll back forever (Codex r7 on #429). A batch stops after this many
// segments; the rest stays pending, in order, for the next pass.
export const DISPATCH_SEGMENT_LIMIT = 16;
const DISPATCH_TIMEOUT_MS = 30_000;

export function withinSegmentBudget(
  activities: readonly PendingActivity[],
  maxSegments = DISPATCH_SEGMENT_LIMIT,
): PendingActivity[] {
  let segments = 0;
  for (const [index, activity] of activities.entries()) {
    if (activity.fannedOut || activity.imported) continue;
    if (
      activity.action !== "comment.updated" &&
      activity.action !== "comment.deleted"
    )
      continue;
    segments += 1;
    if (segments === maxSegments) return activities.slice(0, index + 1);
  }
  return [...activities];
}

// NOTE: Two passes take turns (Codex r5 on #429): a comment's activities depend on each other's
// rows (a mention removed retracts what its creation wrote), so a removal claimed by one pass while
// another still writes the creation would retract nothing and leave the mention behind. A pass
// takes this lock first and holds it to its commit. Defined beside the retraction, which a write on
// a comment takes too (fazer-ai/projects#470).
export { DISPATCH_LOCK_KEY };

// NOTE: One batch, oldest first, under `DISPATCH_LOCK_KEY`, so two replicas (or a manual `bun jobs
// tick` beside the runtime) run one after the other; `FOR UPDATE SKIP LOCKED` stays as a second guard. An activity that
// commits with a smaller id after a larger one was dispatched is still pending and is taken by the
// next pass: this reads a set, not a cursor, so the feed's two-second window has no equivalent here.
export async function dispatchBatch(
  now: Date,
  limit = DISPATCH_BATCH_SIZE,
): Promise<DispatchResult> {
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${DISPATCH_LOCK_KEY}::bigint)`;
      const claimed = await tx.$queryRaw<PendingActivity[]>`
      SELECT id, entity_type::text AS "entityType", entity_id AS "entityId", org_id AS "orgId",
             actor_id AS "actorId",
             action, before, after, meta, fanned_out_at IS NOT NULL AS "fannedOut",
             actor_via = 'IMPORT' AS "imported", created_at AS "createdAt"
      FROM activities
      WHERE dispatched_at IS NULL
        -- NOTE: fazer-ai/projects#885. Nothing about a hidden organization (its scheduled deletion
        -- started) goes out, however late it was recorded (a review reminder planned meanwhile): its
        -- activities wait here until the deletion removes them with every other row of it.
        AND NOT EXISTS (
          SELECT 1 FROM organizations o
          WHERE o.id = activities.org_id AND o.deleted_at IS NOT NULL
        )
      ORDER BY id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    `;
      if (claimed.length === 0)
        return { activities: 0, created: [], more: false };
      const activities = withinSegmentBudget(claimed);
      const fresh = activities.filter(
        (activity) => !activity.fannedOut && !activity.imported,
      );
      const actorIds = [
        ...new Set(
          activities.flatMap((activity) =>
            activity.actorId === null ? [] : [activity.actorId],
          ),
        ),
      ];
      const actors = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: actorIds } },
            select: {
              id: true,
              kind: true,
              ownerId: true,
              isDefaultAgent: true,
            },
          })
        ).map((actor) => [actor.id, actor as ActorInfo]),
      );
      // NOTE: fazer-ai/projects#267 (Codex r1 on #429). A comment edited or deleted takes along what came
      // before it, so the batch is fanned out in segments that end at each such activity: whatever an
      // earlier activity notified exists by the time a later edit retracts, and a mention added back
      // after a removal is judged against what the removal left, not against what it will take.
      const fanOut = async (segment: PendingActivity[]) => {
        const commented = segment.filter(
          (activity) => activity.action === "comment.created",
        );
        const subscribers = await subscribersOf(
          tx,
          commented.map((activity) => ({
            type: activity.entityType,
            id: activity.entityId,
          })),
        );
        const commentIds = [
          ...new Set(
            segment.flatMap((activity) => {
              const id = activity.action.startsWith("comment.")
                ? idOf(record(activity.meta).commentId)
                : null;
              return id === null ? [] : [id];
            }),
          ),
        ];
        const mentionsNow = new Map(
          (
            await tx.comment.findMany({
              where: { id: { in: commentIds }, deletedAt: null },
              select: { id: true, mentionUserIds: true },
            })
          ).map((comment) => [comment.id, new Set(comment.mentionUserIds)]),
        );
        const liveComments = new Set(mentionsNow.keys());
        // NOTE: fazer-ai/projects#470 (Codex r3 on #473). A mention is notified only while the comment
        // still names that person: one edited out before its activity was dispatched writes nothing,
        // even when the edit lands in a later batch, which is what lets the edit answer `not_sent`.
        // Whoever follows the entity for another reason still gets the `comment`; someone subscribed
        // only by that mention gets nothing.
        const unnamed = new Map<bigint, Set<bigint>>();
        const named = segment.map((activity) => {
          if (
            activity.action !== "comment.created" &&
            activity.action !== "comment.updated"
          )
            return activity;
          const meta = record(activity.meta);
          const now = mentionsNow.get(idOf(meta.commentId) ?? -1n);
          if (!now) return activity;
          const listed = idList(meta.mentionedUserIds);
          const gone = listed.filter((userId) => !now.has(userId));
          if (gone.length === 0) return activity;
          unnamed.set(activity.id, new Set(gone));
          return {
            ...activity,
            meta: {
              ...meta,
              mentionedUserIds: listed
                .filter((userId) => now.has(userId))
                .map(String),
            },
          };
        });
        const unheard = await unheardByMention(tx, segment, unnamed);
        const decided = decide(named, actors, subscribers);
        const live = decided.filter((candidate) => {
          if (
            candidate.kind === "comment" &&
            unheard.has(`${candidate.activity.id}:${candidate.userId}`)
          )
            return false;
          if (!candidate.activity.action.startsWith("comment.")) return true;
          const id = idOf(record(candidate.activity.meta).commentId);
          return id === null || liveComments.has(id);
        });
        // NOTE: fazer-ai/projects#267. A mention added in an edit notifies again only someone with no
        // mention of that comment left (`mentionHolders`); a new web mention then replaces a `comment`
        // of it not seen yet (`supersedeUnseenComments`).
        const readded = new Map<string, bigint[]>();
        for (const candidate of live) {
          if (candidate.activity.action !== "comment.updated") continue;
          const commentId = record(candidate.activity.meta).commentId;
          if (typeof commentId !== "string") continue;
          readded.set(commentId, [
            ...(readded.get(commentId) ?? []),
            candidate.userId,
          ]);
        }
        const covered = new Map<
          string,
          Map<bigint, Set<NotificationChannel>>
        >();
        for (const [commentId, userIds] of readded)
          covered.set(commentId, await mentionHolders(tx, commentId, userIds));
        // NOTE: per channel, not per person (Codex r3 on #429).
        const skipOf = (candidate: (typeof live)[number]) => {
          if (candidate.activity.action !== "comment.updated") return undefined;
          const commentId = record(candidate.activity.meta).commentId;
          return typeof commentId === "string"
            ? covered.get(commentId)?.get(candidate.userId)
            : undefined;
        };
        const candidates = live;

        const recipientIds = [...new Set(candidates.map((c) => c.userId))];
        const recipients = new Map(
          (
            await tx.user.findMany({
              where: {
                id: { in: recipientIds },
                kind: "HUMAN",
                ...ACTIVE_USER_WHERE,
              },
              select: { id: true, role: true, handle: true },
            })
          ).map((user) => [user.id, user]),
        );
        // NOTE: per person and organization: the same person is read with the access they
        // have in each organization the activities come from (fazer-ai/projects#646).
        const wanted = new Map<
          string,
          {
            userId: bigint;
            orgId: bigint;
            tasks: Set<bigint>;
            projects: Set<bigint>;
          }
        >();
        for (const candidate of candidates) {
          if (!recipients.has(candidate.userId)) continue;
          const orgId = candidate.activity.orgId ?? 1n;
          const key = `${candidate.userId}:${orgId}`;
          const entry = wanted.get(key) ?? {
            userId: candidate.userId,
            orgId,
            tasks: new Set<bigint>(),
            projects: new Set<bigint>(),
          };
          if (candidate.activity.entityType === "TASK")
            entry.tasks.add(candidate.activity.entityId);
          if (candidate.activity.entityType === "PROJECT")
            entry.projects.add(candidate.activity.entityId);
          wanted.set(key, entry);
        }
        const visible = await visibleTo(
          tx,
          new Map([...recipients].map(([id, user]) => [id, user.role])),
          wanted,
        );

        const taskIds = [
          ...new Set(
            candidates
              .filter((c) => c.activity.entityType === "TASK")
              .map((c) => c.activity.entityId),
          ),
        ];
        const projectIds = [
          ...new Set(
            candidates
              .filter((c) => c.activity.entityType === "PROJECT")
              .map((c) => c.activity.entityId),
          ),
        ];
        const tasks = new Map(
          (
            await tx.task.findMany({
              where: { id: { in: taskIds } },
              select: {
                id: true,
                number: true,
                title: true,
                projectId: true,
                dueAt: true,
                timezone: true,
                project: { select: { id: true, number: true, title: true } },
              },
            })
          ).map((task) => [task.id, task]),
        );
        const projects = new Map(
          (
            await tx.project.findMany({
              where: { id: { in: projectIds } },
              select: { id: true, number: true, title: true },
            })
          ).map((project) => [project.id, project]),
        );

        const partyIds = [
          ...new Set(candidates.flatMap((c) => reviewPartyIds(c.activity))),
        ];
        const people = new Map(
          (partyIds.length === 0
            ? []
            : await tx.user.findMany({
                where: { id: { in: partyIds } },
                select: { id: true, handle: true, name: true },
              })
          ).map((person) => [person.id, person]),
        );

        const drafts: NotificationDraft[] = candidates
          .filter((candidate) =>
            visible.has(
              `${candidate.userId}:${candidate.activity.entityType}:${candidate.activity.entityId}`,
            ),
          )
          .flatMap((candidate) => {
            const { orgId } = candidate.activity;
            return orgId === null ? [] : [{ ...candidate, orgId }];
          })
          .map((candidate) => ({
            userId: candidate.userId,
            orgId: candidate.orgId,
            kind: candidate.kind,
            dedupeBase: `activity:${candidate.activity.id}:${candidate.userId}`,
            actorId: candidate.activity.actorId,
            activityId: candidate.activity.id,
            entityType: candidate.activity.entityType,
            entityId: candidate.activity.entityId,
            skipChannels: skipOf(candidate),
            payload: {
              ...payloadFor(candidate.activity, tasks, projects, people),
              ...descriptionExcerpt(
                candidate,
                recipients.get(candidate.userId),
              ),
              // NOTE: a subscriber who hears the same comment as a plain comment hears no review in it.
              ...(candidate.kind === "review" ? {} : { review: undefined }),
            },
          }));
        const created = await createNotifications(tx, drafts, now);
        const superseded = await supersedeUnseenComments(
          tx,
          created.filter((row) => row.channel === "WEB").map((row) => row.id),
        );
        // NOTE: after the batch's own notifications, so a comment created and then deleted or edited in
        // the same batch is handled as across two (fazer-ai/projects#267).
        const retracted = await retractCommentNotifications(tx, segment);
        // NOTE: a comment created and its mention added in the same batch: the comment's row is gone
        // before anyone was told of it.
        const gone = new Set(superseded.map((row) => row.id));
        // NOTE: who to tell, in which organization (fazer-ai/projects#646): a retraction is the
        // segment's last activity's, the comment edited or deleted; a superseded row, its own.
        const orgOf = new Map(created.map((row) => [row.id, row.orgId]));
        const segmentOrg = segment.at(-1)?.orgId ?? null;
        return {
          created: created.filter((row) => !gone.has(row.id)),
          retracted: [
            ...(segmentOrg === null
              ? []
              : [...retracted].map((userId) => ({
                  orgId: segmentOrg,
                  userId,
                }))),
            ...superseded.flatMap((row) => {
              const orgId = orgOf.get(row.id);
              return orgId === undefined ? [] : [{ orgId, userId: row.userId }];
            }),
          ],
        };
      };
      const created: CreatedNotification[] = [];
      const retracted = new Map<string, { orgId: bigint; userId: bigint }>();
      for (const segment of commentSegments(fresh)) {
        const out = await fanOut(segment);
        created.push(...out.created);
        for (const entry of out.retracted)
          retracted.set(`${entry.orgId}:${entry.userId}`, entry);
      }
      // NOTE: fazer-ai/projects#684. In this transaction, so an activity is told to a webhook exactly when
      // it is dispatched, and once: the same ones a notification comes from, never an import's nor a
      // replay's.
      await queueWebhookDeliveries(
        tx,
        fresh.map((activity) => activity.id),
        now,
      );
      await tx.$executeRaw`
      UPDATE activities
      SET dispatched_at = ${now}, fanned_out_at = COALESCE(fanned_out_at, ${now})
      WHERE id = ANY(${activities.map((activity) => activity.id)}::bigint[])
    `;
      return {
        activities: activities.length,
        created,
        retracted: [...retracted.values()],
        deactivated: deactivatedIn(fresh),
        more: claimed.length === limit || activities.length < claimed.length,
      };
    },
    { timeout: DISPATCH_TIMEOUT_MS },
  );
  announceNotifications(result.created);
  const announced = new Set(
    result.created
      .filter((row) => row.channel === "WEB")
      .map((row) => `${row.orgId}:${row.userId}`),
  );
  for (const { orgId, userId } of ("retracted" in result && result.retracted) ||
    [])
    if (!announced.has(`${orgId}:${userId}`)) announceTo(orgId, userId);
  const deactivated = ("deactivated" in result && result.deactivated) || [];
  if (deactivated.length > 0) {
    await sweepReviews(
      {
        approver: {
          OR: [{ id: { in: deactivated } }, { ownerId: { in: deactivated } }],
        },
      },
      now,
    );
  }
  return {
    activities: result.activities,
    created: result.created,
    more: result.more,
  };
}

// NOTE: Drains everything pending, batch after batch, and stops at the first that left nothing behind. Bounded, so a
// flood of activities cannot keep one job run going past its claim TTL: whatever is left is the next
// run's.
export async function dispatchPending(
  now: Date,
  maxBatches = 10,
): Promise<{ activities: number; notifications: number }> {
  let activities = 0;
  let notifications = 0;
  for (let i = 0; i < maxBatches; i++) {
    const batch = await dispatchBatch(now);
    activities += batch.activities;
    notifications += batch.created.length;
    if (!batch.more) break;
  }
  return { activities, notifications };
}
