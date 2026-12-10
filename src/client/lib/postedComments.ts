import type { Comment, CommentTarget } from "@/client/lib/tasks";

// NOTE: #400. The comments this tab posted, per thread, from the moment the post answers until a read
// of that thread started after it lands: every thread on screen shows them, the one mounted again
// after a tab switch (or a project's comments closed and opened) included, without waiting on a
// reread. A read that started later has them, or they were deleted since. What the tab holds goes
// when the person signed in changes (Codex r5 and r6 on #403), and a post sent before that, answering
// after, keeps nothing.

export type Posted = { comment: Comment; at: number };

const NONE: Posted[] = [];
const posted = new Map<string, Posted[]>();
const listeners = new Set<() => void>();
let session = 0;

export const threadKey = (target: CommentTarget) =>
  `${target.type}:${target.id}`;

export function postedIn(key: string): Posted[] {
  return posted.get(key) ?? NONE;
}

export function setPosted(key: string, next: Posted[]): void {
  if (next.length > 0) posted.set(key, next);
  else posted.delete(key);
  for (const listener of listeners) listener();
}

export function subscribePosted(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// NOTE: taken when a post is sent; the comment it answers with is kept only in the same session.
export function postedSession(): number {
  return session;
}

export function keepPosted(key: string, entry: Posted, from: number): void {
  if (from !== session) return;
  setPosted(key, [...postedIn(key), entry]);
}

// NOTE: a comment posted offline, once the queue sent it: the entry shown with its temporary id
// becomes the server's comment, so the threads dedupe it against a page that has it (Codex r49 on
// #438).
export function replacePostedComment(fromId: string, comment: Comment): void {
  // NOTE: a thread that read the comment under its temporary id, from the copy, takes the server's
  // in its place too (Codex r57 on #438).
  replaced.set(fromId, comment);
  droppedVersion += 1;
  let changed = true;
  for (const [key, entries] of posted) {
    if (!entries.some((entry) => entry.comment.id === fromId)) continue;
    posted.set(
      key,
      entries.map((entry) =>
        entry.comment.id === fromId ? { ...entry, comment } : entry,
      ),
    );
    changed = true;
  }
  if (changed) for (const listener of listeners) listener();
}

// NOTE: a comment posted offline whose write the person dropped: it shows nowhere (Codex r51 on
// #438).
// NOTE: and every thread already holding it takes it out (Codex r56 on #438).
const dropped = new Set<string>();
const replaced = new Map<string, Comment>();

export function replacedComment(id: string): Comment | undefined {
  return replaced.get(id);
}
let droppedVersion = 0;

export function isDroppedComment(id: string): boolean {
  return dropped.has(id);
}

export function droppedCommentsVersion(): number {
  return droppedVersion;
}

export function forgetPostedComment(id: string): void {
  dropped.add(id);
  droppedVersion += 1;
  let changed = true;
  for (const [key, entries] of posted) {
    const left = entries.filter((entry) => entry.comment.id !== id);
    if (left.length === entries.length) continue;
    if (left.length > 0) posted.set(key, left);
    else posted.delete(key);
    changed = true;
  }
  if (changed) for (const listener of listeners) listener();
}

export function clearPostedComments(): void {
  session += 1;
  dropped.clear();
  replaced.clear();
  confirmedByThread.clear();
  if (posted.size === 0) return;
  posted.clear();
  for (const listener of listeners) listener();
}

// NOTE: by thread, comments deleted or edited here that the server confirmed: a page from the
// offline copy may still hold their old state, and does not bring it back, even after the panel
// switched tabs and mounted the thread again (Codex r24 and r25 on #437). Kept for the page's life:
// a read from the server settles them. They are the signed-in person's, so they go with the posted
// comments, and a delete or an edit answered for an earlier session keeps nothing (Codex r56 on
// #437).
export type Confirmed = {
  deleted: Set<string>;
  edited: Map<string, Comment>;
  // NOTE: a reaction leaves `editedAt` as it was, so it is kept on its own (Codex r59 on #437), with
  // the read clock when it was confirmed: a read from the server started after it settles it (Codex
  // r60 on #437).
  reacted: Map<string, { comment: Comment; at: number }>;
};

const confirmedByThread = new Map<string, Confirmed>();

export function confirmedIn(key: string): Confirmed {
  let entry = confirmedByThread.get(key);
  if (!entry) {
    entry = { deleted: new Set(), edited: new Map(), reacted: new Map() };
    confirmedByThread.set(key, entry);
  }
  return entry;
}

export function confirmDeleted(key: string, id: string, from: number): void {
  if (from === session) confirmedIn(key).deleted.add(id);
}

export function confirmEdited(
  key: string,
  comment: Comment,
  from: number,
): void {
  if (from === session) confirmedIn(key).edited.set(comment.id, comment);
}

export function confirmReacted(
  key: string,
  comment: Comment,
  from: number,
  at: number,
): void {
  if (from === session)
    confirmedIn(key).reacted.set(comment.id, { comment, at });
}

// NOTE: a page read from the server, started after a reaction was confirmed, has it or something
// newer: the confirmation of each of its comments goes (Codex r60 on #437).
export function settleReactions(
  confirmed: Confirmed,
  ids: readonly string[],
  startedAt: number,
): void {
  for (const id of ids) {
    const entry = confirmed.reacted.get(id);
    if (entry && entry.at < startedAt) confirmed.reacted.delete(id);
  }
}
