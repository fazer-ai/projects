import {
  type EntityType,
  type NotificationChannel,
  type NotificationKind,
  Prisma,
} from "@/../generated/prisma/client";
import { preferencesOf } from "@/api/features/notifications/preferences.service";
import { excerptOf } from "@/api/features/tasks/comments/comments.service";
import { ServiceUnavailableError } from "@/api/lib/errors";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: fazer-ai/projects#267. A comment deleted, or a mention edited out of it, takes along the
// notifications that came from it, in the dispatcher's pass that reads its activity:
// - an unread web notification is removed (the Inbox counter follows, live);
// - a read one stays, without the excerpt, marked `commentDeleted`;
// - for a mention edited out, someone who follows the task for another reason than that mention,
//   or is in the thread of the reply it was edited out of (fazer-ai/projects#490), keeps the unread notification as a `comment`, the kind they would have heard anyway
//   (`mention > comment` in docs/notifications.md), where their preferences take it.
// Everyone who stays notified by an edited comment sees the excerpt of the text as it is now on an
// unread notification; a read one keeps what the person read. Only the kinds a comment gives,
// `mention` and `comment`: a review asked for in a comment, an assignment or a reminder on the same
// task are untouched.

const COMMENT_KINDS: NotificationKind[] = ["mention", "comment"];

// NOTE: fazer-ai/projects#705. The `error` of a PUSH row while it is being sent (`sentAt` still
// null), set by `deliverPush` under the row's lock: see `pushedOf` below.
export const PUSH_SENDING = "sending";

// NOTE: fazer-ai/projects#1377. The same mark on an EMAIL row carries the batch it is going out in,
// named by the row whose job sends it. `retry:` is a batch the mail server refused for now: nothing
// of it went out, and it waits for its job's next attempt.
export const EMAIL_SENDING = "sending:";
export const EMAIL_RETRY = "retry:";
// NOTE: an entry left out of the email because the person had already seen it in the Inbox.
export const EMAIL_SEEN = "already_seen";

// NOTE: The dispatcher's pass lock (see `dispatchBatch`). A write that retracts a comment's
// notifications takes it too (fazer-ai/projects#470), before reading them: a pass that already read
// the comment as live and is still writing its notifications commits first, so the write sees those
// rows instead of answering `not_sent` for someone about to be notified.
export const DISPATCH_LOCK_KEY = 727_504;

// NOTE: Codex r4 on #473. A pass may hold the lock for its whole budget (30 s), and the write runs in
// a transaction of 5 s: it waits at most this long, then answers 503, which the caller retries (with
// the same Idempotency-Key) instead of a write that times out and rolls back.
const DISPATCH_LOCK_WAIT_MS = 3_000;

async function takeDispatchLock(tx: TransactionClient): Promise<void> {
  const deadline = Date.now() + DISPATCH_LOCK_WAIT_MS;
  for (;;) {
    const [row] = await tx.$queryRaw<{ taken: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(${DISPATCH_LOCK_KEY}::bigint) AS taken
    `;
    if (row?.taken) return;
    if (Date.now() >= deadline)
      throw new ServiceUnavailableError("the notification dispatcher is busy");
    await Bun.sleep(50);
  }
}

// NOTE: The notifications of one comment, of the kinds a comment gives. `payload ? 'commentId'` is the
// predicate of the partial index `notifications_comment_id_idx`: PostgreSQL does not infer it from
// the comparison, so without it every lookup scans the table (Codex r1 on #429).
export function ofComment(commentId: string, alias = "n"): Prisma.Sql {
  const n = Prisma.raw(alias);
  return Prisma.sql`${n}.payload ? 'commentId' AND ${n}.payload->>'commentId' = ${commentId}
    AND ${n}.kind::text = ANY(${COMMENT_KINDS}::text[])`;
}

interface CommentNotification {
  id: bigint;
  userId: bigint;
  channel: NotificationChannel;
  kind: NotificationKind;
  readAt: Date | null;
  activityAction: string | null;
  // NOTE: the mention took the place of an unread `comment` (`supersedeUnseenComments`).
  replacedComment: boolean;
}

export interface RetractionActivity {
  entityType: EntityType;
  entityId: bigint;
  action: string;
  before: unknown;
  after: unknown;
  meta: unknown;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function ids(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

async function notificationsOf(
  tx: TransactionClient,
  commentId: string,
  userIds?: readonly bigint[],
): Promise<CommentNotification[]> {
  const rows = await tx.$queryRaw<CommentNotification[]>`
    SELECT n.id, n.user_id AS "userId", n.channel::text AS channel, n.kind::text AS kind,
           n.read_at AS "readAt", a.action AS "activityAction",
           n.payload ? 'replacedComment' AS "replacedComment"
    FROM notifications n
    LEFT JOIN activities a ON a.id = n.activity_id
    WHERE ${ofComment(commentId)}
      AND n.channel = 'WEB'
    ORDER BY n.id
    FOR UPDATE OF n
  `;
  if (!userIds) return rows;
  const wanted = new Set(userIds);
  return rows.filter((row) => wanted.has(row.userId));
}

// NOTE: Web rows only (fazer-ai/projects#705): a PUSH row is the log of a push already handed to the
// browser's push service, which cannot be recalled; one still waiting is not sent once its comment is
// gone (`deliverPush`).
// NOTE: `FOR UPDATE OF n` above: the rows are classified as read or unread under their lock, so a
// read landing between this SELECT and the DELETE below waits, and is seen (Codex r1 on #429).
// NOTE: Takes the given notifications away as the comment's deletion does, and answers who has to
// reread their Inbox.
async function retract(
  tx: TransactionClient,
  rows: readonly CommentNotification[],
): Promise<bigint[]> {
  const unreadWeb = rows.filter(
    (row) => row.channel === "WEB" && row.readAt === null,
  );
  const readWeb = rows.filter(
    (row) => row.channel === "WEB" && row.readAt !== null,
  );
  if (unreadWeb.length > 0)
    await tx.notification.deleteMany({
      where: { id: { in: unreadWeb.map((row) => row.id) } },
    });
  if (readWeb.length > 0)
    await tx.$executeRaw`
      UPDATE notifications
      SET payload = (payload - 'excerpt') || '{"commentDeleted": true}'::jsonb
      WHERE id = ANY(${readWeb.map((row) => row.id)}::bigint[])
    `;
  return [...new Set([...unreadWeb, ...readWeb].map((row) => row.userId))];
}

// NOTE: A mention edited out, for someone who follows the entity for another reason or is in the
// reply's thread (`keepersOf`): their unread web notification becomes the `comment` they would have
// had, where their preferences take that kind; the rest goes as a deletion does.
async function demote(
  tx: TransactionClient,
  rows: readonly CommentNotification[],
  followers: Set<bigint>,
): Promise<{ kept: CommentNotification[]; gone: CommentNotification[] }> {
  const pending = rows.filter(
    (row) =>
      row.kind === "mention" &&
      // NOTE: a mention that replaced the person's unread comment goes back to being it when the
      // mention is edited out again (Codex r6 on #429).
      (row.activityAction === "comment.created" || row.replacedComment) &&
      followers.has(row.userId) &&
      row.channel === "WEB" &&
      row.readAt === null,
  );
  const preferences = await preferencesOf(
    pending.map((row) => row.userId),
    tx,
  );
  const kept = pending.filter((row) => {
    return preferences.get(row.userId)?.webKinds.includes("comment") ?? false;
  });
  if (kept.length > 0)
    await tx.$executeRaw`
      UPDATE notifications
      SET kind = 'comment',
          actor_id = CASE WHEN jsonb_typeof(payload->'replacedComment') = 'object'
            THEN (payload->'replacedComment'->>'actorId')::bigint ELSE actor_id END,
          activity_id = CASE WHEN jsonb_typeof(payload->'replacedComment') = 'object'
            THEN (payload->'replacedComment'->>'activityId')::bigint ELSE activity_id END,
          payload = payload - 'replacedComment'
      WHERE id = ANY(${kept.map((row) => row.id)}::bigint[])
    `;
  const keptIds = new Set(kept.map((row) => row.id));
  return { kept, gone: rows.filter((row) => !keptIds.has(row.id)) };
}

async function followersOf(
  tx: TransactionClient,
  activity: Pick<RetractionActivity, "entityType" | "entityId">,
  userIds: readonly bigint[],
): Promise<Set<bigint>> {
  if (userIds.length === 0) return new Set();
  const rows = await tx.entitySubscription.findMany({
    where: {
      entityType: activity.entityType,
      entityId: activity.entityId,
      userId: { in: [...userIds] },
    },
    select: { userId: true, reasons: true },
  });
  return new Set(
    rows
      .filter((row) => row.reasons.some((reason) => reason !== "MENTIONED"))
      .map((row) => row.userId),
  );
}

// NOTE: fazer-ai/projects#490. Whoever was in the thread when the reply was written (its
// `comment.created` names them in `meta.threadUserIds`: the root's author and whoever had replied)
// hears of the reply as a `comment`, following the entity or not, so that is a reason to keep a
// mention edited out of it, the same as following.
async function threadMembersOf(
  tx: TransactionClient,
  activity: Pick<RetractionActivity, "entityType" | "entityId">,
  commentId: string,
  userIds: readonly bigint[],
): Promise<Set<bigint>> {
  if (userIds.length === 0) return new Set();
  const [created] = await tx.$queryRaw<{ meta: unknown }[]>`
    SELECT meta FROM activities
    WHERE entity_type = ${activity.entityType}::"EntityType"
      AND entity_id = ${activity.entityId}
      AND action = 'comment.created'
      AND meta->>'commentId' = ${commentId}
    ORDER BY id
    LIMIT 1
  `;
  const members = new Set(ids(record(created?.meta).threadUserIds));
  return new Set(userIds.filter((userId) => members.has(userId.toString())));
}

// NOTE: Who keeps a mention edited out of the comment as a `comment`: a follower of the entity for
// another reason than that mention, or someone in the reply's thread.
export async function keepersOf(
  tx: TransactionClient,
  activity: Pick<RetractionActivity, "entityType" | "entityId">,
  commentId: string,
  userIds: readonly bigint[],
): Promise<Set<bigint>> {
  return new Set([
    ...(await followersOf(tx, activity, userIds)),
    ...(await threadMembersOf(tx, activity, commentId, userIds)),
  ]);
}

// NOTE: The excerpt of the text as it is now, on every notification of the comment nobody has seen
// yet: unread on the web. Read from the comment itself, never from the activity that asked: an edit
// dispatched late carries the text of its moment, which a later edit may have redacted.
// NOTE: fazer-ai/projects#1241. Only a notification about the task (or project) the comment is on
// now: a comment a merge or its undo moved keeps the notifications written where it was, read by
// whoever could see that task, and the text it has elsewhere is not theirs to read.
// NOTE: fazer-ai/projects#1408. Nor one that lost its excerpt when read and was marked unread again.
async function refreshExcerpt(
  tx: TransactionClient,
  commentId: string,
): Promise<bigint[]> {
  const comment = await tx.comment.findFirst({
    where: { id: BigInt(commentId), deletedAt: null },
    select: { body: true, entityType: true, entityId: true },
  });
  if (!comment) return [];
  const excerpt = excerptOf(comment.body);
  const here = Prisma.sql`n.entity_type::text = ${comment.entityType}::text AND n.entity_id = ${comment.entityId}`;
  const touched = await tx.$queryRaw<{ userId: bigint }[]>`
    UPDATE notifications n
    SET payload = n.payload || jsonb_build_object('excerpt', ${excerpt}::text)
    WHERE ${ofComment(commentId)} AND ${here}
      AND n.channel = 'WEB' AND n.read_at IS NULL
      AND NOT n.payload ? 'commentDeleted'
      AND n.payload->>'excerpt' IS DISTINCT FROM ${excerpt}::text
    RETURNING n.user_id AS "userId"
  `;
  // NOTE: fazer-ai/projects#705. A push not handed out yet carries the comment as it is now too, so
  // an edit that corrects or redacts the text reaches the device corrected (Codex r8 on #758). Not an
  // Inbox change, so not in `touched`.
  await tx.$executeRaw`
    UPDATE notifications n
    SET payload = n.payload || jsonb_build_object('excerpt', ${excerpt}::text)
    WHERE ${ofComment(commentId)} AND ${here}
      AND n.channel IN ('PUSH', 'EMAIL') AND n.sent_at IS NULL
      AND n.payload->>'excerpt' IS DISTINCT FROM ${excerpt}::text
  `;
  return touched.map((row) => row.userId);
}

// NOTE: Runs in the dispatcher's transaction, after the batch's own notifications are written, in
// the order of the activities: a comment created and deleted, or edited, inside one batch is
// handled as it would be across two. Answers the people whose Inbox changed.
export async function retractCommentNotifications(
  tx: TransactionClient,
  activities: readonly RetractionActivity[],
): Promise<bigint[]> {
  const touched = new Set<bigint>();
  for (const activity of activities) {
    const meta = record(activity.meta);
    const commentId =
      typeof meta.commentId === "string" ? meta.commentId : null;
    if (commentId === null) continue;
    if (activity.action === "comment.deleted") {
      for (const userId of await retract(
        tx,
        await notificationsOf(tx, commentId),
      ))
        touched.add(userId);
      continue;
    }
    if (activity.action !== "comment.updated") continue;
    const before = record(activity.before);
    const after = record(activity.after);
    if ("mentionUserIds" in before && "mentionUserIds" in after) {
      const still = new Set(ids(after.mentionUserIds));
      const removed = ids(before.mentionUserIds)
        .filter((id) => !still.has(id))
        .map((id) => BigInt(id));
      if (removed.length > 0) {
        const rows = await notificationsOf(tx, commentId, removed);
        const { kept, gone } = await demote(
          tx,
          rows.filter((row) => row.kind === "mention"),
          await keepersOf(tx, activity, commentId, removed),
        );
        for (const row of kept) touched.add(row.userId);
        for (const userId of await retract(tx, gone)) touched.add(userId);
      }
    }
    if (typeof meta.excerpt === "string")
      for (const userId of await refreshExcerpt(tx, commentId))
        touched.add(userId);
  }
  return [...touched];
}

// NOTE: fazer-ai/projects#470. What the write that deletes a comment, or edits a mention out of it,
// did to each notification the comment caused, for the caller to report instead of guessing. The
// retraction runs in that write's own transaction (`retractCommentNow`, `retractMentionsNow`), with
// the rules above, so the answer is what happened, not a forecast the dispatcher could contradict;
// the dispatcher's pass for the same activity then finds nothing left to change for those rows, and
// still covers a notification the write could not see because it was not written yet.
export type NotificationOutcomeKind =
  | "removed"
  | "kept_read"
  | "kept_as_comment"
  | "not_sent"
  // NOTE: fazer-ai/projects#705. A push already handed to the browser's push service: it reached a
  // device and cannot be taken back (Codex r4 on #758).
  | "pushed"
  // NOTE: fazer-ai/projects#1377. The same for an email already sent, or going out.
  | "emailed";

export interface NotificationOutcome {
  userId: bigint;
  channel: NotificationChannel | null;
  outcome: NotificationOutcomeKind;
}

function outcomeOf(row: CommentNotification): NotificationOutcomeKind {
  return row.readAt === null ? "removed" : "kept_read";
}

// NOTE: The people the comment named (or whose mention an edit removed) with no notification of it
// written yet: the dispatcher has not reached its activity, and when it does it takes them back in
// the same pass, so nothing reaches them.
function notSent(
  rows: readonly { userId: bigint }[],
  userIds: readonly bigint[],
): NotificationOutcome[] {
  const held = new Set(rows.map((row) => row.userId));
  return [...new Set(userIds)]
    .filter((userId) => !held.has(userId))
    .map((userId) => ({ userId, channel: null, outcome: "not_sent" }));
}

// NOTE: fazer-ai/projects#705. The pushes of the comment that went out (stamped, with no error) or
// are going out (`error = 'sending'`): nothing takes them back, but the write reports them, so a
// caller is never told that nobody was notified when a device already showed it. One still waiting
// is skipped by `deliverPush` once the comment or the mention is gone, so it is not one of these.
// `FOR UPDATE`: the delivery marks a row as sending under the same lock, after its last look at the
// comment, so the two take turns (Codex r5 on #758).
async function pushedOf(
  tx: TransactionClient,
  commentId: string,
  kinds: readonly NotificationKind[],
  userIds?: readonly bigint[],
): Promise<NotificationOutcome[]> {
  const rows = await tx.$queryRaw<{ userId: bigint }[]>`
    SELECT n.user_id AS "userId" FROM notifications n
    WHERE ${ofComment(commentId)}
      AND n.channel IN ('PUSH', 'EMAIL')
      AND n.kind::text = ANY(${[...kinds]}::text[])
    ORDER BY n.id
    FOR UPDATE OF n
  `;
  const wanted = userIds ? new Set(userIds) : null;
  if (rows.length === 0) return [];
  const out = await tx.$queryRaw<
    { userId: bigint; channel: "PUSH" | "EMAIL" }[]
  >`
    SELECT DISTINCT n.user_id AS "userId", n.channel::text AS channel
    FROM notifications n
    WHERE ${ofComment(commentId)}
      AND n.channel IN ('PUSH', 'EMAIL')
      AND n.kind::text = ANY(${[...kinds]}::text[])
      AND ((n.sent_at IS NOT NULL AND n.error IS NULL)
        OR (n.sent_at IS NULL
          AND (n.error = ${PUSH_SENDING} OR starts_with(n.error, ${EMAIL_SENDING}))))
  `;
  return out
    .filter((row) => !wanted || wanted.has(row.userId))
    .map((row) => ({
      userId: row.userId,
      channel: row.channel,
      outcome: row.channel === "PUSH" ? "pushed" : "emailed",
    }));
}

export interface RetractionResult {
  outcomes: NotificationOutcome[];
  // NOTE: whose Inbox changed, for `notifications.changed` once the write commits.
  touched: bigint[];
}

export async function retractCommentNow(
  tx: TransactionClient,
  commentId: string,
  mentionedUserIds: readonly bigint[],
): Promise<RetractionResult> {
  await takeDispatchLock(tx);
  const rows = await notificationsOf(tx, commentId);
  const outcomes: NotificationOutcome[] = rows.map((row) => ({
    userId: row.userId,
    channel: row.channel,
    outcome: outcomeOf(row),
  }));
  const touched = await retract(tx, rows);
  const pushed = await pushedOf(tx, commentId, COMMENT_KINDS);
  return {
    outcomes: [
      ...outcomes,
      ...pushed,
      ...notSent([...rows, ...pushed], mentionedUserIds),
    ],
    touched,
  };
}

export async function retractMentionsNow(
  tx: TransactionClient,
  target: { entityType: EntityType; entityId: bigint },
  commentId: string,
  removed: readonly bigint[],
): Promise<RetractionResult> {
  if (removed.length === 0) return { outcomes: [], touched: [] };
  await takeDispatchLock(tx);
  const rows = (await notificationsOf(tx, commentId, removed)).filter(
    (row) => row.kind === "mention",
  );
  const followers = await keepersOf(
    tx,
    {
      entityType: target.entityType,
      entityId: target.entityId,
    },
    commentId,
    removed,
  );
  const { kept, gone } = await demote(tx, rows, followers);
  const outcomes: NotificationOutcome[] = [
    ...kept.map((row) => ({
      userId: row.userId,
      channel: row.channel,
      outcome: "kept_as_comment" as const,
    })),
    ...gone.map((row) => ({
      userId: row.userId,
      channel: row.channel,
      outcome: outcomeOf(row),
    })),
  ];
  const touched = new Set([
    ...kept.map((row) => row.userId),
    ...(await retract(tx, gone)),
    // NOTE: a mention kept as a `comment` is read with the text as it is now, like everything unseen of
    // the comment (the edit is already written, Codex r10 on #473).
    ...(await refreshExcerpt(tx, commentId)),
  ]);
  const pushed = await pushedOf(tx, commentId, ["mention"], removed);
  return {
    outcomes: [
      ...outcomes,
      ...pushed,
      ...(await asComments(
        tx,
        commentId,
        notSent([...rows, ...pushed], removed),
      )),
    ],
    touched: [...touched],
  };
}

// NOTE: Codex r2 to r4 on #473. Someone whose mention the edit removed and who has no mention of the
// comment to take back keeps a `comment` of it they already hold (reported with its channel).
// Otherwise the mention wrote nothing and will write nothing (`not_sent`): the dispatcher notifies a
// mention only while the comment names the person. Whoever follows the entity for another reason
// still hears of the comment itself when the dispatcher reaches it, as for any comment.
async function asComments(
  tx: TransactionClient,
  commentId: string,
  missing: NotificationOutcome[],
): Promise<NotificationOutcome[]> {
  if (missing.length === 0) return missing;
  const held = (
    await tx.$queryRaw<{ userId: bigint; channel: NotificationChannel }[]>`
      SELECT n.user_id AS "userId", n.channel::text AS channel FROM notifications n
      WHERE ${ofComment(commentId)}
        AND n.kind = 'comment'
        AND n.channel = 'WEB'
        AND n.user_id = ANY(${missing.map((o) => o.userId)}::bigint[])
      ORDER BY n.id
    `
  ).map((row) => ({
    userId: row.userId,
    channel: row.channel,
    outcome: "kept_as_comment" as const,
  }));
  const holding = new Set(held.map((o) => o.userId));
  return [...held, ...missing.filter((o) => !holding.has(o.userId))];
}

// NOTE: For a mention added back in an edit (Codex r1 to r3 on #429), the channels on which each
// person needs no new notification: where they still hold a mention of this comment (a read one the
// comment's edit kept). On every other channel their preferences take, they get a new mention. A
// PUSH row counts only while it went out or may still go (`error` null or `sending`): one closed unsent, the
// mention edited out before delivery among them, holds nothing, so adding the mention back pushes
// again (Codex r2 on #758).
// NOTE: fazer-ai/projects#1377. An EMAIL row the same, and one left out as already seen holds too:
// the person read that mention in the Inbox.
export async function mentionHolders(
  tx: TransactionClient,
  commentId: string,
  userIds: readonly bigint[],
): Promise<Map<bigint, Set<NotificationChannel>>> {
  const covered = new Map<bigint, Set<NotificationChannel>>();
  if (userIds.length === 0) return covered;
  const held = await tx.$queryRaw<
    { userId: bigint; channel: NotificationChannel }[]
  >`
    SELECT DISTINCT n.user_id AS "userId", n.channel::text AS channel FROM notifications n
    WHERE ${ofComment(commentId)}
      AND n.kind = 'mention'
      AND n.user_id = ANY(${[...userIds]}::bigint[])
      AND (n.channel = 'WEB' OR n.error IS NULL OR n.error = ${PUSH_SENDING}
        OR n.error = ${EMAIL_SEEN}
        OR starts_with(n.error, ${EMAIL_SENDING}) OR starts_with(n.error, ${EMAIL_RETRY}))
  `;
  for (const row of held)
    covered.set(
      row.userId,
      (covered.get(row.userId) ?? new Set()).add(row.channel),
    );
  return covered;
}

// NOTE: A first mention of someone who still had an unread `comment` of the same comment on the web
// (Codex r1 and r5 on #429): the new mention, written by this pass with its own id and the editor as
// its actor, replaces that comment, which is deleted. A new row, not the old one turned into a
// mention, so the browser raises it (its claim of an id lasts a day) and the Inbox names who added
// the mention.
export async function supersedeUnseenComments(
  tx: TransactionClient,
  created: readonly bigint[],
): Promise<{ id: bigint; userId: bigint }[]> {
  if (created.length === 0) return [];
  const gone = await tx.$queryRaw<
    {
      id: bigint;
      userId: bigint;
      replacedBy: bigint;
      actorId: bigint | null;
      activityId: bigint | null;
    }[]
  >`
    DELETE FROM notifications c
    USING notifications m
    WHERE m.id = ANY(${[...created]}::bigint[])
      AND m.kind = 'mention' AND m.channel = 'WEB'
      AND m.payload ? 'commentId'
      AND c.payload ? 'commentId'
      AND c.payload->>'commentId' = m.payload->>'commentId'
      AND c.kind = 'comment' AND c.channel = 'WEB'
      AND c.read_at IS NULL
      AND c.user_id = m.user_id
      AND c.id <> m.id
    RETURNING c.id, c.user_id AS "userId", m.id AS "replacedBy",
              c.actor_id AS "actorId", c.activity_id AS "activityId"
  `;
  // NOTE: the comment's own author and activity ride along, so a mention edited out again reads as
  // that comment, not as the edit that added it (Codex r7 on #429).
  for (const row of gone)
    await tx.$executeRaw`
      UPDATE notifications
      SET payload = payload || jsonb_build_object('replacedComment', jsonb_build_object(
        'actorId', ${row.actorId?.toString() ?? null}::text,
        'activityId', ${row.activityId?.toString() ?? null}::text))
      WHERE id = ${row.replacedBy}
    `;
  return gone.map(({ id, userId }) => ({ id, userId }));
}
