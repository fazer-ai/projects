import { Prisma, type UserKind } from "@/../generated/prisma/client";
import {
  type ActorVia,
  recordActivity,
} from "@/api/features/core/activity/activity.service";
import {
  AVATAR_SELECT,
  avatarUrlOf,
  type OwnerSource,
  type OwnerView,
  ownerOf,
} from "@/api/features/core/principals/avatar";
import { resolveMentions } from "@/api/features/core/principals/mentions";
import {
  type NotificationOutcome,
  type NotificationOutcomeKind,
  retractCommentNow,
  retractMentionsNow,
} from "@/api/features/notifications/comment-retraction";
import {
  type PersonWithoutAccess,
  peopleWithoutAccess,
} from "@/api/features/tasks/projects/access.service";
import {
  type ProjectViewer,
  privacyWhere,
  visibleWhere,
} from "@/api/features/tasks/projects/projects.service";
import {
  addSubscriptions,
  recordSubscriptionChanges,
} from "@/api/features/tasks/subscriptions/subscriptions.store";
import {
  requireVisibleTask,
  type TaskActor,
  type TaskChange,
  TaskNotFoundError,
  taskVisibleWhere,
  withAudiences,
} from "@/api/features/tasks/tasks/tasks.service";
import { NumberLookup } from "@/api/lib/entity-numbers";
import prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { type ChecklistToggle, toggleChecklistItem } from "@/shared/checklist";
import {
  type ImportedAuthorView,
  importedAuthorView,
} from "@/shared/imported-author";
import { isReactionEmoji } from "@/shared/reactions";

// NOTE: Comments on a task or a project, polymorphic by `(entityType, entityId)` like the table.
// A comment has no visibility of its own: it is visible exactly when its entity is, so an
// invisible entity is a 404 on every route, the comment's own included. `@handle`s are read by
// the server (`resolveMentions`), and the people they name, like the author, follow the entity.

export type CommentEntityType = "TASK" | "PROJECT";

export interface CommentTarget {
  type: CommentEntityType;
  id: bigint;
}

export class CommentNotFoundError extends Error {
  constructor() {
    super("comment not found");
    this.name = "CommentNotFoundError";
  }
}

export class CommentForbiddenError extends Error {
  constructor() {
    super(
      "only the author, the author's owner or own agent, or an admin may change a comment",
    );
    this.name = "CommentForbiddenError";
  }
}

// NOTE: fazer-ai/projects#454. The comment twin of `TaskChecklistConflictError`, carrying the comment
// as it is now.
export class CommentChecklistConflictError extends Error {
  constructor(readonly current: CommentView) {
    super("the checklist item changed");
    this.name = "CommentChecklistConflictError";
  }
}

// NOTE: fazer-ai/projects#460. A reaction is one emoji; anything else is refused before the lock.
export class CommentReactionEmojiError extends Error {
  constructor() {
    super("a reaction is one emoji");
    this.name = "CommentReactionEmojiError";
  }
}

// NOTE: fazer-ai/projects#1317. A reply or an edit sent from the task the writer saw, while a merge or
// its undo has carried the thread to another task since: 409 `comment_moved`, with the task it is on
// now (the caller sees it, or the answer is the 404 of a comment it cannot see).
export class CommentMovedError extends Error {
  constructor(readonly taskNumber: string | null) {
    super("the comment is on another task now");
    this.name = "CommentMovedError";
  }
}

export class CommentBodyBlankError extends Error {
  constructor() {
    super("comment body is blank");
    this.name = "CommentBodyBlankError";
  }
}

export const COMMENTS_DEFAULT_LIMIT = 50;
export const COMMENTS_MAX_LIMIT = 200;
export const COMMENT_EXCERPT_LENGTH = 200;
// NOTE: fazer-ai/projects#458. The replies a root carries in a page of its thread: the newest ones,
// shown oldest first; the rest come from `GET /comments/:id/replies`.
export const REPLIES_SHOWN = 3;

// NOTE: fazer-ai/projects#1240. Comments read in the order they were written, the id breaking a tie:
// an import writes a comment's original date under a new id, so the id alone is not that order.
const COMMENT_ORDER = [
  { createdAt: "asc" },
  { id: "asc" },
] satisfies Prisma.CommentOrderByWithRelationInput[];

const COMMENT_SELECT = {
  id: true,
  entityType: true,
  entityId: true,
  authorId: true,
  authorVia: true,
  importedAuthor: true,
  body: true,
  mentionUserIds: true,
  editedAt: true,
  deletedAt: true,
  parentId: true,
  mergedFromTaskId: true,
  createdAt: true,
  updatedAt: true,
  author: {
    select: {
      id: true,
      handle: true,
      name: true,
      ownerId: true,
      ...AVATAR_SELECT,
    },
  },
  editedBy: { select: { id: true, handle: true, name: true, kind: true } },
  // NOTE: fazer-ai/projects#407. Oldest first, so who reacted reads in the order they did.
  reactions: {
    select: {
      emoji: true,
      user: { select: { id: true, handle: true, name: true, kind: true } },
    },
    orderBy: [{ createdAt: "asc" as const }, { userId: "asc" as const }],
  },
} satisfies Prisma.CommentSelect;

interface CommentRow {
  id: bigint;
  entityType: string;
  entityId: bigint;
  authorId: bigint;
  authorVia: ActorVia;
  importedAuthor: unknown;
  body: string;
  mentionUserIds: bigint[];
  editedAt: Date | null;
  deletedAt: Date | null;
  parentId: bigint | null;
  mergedFromTaskId: bigint | null;
  createdAt: Date;
  updatedAt: Date;
  author: OwnerSource & {
    id: bigint;
    handle: string;
    name: string | null;
    ownerId: bigint | null;
    kind: UserKind;
    googlePictureUrl: string | null;
    photoId: string | null;
  };
  editedBy: {
    id: bigint;
    handle: string;
    name: string | null;
    kind: UserKind;
  } | null;
  reactions: {
    emoji: string;
    user: { id: bigint; handle: string; name: string | null; kind: UserKind };
  }[];
}

// NOTE: fazer-ai/projects#407 and #460. One entry per emoji someone used, in the order of each
// emoji's oldest reaction still there (a reaction taken back leaves no row, so nothing remembers it),
// with who used it, oldest first. A screen marks its own from `users`.
export interface ReactionView {
  emoji: string;
  count: number;
  users: { id: string; handle: string; name: string | null; kind: UserKind }[];
}

export interface CommentView {
  id: string;
  entityType: CommentEntityType;
  entityId: string;
  authorId: string;
  author: {
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
    avatarUrl: string | null;
    // NOTE: the person an agent author belongs to, null for a person (fazer-ai/projects#265): a
    // person may change their own agents' comments, so a screen offers it there too.
    ownerId: string | null;
    owner?: OwnerView | null;
  };
  authorVia: ActorVia;
  // NOTE: fazer-ai/projects#969: the archive's author, shown in place of `author` (who ran the import).
  importedAuthor: ImportedAuthorView | null;
  body: string;
  mentionUserIds: string[];
  mentionedHandles: string[];
  editedAt: string | null;
  // NOTE: who made the last edit (fazer-ai/projects#265), null before any edit and for an edit made
  // before it was recorded. Not always the author: a person and their agents may change each
  // other's comments.
  editedBy: {
    id: string;
    handle: string;
    name: string | null;
    kind: UserKind;
  } | null;
  createdAt: string;
  updatedAt: string;
  reactions: ReactionView[];
  // NOTE: fazer-ai/projects#458. The root this comment answers, null for a root.
  parentId: string | null;
  // NOTE: fazer-ai/projects#1241. The task this comment was written on, by its number, when a merge
  // brought it here; null for a comment written where it is (or whose first task was purged).
  mergedFrom: { id: string } | null;
}

// NOTE: fazer-ai/projects#458. A root as a page of its thread shows it: with its newest replies
// (`REPLIES_SHOWN`, oldest first) and how many it has. A root deleted while it has replies stays as a
// placeholder, `deleted: true` with no body, mentions or reactions, so its replies keep their place.
export interface ThreadView extends CommentView {
  replies: CommentView[];
  repliesCount: number;
  deleted: boolean;
}

type Db = TransactionClient | typeof prisma;

// NOTE: `rows` come oldest first (`COMMENT_SELECT`), so a Map keeps each emoji at its oldest reaction.
function reactionsOf(rows: CommentRow["reactions"]): ReactionView[] {
  const byEmoji = new Map<string, ReactionView["users"]>();
  for (const row of rows) {
    const users = byEmoji.get(row.emoji) ?? [];
    users.push({
      id: row.user.id.toString(),
      handle: row.user.handle,
      name: row.user.name,
      kind: row.user.kind,
    });
    byEmoji.set(row.emoji, users);
  }
  return [...byEmoji].map(([emoji, users]) => ({
    emoji,
    count: users.length,
    users,
  }));
}

// NOTE: `mentionedHandles` follows `mentionUserIds`, in the same order, read from the users as they
// are now (a person deactivated since keeps the handle they were mentioned by).
async function serializeComments(
  db: Db,
  rows: readonly CommentRow[],
  viewer: ProjectViewer,
): Promise<CommentView[]> {
  const ids = [...new Set(rows.flatMap((row) => row.mentionUserIds))];
  const users =
    ids.length === 0
      ? []
      : await db.user.findMany({
          where: { id: { in: ids } },
          select: { id: true, handle: true },
        });
  const handles = new Map(users.map((user) => [user.id, user.handle]));
  // NOTE: the task or project a comment is on, by its number in the organization, its id on the
  // wire (S4b).
  const numbers = new NumberLookup();
  for (const row of rows) {
    numbers.want(
      row.entityType === "PROJECT" ? "project" : "task",
      row.entityId,
    );
    if (row.mergedFromTaskId !== null)
      numbers.want("task", row.mergedFromTaskId);
  }
  await numbers.resolve(db as TransactionClient);
  const sources = await seenSources(db, rows, viewer);
  return rows.map((row) => ({
    id: row.id.toString(),
    entityType: row.entityType as CommentEntityType,
    // NOTE: a comment is read only through its task or project, which is there while it is.
    entityId: numbers.wire(
      row.entityType === "PROJECT" ? "project" : "task",
      row.entityId,
    ) as string,
    authorId: row.authorId.toString(),
    author: {
      id: row.author.id.toString(),
      handle: row.author.handle,
      name: row.author.name,
      kind: row.author.kind,
      avatarUrl: avatarUrlOf(row.author),
      ownerId: row.author.ownerId?.toString() ?? null,
      owner: ownerOf(row.author),
    },
    authorVia: row.authorVia,
    importedAuthor: importedAuthorView(row.importedAuthor),
    body: row.body,
    mentionUserIds: row.mentionUserIds.map(String),
    mentionedHandles: row.mentionUserIds.flatMap((id) => {
      const handle = handles.get(id);
      return handle === undefined ? [] : [handle];
    }),
    editedAt: row.editedAt?.toISOString() ?? null,
    editedBy: row.editedBy
      ? {
          id: row.editedBy.id.toString(),
          handle: row.editedBy.handle,
          name: row.editedBy.name,
          kind: row.editedBy.kind,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    reactions: reactionsOf(row.reactions),
    parentId: row.parentId?.toString() ?? null,
    mergedFrom: sources.has(row.mergedFromTaskId ?? -1n)
      ? mergedFromOf(numbers, row.mergedFromTaskId)
      : null,
  }));
}

// NOTE: fazer-ai/projects#1317. The tasks a merge brought these comments from that this reader may
// open: the mark names a task's number only to who sees it, since a private source's number in a
// public task's thread says that task exists.
async function seenSources(
  db: Db,
  rows: readonly CommentRow[],
  viewer: ProjectViewer,
): Promise<Set<bigint>> {
  const ids = [
    ...new Set(
      rows.flatMap((row) =>
        row.mergedFromTaskId === null ? [] : [row.mergedFromTaskId],
      ),
    ),
  ];
  if (ids.length === 0) return new Set();
  const seen = await db.task.findMany({
    where: { AND: [{ id: { in: ids } }, taskVisibleWhere(viewer)] },
    select: { id: true },
  });
  return new Set(seen.map((task) => task.id));
}

// NOTE: fazer-ai/projects#1317. A comment write's answer again, for the reader asking now: an
// idempotent replay answers what was recorded, whose `mergedFrom` named the source to whoever wrote it
// (`seenSources`); a source this reader cannot open now reads as null, as the merge's own summary does
// (`visibleSummary`). Every `mergedFrom` in the answer counts (`before`, `after`, `created`, a page).
export async function visibleMergedFrom<T>(
  viewer: ProjectViewer,
  answer: T,
): Promise<T> {
  const named = new Set<string>();
  const walk = (
    node: unknown,
    visit: (owner: Record<string, unknown>) => void,
  ) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visit);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    visit(record);
    for (const value of Object.values(record)) walk(value, visit);
  };
  const sourceOf = (record: Record<string, unknown>) => {
    const from = record.mergedFrom;
    return from !== null &&
      typeof from === "object" &&
      typeof (from as { id?: unknown }).id === "string" &&
      /^\d+$/.test((from as { id: string }).id)
      ? (from as { id: string }).id
      : null;
  };
  walk(answer, (record) => {
    const id = sourceOf(record);
    if (id !== null) named.add(id);
  });
  if (named.size === 0) return answer;
  const seen = new Set(
    (
      await prisma.task.findMany({
        where: {
          AND: [
            { orgId: viewer.orgId },
            { number: { in: [...named].map(BigInt) } },
            taskVisibleWhere(viewer),
          ],
        },
        select: { number: true },
      })
    ).map((task) => task.number.toString()),
  );
  const copy = structuredClone(answer);
  walk(copy, (record) => {
    const id = sourceOf(record);
    if (id !== null && !seen.has(id)) record.mergedFrom = null;
  });
  return copy;
}

function mergedFromOf(
  numbers: NumberLookup,
  taskId: bigint | null,
): { id: string } | null {
  if (taskId === null) return null;
  const id = numbers.wire("task", taskId);
  return id === null ? null : { id };
}

// NOTE: a root deleted while it had replies says only that it was there.
function placeholderOf(view: CommentView): CommentView {
  return {
    ...view,
    body: "",
    mentionUserIds: [],
    mentionedHandles: [],
    reactions: [],
  };
}

// NOTE: each root with its newest `REPLIES_SHOWN` replies, oldest first, and its count of replies.
async function threadsOf(
  db: Db,
  roots: readonly CommentRow[],
  viewer: ProjectViewer,
): Promise<ThreadView[]> {
  if (roots.length === 0) return [];
  const rootIds = roots.map((row) => row.id);
  const [counts, newest] = await Promise.all([
    db.comment.groupBy({
      by: ["parentId"],
      where: { parentId: { in: rootIds }, deletedAt: null },
      _count: { _all: true },
    }),
    db.$queryRaw<{ id: bigint }[]>`
      SELECT "id" FROM (
        SELECT "id", ROW_NUMBER() OVER (PARTITION BY "parent_id" ORDER BY "created_at" DESC, "id" DESC) AS "n"
        FROM "comments"
        WHERE "parent_id" IN (${Prisma.join(rootIds)}) AND "deleted_at" IS NULL
      ) AS "ranked"
      WHERE "n" <= ${REPLIES_SHOWN}`,
  ]);
  const replyRows =
    newest.length === 0
      ? []
      : await db.comment.findMany({
          where: { id: { in: newest.map((row) => row.id) } },
          orderBy: COMMENT_ORDER,
          select: COMMENT_SELECT,
        });
  const [rootViews, replyViews] = await Promise.all([
    serializeComments(db, roots, viewer),
    serializeComments(db, replyRows, viewer),
  ]);
  const countOf = new Map(
    counts.map((row) => [row.parentId?.toString(), row._count._all]),
  );
  return rootViews.map((view, i) => {
    const deleted = roots[i]?.deletedAt !== null;
    return {
      ...(deleted ? placeholderOf(view) : view),
      replies: replyViews.filter((reply) => reply.parentId === view.id),
      repliesCount: countOf.get(view.id) ?? 0,
      deleted,
    };
  });
}

async function serializeComment(
  db: Db,
  row: CommentRow,
  viewer: ProjectViewer,
): Promise<CommentView> {
  const [view] = await serializeComments(db, [row], viewer);
  return view as CommentView;
}

// NOTE: The first 200 characters (code points, so an emoji is never cut in half), which is what the
// feed and the fase-2 notification show instead of the whole body.
export function excerptOf(body: string): string {
  return Array.from(body).slice(0, COMMENT_EXCERPT_LENGTH).join("");
}

function requireText(body: string): void {
  if (!/\S/.test(body)) throw new CommentBodyBlankError();
}

function notFoundFor(target: CommentTarget): TaskNotFoundError {
  return new TaskNotFoundError(target.type === "TASK" ? "task" : "project");
}

async function isTargetVisible(
  db: Db,
  viewer: ProjectViewer,
  target: CommentTarget,
): Promise<boolean> {
  if (target.type === "TASK") {
    const task = await db.task.findFirst({
      where: { AND: [{ id: target.id }, taskVisibleWhere(viewer)] },
      select: { id: true },
    });
    return task !== null;
  }
  const project = await db.project.findFirst({
    where: { AND: [{ id: target.id }, visibleWhere(viewer)] },
    select: { id: true },
  });
  return project !== null;
}

// NOTE: The entity a comment is written on, inside the write: share-locked so a concurrent delete
// either lands first (and is seen) or waits for the comment to commit.
async function requireTarget(
  tx: TransactionClient,
  viewer: ProjectViewer,
  target: CommentTarget,
): Promise<void> {
  if (target.type === "TASK") {
    await requireVisibleTask(tx, viewer, target.id);
    return;
  }
  await tx.$queryRaw`SELECT "id" FROM "projects" WHERE "id" = ${target.id} FOR SHARE`;
  if (!(await isTargetVisible(tx, viewer, target))) {
    throw notFoundFor(target);
  }
}

// NOTE: fazer-ai/projects#313. A comment written, edited or deleted on a task is announced to the
// task's audience as `tasks.changed` with the action `comments`, after the commit like every task
// event, so an open panel elsewhere rereads the task's comments, activity and count. It carries ids
// only, never the body. A project's thread is announced to the project's audience as
// `projects.changed` with the action `comments` (fazer-ai/projects#407), so an open thread rereads.
async function announce(
  tx: TransactionClient,
  changes: TaskChange[] | undefined,
  target: CommentTarget,
  inboxOf: readonly bigint[] = [],
): Promise<void> {
  if (!changes) return;
  const withInbox = (found: TaskChange[]) =>
    inboxOf.length === 0
      ? found
      : found.map((change, i) => (i === 0 ? { ...change, inboxOf } : change));
  if (target.type === "PROJECT") {
    changes.push(
      ...withInbox(
        await withAudiences(tx, [
          { taskId: 0n, projectId: target.id, action: "project_comments" },
        ]),
      ),
    );
    return;
  }
  const task = await tx.task.findUnique({
    where: { id: target.id },
    select: { id: true, projectId: true },
  });
  if (!task) return;
  changes.push(
    ...withInbox(
      await withAudiences(tx, [
        { taskId: task.id, projectId: task.projectId, action: "comments" },
      ]),
    ),
  );
}

// NOTE: fazer-ai/projects#470. What a delete or an edit did to the notifications of the comment,
// named by handle for the caller (REST and MCP answer it as `notifications`).
export interface CommentNotificationOutcome {
  handle: string;
  channel: "WEB" | "PUSH" | "EMAIL" | null;
  outcome: NotificationOutcomeKind;
}

async function outcomesByHandle(
  tx: TransactionClient,
  outcomes: readonly NotificationOutcome[],
): Promise<CommentNotificationOutcome[]> {
  if (outcomes.length === 0) return [];
  const handles = new Map(
    (
      await tx.user.findMany({
        where: { id: { in: [...new Set(outcomes.map((o) => o.userId))] } },
        select: { id: true, handle: true },
      })
    ).map((user) => [user.id, user.handle]),
  );
  return outcomes.flatMap((o) => {
    const handle = handles.get(o.userId);
    return handle === undefined
      ? []
      : [
          {
            handle,
            channel: o.channel,
            outcome: o.outcome,
          },
        ];
  });
}

// NOTE: Whether privacy alone hides the entity from this viewer, deletion aside.
async function hiddenByPrivacy(
  viewer: ProjectViewer,
  target: CommentTarget,
): Promise<boolean> {
  const visible =
    target.type === "TASK"
      ? await prisma.task.count({
          where: { id: target.id, project: privacyWhere(viewer) },
        })
      : await prisma.project.count({
          where: { AND: [{ id: target.id }, privacyWhere(viewer)] },
        });
  return visible === 0;
}

// NOTE: The reauthorization every comment write runs BEFORE the idempotency ledger, replays
// included, for the credential asking now (see `authorizeTasks`): by privacy and not by deletion,
// so the replay of a DELETE still gets the 200 it recorded.
export async function authorizeCommentTarget(
  viewer: ProjectViewer,
  target: CommentTarget,
): Promise<void> {
  if (await hiddenByPrivacy(viewer, target)) throw notFoundFor(target);
}

export async function authorizeComment(
  viewer: ProjectViewer,
  id: bigint,
): Promise<void> {
  const row = await prisma.comment.findUnique({
    where: { id },
    select: {
      entityType: true,
      entityId: true,
      authorId: true,
      deletedAt: true,
      author: { select: { ownerId: true } },
    },
  });
  if (!row) throw new CommentNotFoundError();
  const target = {
    type: row.entityType as CommentEntityType,
    id: row.entityId,
  };
  // NOTE: A caller who could not change this comment anyway gets the exact same 404 a gone or
  // invisible one answers: deleted-or-invisible before author-or-admin, so a probe cannot tell a
  // deleted comment (or one whose task or project is itself gone) apart from one that never
  // existed. The author or an admin skip straight to the privacy-only check every other write
  // route runs here (see `authorizeTasks`), so THEIR replay of an already-recorded DELETE still
  // gets the response it recorded, even though the comment is deleted by then.
  if (!mayChange(row, viewer)) {
    if (row.deletedAt !== null) throw new CommentNotFoundError();
    if (!(await isTargetVisible(prisma, viewer, target))) {
      throw new CommentNotFoundError();
    }
    throw new CommentForbiddenError();
  }
  if (await hiddenByPrivacy(viewer, target)) throw new CommentNotFoundError();
}

// NOTE: fazer-ai/projects#407. The check a reaction runs before the idempotency ledger, replays
// included: the comment exists and its entity is one this caller may see, by privacy (a replay of
// a reaction to a comment deleted since still answers what it recorded). Anything else is the 404.
export async function authorizeCommentReader(
  viewer: ProjectViewer,
  id: bigint,
): Promise<void> {
  const row = await prisma.comment.findUnique({
    where: { id },
    select: { entityType: true, entityId: true },
  });
  if (!row) throw new CommentNotFoundError();
  const target = {
    type: row.entityType as CommentEntityType,
    id: row.entityId,
  };
  if (await hiddenByPrivacy(viewer, target)) throw new CommentNotFoundError();
}

// NOTE: Who may edit or delete a comment: its author; the person who owns the agent that wrote it;
// the agent of the person who wrote it (an agent's `visibleAs` is its owner), and not a sibling
// agent of the same owner (fazer-ai/projects#265); or an admin, which is the admin SCOPE of the
// credential and not the role of the person, exactly like projects: an admin's narrower key does
// not moderate.
function mayChange(
  row: { authorId: bigint; author: { ownerId: bigint | null } },
  viewer: ProjectViewer,
): boolean {
  return (
    row.authorId === viewer.userId ||
    row.author.ownerId === viewer.userId ||
    row.authorId === viewer.visibleAs ||
    viewer.isAdmin
  );
}

export async function listComments(
  viewer: ProjectViewer,
  target: CommentTarget,
  options: { limit: number; offset: number },
): Promise<{
  data: ThreadView[];
  total: number;
  limit: number;
  offset: number;
} | null> {
  // NOTE: The visibility check and the data queries below run in one REPEATABLE READ transaction,
  // not as a plain pre-check: Postgres freezes the snapshot at the transaction's first statement,
  // so a project turning private (or membership being revoked) between the check and the fetch
  // cannot show comments the check itself would have refused, or comments written after access was
  // revoked. A bare `prisma` pre-check followed by unguarded queries left exactly that window open.
  return prisma.$transaction(
    async (tx) => {
      if (!(await isTargetVisible(tx, viewer, target))) return null;
      // NOTE: fazer-ai/projects#458. A page counts roots, each with its replies; a root deleted
      // while it has replies stays, as a placeholder.
      const where = {
        entityType: target.type,
        entityId: target.id,
        parentId: null,
        OR: [{ deletedAt: null }, { replies: { some: { deletedAt: null } } }],
      };
      const [total, rows] = await Promise.all([
        tx.comment.count({ where }),
        tx.comment.findMany({
          where,
          orderBy: COMMENT_ORDER,
          skip: options.offset,
          take: options.limit,
          select: COMMENT_SELECT,
        }),
      ]);
      return {
        data: await threadsOf(tx, rows, viewer),
        total,
        limit: options.limit,
        offset: options.offset,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

// NOTE: fazer-ai/projects#458. Every reply of a root, oldest first, for the thread's "N more
// replies": a root that is gone with no reply left, or on an entity the caller cannot see, is null.
// NOTE: fazer-ai/projects#1317. One comment, as a thread shows it, so a screen holding a draft of one
// a merge or its undo moved can say where it is now. null for a comment that is gone, deleted, or on
// a task or project the caller cannot see.
export async function getComment(
  viewer: ProjectViewer,
  id: bigint,
): Promise<CommentView | null> {
  return prisma.$transaction(async (tx) => {
    const row = await tx.comment.findUnique({
      where: { id },
      select: COMMENT_SELECT,
    });
    if (!row || row.deletedAt !== null) return null;
    const target = {
      type: row.entityType as CommentEntityType,
      id: row.entityId,
    };
    if (!(await isTargetVisible(tx, viewer, target))) return null;
    return serializeComment(tx, row, viewer);
  });
}

export async function listReplies(
  viewer: ProjectViewer,
  rootId: bigint,
  options: { limit: number; offset: number },
): Promise<{
  data: CommentView[];
  total: number;
  limit: number;
  offset: number;
} | null> {
  return prisma.$transaction(
    async (tx) => {
      const root = await tx.comment.findUnique({
        where: { id: rootId },
        select: { entityType: true, entityId: true, parentId: true },
      });
      if (!root || root.parentId !== null) return null;
      const target = {
        type: root.entityType as CommentEntityType,
        id: root.entityId,
      };
      if (!(await isTargetVisible(tx, viewer, target))) return null;
      const where = { parentId: rootId, deletedAt: null };
      const [total, rows] = await Promise.all([
        tx.comment.count({ where }),
        tx.comment.findMany({
          where,
          orderBy: COMMENT_ORDER,
          skip: options.offset,
          take: options.limit,
          select: COMMENT_SELECT,
        }),
      ]);
      if (total === 0) {
        const live = await tx.comment.count({
          where: { id: rootId, deletedAt: null },
        });
        if (live === 0) return null;
      }
      return {
        data: await serializeComments(tx, rows, viewer),
        total,
        limit: options.limit,
        offset: options.offset,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
}

export type WrittenComment = CommentView & {
  // NOTE: fazer-ai/projects#1126. Whom it mentions that cannot see where it was written.
  withoutAccess: PersonWithoutAccess[];
};

async function withoutAccessTo(
  tx: TransactionClient,
  target: CommentTarget,
  mentioned: readonly bigint[],
): Promise<PersonWithoutAccess[]> {
  if (mentioned.length === 0) return [];
  const projectId =
    target.type === "PROJECT"
      ? target.id
      : (
          await tx.task.findUniqueOrThrow({
            where: { id: target.id },
            select: { projectId: true },
          })
        ).projectId;
  return peopleWithoutAccess(tx, projectId, { mentioned });
}

export async function createComment(
  target: CommentTarget,
  body: string,
  actor: TaskActor,
  tx: TransactionClient,
  // NOTE: fazer-ai/projects#259. What else the comment's activity carries: a comment that asks for
  // changes on a review says so (`review`), and the dispatcher notifies from it.
  extraMeta: Record<string, unknown> = {},
  changes?: TaskChange[],
  // NOTE: fazer-ai/projects#458. The root it answers, already checked by `createReply`.
  parentId: bigint | null = null,
): Promise<WrittenComment> {
  requireText(body);
  const { viewer } = actor;
  await requireTarget(tx, viewer, target);
  const mentions = await resolveMentions(tx, body, viewer.orgId);
  const row = await tx.comment.create({
    data: {
      orgId: viewer.orgId,
      entityType: target.type,
      entityId: target.id,
      authorId: viewer.userId,
      authorVia: actor.via,
      body,
      mentionUserIds: mentions.userIds,
      parentId,
    },
    select: COMMENT_SELECT,
  });
  const subscribed = [
    ...(await addSubscriptions(
      tx,
      viewer.orgId,
      target,
      [viewer.userId],
      "COMMENTER",
    )),
    ...(await addSubscriptions(
      tx,
      viewer.orgId,
      target,
      mentions.userIds,
      "MENTIONED",
    )),
  ];
  const view = await serializeComment(tx, row, viewer);
  const withoutAccess = await withoutAccessTo(tx, target, mentions.userIds);
  await recordActivity(tx, {
    orgId: viewer.orgId,
    entityType: target.type,
    entityId: target.id,
    actorId: viewer.userId,
    actorVia: actor.via,
    action: "comment.created",
    meta: {
      commentId: view.id,
      mentionedUserIds: view.mentionUserIds,
      excerpt: excerptOf(body),
      ...extraMeta,
    },
  });
  await recordSubscriptionChanges(tx, target, subscribed, {
    actorId: viewer.userId,
    via: actor.via,
    orgId: viewer.orgId,
  });
  await announce(tx, changes, target);
  return { ...view, withoutAccess };
}

// NOTE: fazer-ai/projects#458. A reply, on the root the answered comment belongs to (a reply to a
// reply joins the same thread). The answered comment and its root are share-locked, so a delete
// either lands first (and the reply is a 404) or waits. Its `comment.created` carries the root
// (`meta.parentId`) and who is in the thread (`meta.threadUserIds`: the root's author and whoever
// replied, the replier aside), whom the dispatcher tells of it besides the entity's subscribers.
export async function createReply(
  answeredId: bigint,
  body: string,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
  expectedTaskId?: bigint,
): Promise<WrittenComment> {
  requireText(body);
  const { viewer } = actor;
  await tx.$queryRaw`SELECT "id" FROM "comments" WHERE "id" = ${answeredId} FOR SHARE`;
  const answered = await tx.comment.findUnique({
    where: { id: answeredId },
    select: { parentId: true, deletedAt: true },
  });
  // NOTE: a deleted root is still answered while replies of it are live (holdout s8 on #488): it
  // stays in the thread as its placeholder. A deleted reply is not.
  if (!answered || (answered.deletedAt !== null && answered.parentId !== null))
    throw new CommentNotFoundError();
  const rootId = answered.parentId ?? answeredId;
  if (answered.parentId !== null)
    await tx.$queryRaw`SELECT "id" FROM "comments" WHERE "id" = ${rootId} FOR SHARE`;
  const root = await tx.comment.findUnique({
    where: { id: rootId },
    select: {
      entityType: true,
      entityId: true,
      authorId: true,
      deletedAt: true,
    },
  });
  if (!root) throw new CommentNotFoundError();
  const target = {
    type: root.entityType as CommentEntityType,
    id: root.entityId,
  };
  if (!(await isTargetVisible(tx, viewer, target)))
    throw new CommentNotFoundError();
  await requireOnTask(tx, target, expectedTaskId);
  const repliers = await tx.comment.findMany({
    where: { parentId: rootId, deletedAt: null },
    select: { authorId: true },
    distinct: ["authorId"],
  });
  if (root.deletedAt !== null && repliers.length === 0)
    throw new CommentNotFoundError();
  // NOTE: fazer-ai/projects#501. An agent in the thread stands for its owner, as its visibility does
  // (`visibilityUserIdOf`): agents are never recipients, so a thread an agent opened told no one.
  // The replier aside, after that: an agent of the owner's replying in its own thread leaves the
  // owner in it, and the dispatcher's actor rule decides (the default agent is the owner).
  const authorIds = [root.authorId, ...repliers.map((reply) => reply.authorId)];
  const owners = new Map(
    (
      await tx.user.findMany({
        where: { id: { in: authorIds }, ownerId: { not: null } },
        select: { id: true, ownerId: true },
      })
    ).map((agent) => [agent.id, agent.ownerId as bigint]),
  );
  const threadUserIds = [
    ...new Set(
      authorIds
        .map((id) => owners.get(id) ?? id)
        .filter((id) => id !== viewer.userId),
    ),
  ].map(String);
  return createComment(
    target,
    body,
    actor,
    tx,
    { parentId: rootId.toString(), threadUserIds },
    changes,
    rootId,
  );
}

// NOTE: fazer-ai/projects#1317. Under the comment's lock (a merge and its undo lock every thread they
// move), so the thread cannot move between this and the write.
async function requireOnTask(
  tx: TransactionClient,
  target: CommentTarget,
  expectedTaskId: bigint | undefined,
): Promise<void> {
  if (expectedTaskId === undefined) return;
  if (target.type === "TASK" && target.id === expectedTaskId) return;
  const now =
    target.type === "TASK"
      ? await tx.task.findUnique({
          where: { id: target.id },
          select: { number: true },
        })
      : null;
  throw new CommentMovedError(now?.number.toString() ?? null);
}

// NOTE: Locked, then checked in the order a probe must not be able to tell apart: a comment that
// is gone and one on an entity the caller cannot see are the same 404, and only then does
// authorship decide between a 403 and the write.
async function lockChangeableComment(
  tx: TransactionClient,
  viewer: ProjectViewer,
  id: bigint,
): Promise<{ row: CommentRow; target: CommentTarget }> {
  await tx.$queryRaw`SELECT "id" FROM "comments" WHERE "id" = ${id} FOR UPDATE`;
  const row = await tx.comment.findUnique({
    where: { id },
    select: COMMENT_SELECT,
  });
  if (!row || row.deletedAt !== null) throw new CommentNotFoundError();
  const target = {
    type: row.entityType as CommentEntityType,
    id: row.entityId,
  };
  if (!(await isTargetVisible(tx, viewer, target))) {
    throw new CommentNotFoundError();
  }
  if (!mayChange(row, viewer)) throw new CommentForbiddenError();
  return { row, target };
}

// NOTE: Re-reads the mentions and stamps `editedAt` and `editedById`. Only a mention the edit ADDED
// subscribes and lands in `meta.mentionedUserIds` (the list the fase-2 dispatcher notifies), so
// fixing a typo in a comment never pings the people it already named. The same body again is not an
// edit. Returns the comment as the lock found it and as the edit left it (MCP answers both, REST
// the second), and what the mentions it took out did to their notifications (fazer-ai/projects#470).
export async function updateComment(
  id: bigint,
  body: string,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
  expectedTaskId?: bigint,
): Promise<{
  before: CommentView;
  after: CommentView;
  notifications: CommentNotificationOutcome[];
  withoutAccess: PersonWithoutAccess[];
}> {
  const { viewer } = actor;
  const { row, target } = await lockChangeableComment(tx, viewer, id);
  await requireOnTask(tx, target, expectedTaskId);
  requireText(body);
  const found = await serializeComment(tx, row, viewer);
  if (body === row.body)
    return {
      before: found,
      after: found,
      notifications: [],
      withoutAccess: [],
    };
  const mentions = await resolveMentions(tx, body, viewer.orgId);
  const added = mentions.userIds.filter(
    (userId) => !row.mentionUserIds.includes(userId),
  );
  const removed = row.mentionUserIds.filter(
    (userId) => !mentions.userIds.includes(userId),
  );
  const updated = await tx.comment.update({
    where: { id },
    data: {
      body,
      mentionUserIds: mentions.userIds,
      editedAt: new Date(),
      editedById: viewer.userId,
    },
    select: COMMENT_SELECT,
  });
  const subscribed = await addSubscriptions(
    tx,
    viewer.orgId,
    target,
    added,
    "MENTIONED",
  );
  const view = await serializeComment(tx, updated, viewer);
  const withoutAccess = await withoutAccessTo(tx, target, added);
  // NOTE: before the activities, which stay the write's last statements (docs/api.md).
  const retraction = await retractMentionsNow(
    tx,
    { entityType: target.type, entityId: target.id },
    view.id,
    removed,
  );
  const before: Record<string, unknown> = { body: row.body };
  const after: Record<string, unknown> = { body };
  const mentionsChanged =
    row.mentionUserIds.length !== mentions.userIds.length ||
    row.mentionUserIds.some((userId, i) => userId !== mentions.userIds[i]);
  if (mentionsChanged) {
    before.mentionUserIds = row.mentionUserIds.map(String);
    after.mentionUserIds = view.mentionUserIds;
  }
  await recordActivity(tx, {
    orgId: viewer.orgId,
    entityType: target.type,
    entityId: target.id,
    actorId: viewer.userId,
    actorVia: actor.via,
    action: "comment.updated",
    before,
    after,
    meta: {
      commentId: view.id,
      mentionedUserIds: added.map(String),
      excerpt: excerptOf(body),
    },
  });
  await recordSubscriptionChanges(tx, target, subscribed, {
    actorId: viewer.userId,
    via: actor.via,
    orgId: viewer.orgId,
  });
  await announce(tx, changes, target, retraction.touched);
  return {
    before: found,
    after: view,
    notifications: await outcomesByHandle(tx, retraction.outcomes),
    withoutAccess,
  };
}

// NOTE: fazer-ai/projects#454. One box of a comment flipped, by whoever may edit the comment (the
// author, as `mayChange` reads it): ticking a box rewrites what that person wrote. The same rules as
// the description's (`toggleTaskChecklistItem`), and the write is an ordinary edit.
export async function toggleCommentChecklistItem(
  id: bigint,
  toggle: ChecklistToggle,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<{
  before: CommentView;
  after: CommentView;
  notifications: CommentNotificationOutcome[];
}> {
  const { row } = await lockChangeableComment(tx, actor.viewer, id);
  const body = toggleChecklistItem(row.body, toggle);
  if (body === null) {
    throw new CommentChecklistConflictError(
      await serializeComment(tx, row, actor.viewer),
    );
  }
  return updateComment(id, body, actor, tx, changes);
}

// NOTE: Soft: the row keeps its body with `deletedAt`, and the comment answers 404 from then on.
// Returns the comment as it was, for MCP's `before`, and what the deletion did to the notifications
// it caused (fazer-ai/projects#470).
export async function deleteComment(
  id: bigint,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<{
  before: CommentView;
  notifications: CommentNotificationOutcome[];
}> {
  const { viewer } = actor;
  const { row, target } = await lockChangeableComment(tx, viewer, id);
  const found = await serializeComment(tx, row, viewer);
  const deletedAt = new Date();
  await tx.comment.update({ where: { id }, data: { deletedAt } });
  // NOTE: a deleted comment takes its reactions with it (fazer-ai/projects#407).
  await tx.commentReaction.deleteMany({ where: { commentId: id } });
  // NOTE: before the activity, which stays the write's last statement (docs/api.md): the retraction
  // can wait on the dispatcher's lock and on notification rows.
  const retraction = await retractCommentNow(
    tx,
    row.id.toString(),
    row.mentionUserIds,
  );
  await recordActivity(tx, {
    orgId: viewer.orgId,
    entityType: target.type,
    entityId: target.id,
    actorId: viewer.userId,
    actorVia: actor.via,
    action: "comment.deleted",
    before: { deletedAt: null },
    after: { deletedAt: deletedAt.toISOString() },
    meta: { commentId: row.id.toString(), excerpt: excerptOf(row.body) },
  });
  await announce(tx, changes, target, retraction.touched);
  return {
    before: found,
    notifications: await outcomesByHandle(tx, retraction.outcomes),
  };
}

// NOTE: fazer-ai/projects#407. Adds or removes this caller's reaction. Anyone who sees the comment may
// react, as themselves (an agent too). The comment is share-locked so a delete either lands first
// (and the reaction is a 404) or waits; the row's key makes a second add of the same emoji do
// nothing, and removing one that is not there does nothing either. A change records
// `comment.reacted` or `comment.unreacted` on the comment's entity, for `/changes` (never a
// notification, and left out of the task's history), and is announced like a comment.
export async function reactToComment(
  id: bigint,
  emoji: string,
  add: boolean,
  actor: TaskActor,
  tx: TransactionClient,
  changes?: TaskChange[],
): Promise<{ before: CommentView; after: CommentView }> {
  const { viewer } = actor;
  if (!isReactionEmoji(emoji)) throw new CommentReactionEmojiError();
  await tx.$queryRaw`SELECT "id" FROM "comments" WHERE "id" = ${id} FOR SHARE`;
  const row = await tx.comment.findUnique({
    where: { id },
    select: COMMENT_SELECT,
  });
  if (!row || row.deletedAt !== null) throw new CommentNotFoundError();
  const target = {
    type: row.entityType as CommentEntityType,
    id: row.entityId,
  };
  if (!(await isTargetVisible(tx, viewer, target))) {
    throw new CommentNotFoundError();
  }
  const before = await serializeComment(tx, row, viewer);
  const changed = add
    ? await tx.$executeRaw`
        INSERT INTO "comment_reactions" ("comment_id", "user_id", "emoji", "org_id")
        VALUES (${id}, ${viewer.userId}, ${emoji}, ${viewer.orgId})
        ON CONFLICT DO NOTHING
      `
    : (
        await tx.commentReaction.deleteMany({
          where: { commentId: id, userId: viewer.userId, emoji },
        })
      ).count;
  // NOTE: reread even when nothing changed: a concurrent add of the same reaction read the empty list
  // too, and its INSERT that waited and did nothing would answer (and the ledger keep) that stale
  // list (Codex r1 on #436).
  const after = await serializeComment(
    tx,
    (await tx.comment.findUnique({
      where: { id },
      select: COMMENT_SELECT,
    })) as CommentRow,
    viewer,
  );
  if (changed === 0) return { before: after, after };
  await recordActivity(tx, {
    orgId: viewer.orgId,
    entityType: target.type,
    entityId: target.id,
    actorId: viewer.userId,
    actorVia: actor.via,
    action: add ? "comment.reacted" : "comment.unreacted",
    meta: { commentId: row.id.toString(), emoji },
  });
  await announce(tx, changes, target);
  return { before, after };
}
