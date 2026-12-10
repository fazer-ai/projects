import {
  ACTIVE_USER_WHERE,
  memberWhere,
} from "@/api/features/core/principals/active-user";
import type prisma from "@/api/lib/prisma";
import type { TransactionClient } from "@/api/lib/tx";
import { extractMentionHandles } from "@/shared/markdown";

export interface ResolvedMentions {
  userIds: bigint[];
  handles: string[];
}

// NOTE: The one reading of `@handle` for every text the server parses (a task's description, a
// comment): the handles of ACTIVE users, humans and agents alike, outside code, lowercased, once
// each, in order of first appearance. An unknown or deactivated handle stays text and mentions
// nobody, without an error: a typo in a comment is not a failed request. Only the organization's
// members and their agents (fazer-ai/projects#646): someone outside it is plain text too.
export async function resolveMentions(
  db: TransactionClient | typeof prisma,
  markdown: string,
  orgId: bigint,
): Promise<ResolvedMentions> {
  const candidates = extractMentionHandles(markdown);
  if (candidates.length === 0) return { userIds: [], handles: [] };
  const users = await db.user.findMany({
    where: {
      handle: { in: candidates },
      ...ACTIVE_USER_WHERE,
      AND: [memberWhere(orgId)],
    },
    select: { id: true, handle: true },
  });
  const byHandle = new Map(users.map((user) => [user.handle, user.id]));
  const handles = candidates.filter((handle) => byHandle.has(handle));
  return {
    userIds: handles.map((handle) => byHandle.get(handle) as bigint),
    handles,
  };
}
