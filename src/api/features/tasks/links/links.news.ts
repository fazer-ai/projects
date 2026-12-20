import type { Prisma } from "@/../generated/prisma/client";
import type prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";

// NOTE: fazer-ai/projects#1238 (docs/collaboration.md, "What changed on a linked task"). What other
// people did on a task after a point, summed up for an agent: the comments, inline while short, and
// the names of the fields that moved. One reader serves both the linked task's `news` in a task's
// read (after the time the reader's task last changed) and `agent_session_news` (after the activity
// a session had seen). Measured in phase 0 of #1770: a model that read "1 new comment, read it" went
// to read it 2 times in 3, and one that got the comment inline saw the change 3 times in 3.

export const NEWS_COMMENT_BODY_MAX = 400;
export const NEWS_COMMENTS_MAX = 3;
const NEWS_ACTIVITY_SCAN = 500;

export interface NewsComment {
  id: string;
  // NOTE: `@handle`, and for an agent `@handle (agent of @owner)`: whether a person or someone's
  // agent wrote it is what a model weighs before acting on it.
  by: string;
  at: string;
  body: string;
  truncated: boolean;
}

// NOTE: who last moved a field and when: a model weighs a status a person set differently from one
// another agent set, the same as a comment (the verifier's s8 and s10 on #1244).
export interface NewsChange {
  what: string;
  by: string;
  at: string;
}

export interface TaskNews {
  // NOTE: the newest comments, oldest first, at most NEWS_COMMENTS_MAX; `commentsCount` counts all.
  comments: NewsComment[];
  commentsCount: number;
  // NOTE: what else moved, by name (status, description, title, dates, assignees, links...), in the
  // order it first moved, each with who moved it last and when.
  changed: NewsChange[];
  lastAt: string;
}

// NOTE: an activity's name for a reader, or null for what is not news to someone working from the
// task (its place in a list, a reminder, a subscription).
const ACTION_CHANGES: Record<string, string | null> = {
  "task.completed": "completed",
  "task.reopened": "reopened",
  "task.assigned": "assignees",
  "task.unassigned": "assignees",
  "task.moved": "project",
  "task.attachment_added": "attachments",
  "task.attachment_removed": "attachments",
  "link.created": "links",
  "link.deleted": "links",
  "comment.updated": "comment edited",
  "review.requested": "review",
  "review.approved": "review",
  "review.changes_requested": "review",
  "review.canceled": "review",
};

const FIELD_CHANGES: Record<string, string | null> = {
  statusId: "status",
  status: "status",
  description: "description",
  title: "title",
  dueAt: "dates",
  startAt: "dates",
  allDay: "dates",
  timezone: "dates",
  priority: "priority",
  labelIds: "labels",
  labels: "labels",
  projectId: "project",
  recurrence: "recurrence",
  doneAt: null,
  doneById: null,
  sortOrder: null,
};

const NEWS_ACTIONS = [
  "comment.created",
  "task.updated",
  ...Object.keys(ACTION_CHANGES),
];

export type NewsSince =
  | { kind: "time"; at: Date }
  | { kind: "activity"; afterId: bigint };

function changesOf(action: string, after: Prisma.JsonValue): string[] {
  if (action !== "task.updated") {
    const name = ACTION_CHANGES[action];
    return name ? [name] : [];
  }
  if (!after || typeof after !== "object" || Array.isArray(after)) return [];
  const names: string[] = [];
  for (const key of Object.keys(after)) {
    const name = key in FIELD_CHANGES ? FIELD_CHANGES[key] : key;
    if (name) names.push(name);
  }
  return names;
}

type Author = {
  handle: string;
  kind: string;
  owner: { handle: string } | null;
};

const AUTHOR_SELECT = {
  handle: true,
  kind: true,
  owner: { select: { handle: true } },
} as const;

function byOf(author: Author): string {
  return author.kind === "AGENT" && author.owner
    ? `@${author.handle} (agent of @${author.owner.handle})`
    : `@${author.handle}`;
}

function commentIdOf(meta: Prisma.JsonValue): bigint | null {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const id = (meta as Record<string, unknown>).commentId;
  return typeof id === "string" && /^[0-9]+$/.test(id) ? BigInt(id) : null;
}

// NOTE: the news of each task after its own point, leaving out what `excludeActorId` did (the reader
// knows its own writes) and what no one did (a recurrence's roll). `upTo` caps the activity read,
// for a session that records how far it was told. A task with nothing new is absent from the map.
// The caller already knows the reader sees every one of `since`'s tasks, and a comment on a visible
// task is visible.
export async function newsOfTasks(
  db: TransactionClient | typeof prisma,
  since: ReadonlyMap<bigint, NewsSince>,
  excludeActorId: bigint,
  upTo?: bigint,
): Promise<Map<bigint, TaskNews>> {
  const result = new Map<bigint, TaskNews>();
  if (since.size === 0) return result;
  const ids = [...since.keys()];
  const times = [...since.values()].flatMap((s) =>
    s.kind === "time" ? [s.at] : [],
  );
  const afterIds = [...since.values()].flatMap((s) =>
    s.kind === "activity" ? [s.afterId] : [],
  );
  const floor: Prisma.ActivityWhereInput[] = [];
  if (times.length > 0) {
    floor.push({
      createdAt: { gt: new Date(Math.min(...times.map((t) => t.getTime()))) },
    });
  }
  if (afterIds.length > 0) {
    floor.push({
      id: { gt: afterIds.reduce((a, b) => (a < b ? a : b)) },
    });
  }
  const rows = await db.activity.findMany({
    where: {
      entityType: "TASK",
      entityId: { in: ids },
      action: { in: NEWS_ACTIONS },
      actorId: { not: null },
      NOT: { actorId: excludeActorId },
      ...(upTo !== undefined ? { id: { lte: upTo } } : {}),
      OR: floor,
    },
    orderBy: { id: "desc" },
    take: NEWS_ACTIVITY_SCAN,
    select: {
      id: true,
      entityId: true,
      action: true,
      after: true,
      meta: true,
      createdAt: true,
      actor: { select: AUTHOR_SELECT },
    },
  });
  const kept = rows
    .filter((row) => {
      const point = since.get(row.entityId);
      if (!point) return false;
      return point.kind === "time"
        ? row.createdAt > point.at
        : row.id > point.afterId;
    })
    .reverse();
  if (kept.length === 0) return result;
  const commentIds = kept.flatMap((row) => {
    const id = row.action === "comment.created" ? commentIdOf(row.meta) : null;
    return id === null ? [] : [id];
  });
  const comments = commentIds.length
    ? await db.comment.findMany({
        where: { id: { in: commentIds }, deletedAt: null },
        select: {
          id: true,
          body: true,
          createdAt: true,
          entityType: true,
          entityId: true,
          author: { select: AUTHOR_SELECT },
        },
      })
    : [];
  const byComment = new Map(comments.map((c) => [c.id, c]));
  for (const row of kept) {
    let news = result.get(row.entityId);
    if (!news) {
      news = { comments: [], commentsCount: 0, changed: [], lastAt: "" };
      result.set(row.entityId, news);
    }
    news.lastAt = row.createdAt.toISOString();
    if (row.action === "comment.created") {
      const id = commentIdOf(row.meta);
      const comment = id === null ? undefined : byComment.get(id);
      // NOTE: fazer-ai/projects#1241. A comment a merge or its undo moved off this task since is no
      // longer its news: its text belongs to the readers of the task it is on now.
      if (comment?.entityType !== "TASK" || comment.entityId !== row.entityId)
        continue;
      news.commentsCount += 1;
      const chars = Array.from(comment.body);
      news.comments.push({
        id: comment.id.toString(),
        by: byOf(comment.author),
        at: comment.createdAt.toISOString(),
        body: chars.slice(0, NEWS_COMMENT_BODY_MAX).join(""),
        truncated: chars.length > NEWS_COMMENT_BODY_MAX,
      });
      if (news.comments.length > NEWS_COMMENTS_MAX) news.comments.shift();
      continue;
    }
    if (!row.actor) continue;
    const by = byOf(row.actor);
    const at = row.createdAt.toISOString();
    for (const what of changesOf(row.action, row.after)) {
      const known = news.changed.find((change) => change.what === what);
      if (known) {
        known.by = by;
        known.at = at;
      } else news.changed.push({ what, by, at });
    }
  }
  for (const [id, news] of result) {
    if (news.commentsCount === 0 && news.changed.length === 0) {
      result.delete(id);
    }
  }
  return result;
}
