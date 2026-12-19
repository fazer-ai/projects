import type { Comment, CommentsPage, ThreadComment } from "@/client/lib/tasks";

// NOTE: fazer-ai/projects#458. A thread's page lists root comments, each with its newest replies.
// These walk a page as the comments it holds, roots and replies alike, so what the panel does to a
// comment (an edit confirmed, a delete, the server's id for one written offline) reaches a reply too.

export function asThread(comment: Comment): ThreadComment {
  return { ...comment, replies: [], repliesCount: 0, deleted: false };
}

export function commentsOf(page: CommentsPage | undefined): Comment[] {
  return (page?.data ?? []).flatMap((root) => [root, ...root.replies]);
}

// NOTE: a root deleted with replies left stays as a placeholder, as the server lists it.
export function placeholderOf(root: ThreadComment): ThreadComment {
  return {
    ...root,
    body: "",
    mentionedHandles: [],
    reactions: [],
    deleted: true,
  };
}

// NOTE: `keep` answers the comment to show, or null to take it out. A reply taken out leaves its
// root counting one fewer; a root taken out with replies left becomes the placeholder, and with none
// leaves the page counting one fewer.
export function mapThread(
  page: CommentsPage,
  keep: (comment: Comment) => Comment | null,
): CommentsPage {
  let changed = false;
  let removed = 0;
  const data = page.data.flatMap((root): ThreadComment[] => {
    let gone = 0;
    const replies = root.replies.flatMap((reply) => {
      const kept = keep(reply);
      if (kept !== reply) changed = true;
      if (kept === null) {
        gone += 1;
        return [];
      }
      return [kept];
    });
    const repliesCount = Math.max(0, root.repliesCount - gone);
    const kept = root.deleted ? root : keep(root);
    if (kept !== root) changed = true;
    if (kept === null) {
      if (repliesCount > 0)
        return [placeholderOf({ ...root, replies, repliesCount })];
      removed += 1;
      return [];
    }
    if (
      kept === root &&
      gone === 0 &&
      replies.every((r, i) => r === root.replies[i])
    )
      return [root];
    return [{ ...root, ...kept, replies, repliesCount, deleted: root.deleted }];
  });
  if (!changed) return page;
  return { ...page, data, total: Math.max(0, page.total - removed) };
}

// NOTE: fazer-ai/projects#1240. The server's order: by when a comment was written, its id (compared
// as the number it is) breaking a tie. One still waiting (temporary) is newer than any the server
// numbered.
export function byCommentOrder(a: Comment, b: Comment): number {
  const numeric = (id: string) => /^\d+$/.test(id);
  if (numeric(a.id) !== numeric(b.id)) return numeric(a.id) ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (!numeric(a.id)) return 0;
  const x = BigInt(a.id);
  const y = BigInt(b.id);
  return x < y ? -1 : x > y ? 1 : 0;
}

// NOTE: fazer-ai/projects#1240. Whether comment `a` was numbered before `b`; an id still waiting for
// the server (temporary) is numbered after every other.
export function isOlderId(a: string, b: string): boolean {
  const numeric = (id: string) => /^\d+$/.test(id);
  if (!numeric(a)) return false;
  if (!numeric(b)) return true;
  return BigInt(a) < BigInt(b);
}
