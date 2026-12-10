import { HANDLE_MAX_LENGTH } from "@/shared/handles";

// How the client reads `@handle` in markdown: where to highlight one, and when the editor should
// offer to complete one. Which handles actually resolve to a person is the server's call (it
// parses the saved text and returns the resolved ids); nothing here decides who gets notified.

// NOTE: the same reading as the server's `extractMentionHandles` (src/shared/markdown.ts), which
// decides who is notified: the `@` must not follow a letter, a digit or a handle character (so the
// middle of `ana@example.com` is never a mention), the candidate follows the handle alphabet in any
// case, and only a trailing `.` is punctuation, not handle (a `_` or `-` at the end is kept: the
// server does the same). A test holds the two readings together, so what is highlighted is what
// gets resolved.
export const MENTION_RE =
  /(?<![\p{L}\p{N}_.@-])@([A-Za-z0-9][A-Za-z0-9._-]{0,63})/gu;

// NOTE: shorter than the shortest handle once trimmed (`@a`, `@x.`): not a mention.
export const MIN_MENTION_LENGTH = 2;

// NOTE: a sentence that ends on a mention ("fala com @lucas.") keeps its full stop out of the
// handle; only the dot, since the server's `extractMentionHandles` only strips that.
export function trimMentionHandle(handle: string): string {
  return handle.replace(/\.+$/, "");
}

export interface MentionQuery {
  // Index of the `@` in the text.
  start: number;
  // Index just past the handle characters that follow the caret, so completing in the middle of a
  // word replaces the whole word instead of splicing the pick into it.
  end: number;
  query: string;
}

const QUERY_BEFORE_CARET_RE = new RegExp(
  `(?<![A-Za-z0-9._@\`-])@([A-Za-z0-9][A-Za-z0-9._-]{0,${HANDLE_MAX_LENGTH - 1}})?$`,
);
const HANDLE_CHARS_AFTER_CARET_RE = /^[A-Za-z0-9._-]*/;

// NOTE: the server ignores a mention inside code (inline or fenced), so the editor does not offer
// to complete one there either. A heuristic, not a markdown parser: fences are counted from the
// top of the text, backticks from the start of the current line.
export function isInsideCode(text: string, caret: number): boolean {
  const before = text.slice(0, caret);
  const lines = before.split("\n");
  let fenced = false;
  for (const line of lines.slice(0, -1)) {
    if (/^\s{0,3}(```|~~~)/.test(line)) fenced = !fenced;
  }
  if (fenced) return true;
  const currentLine = lines.at(-1) ?? "";
  const ticks = currentLine.match(/`/g)?.length ?? 0;
  return ticks % 2 === 1;
}

export function findMentionQuery(
  text: string,
  caret: number,
): MentionQuery | null {
  const before = text.slice(0, caret);
  const match = QUERY_BEFORE_CARET_RE.exec(before);
  if (!match) return null;
  if (isInsideCode(text, caret)) return null;
  const tail = HANDLE_CHARS_AFTER_CARET_RE.exec(text.slice(caret))?.[0] ?? "";
  return {
    start: match.index,
    end: caret + tail.length,
    query: match[1] ?? "",
  };
}

// Replaces the `@query` under the caret with the picked handle and a trailing space, and returns
// where the caret goes next.
export function applyMention(
  text: string,
  mention: MentionQuery,
  handle: string,
): { text: string; caret: number } {
  const after = text.slice(mention.end);
  // NOTE: a space only before more text: one before whitespace doubles it, and one before what
  // closes the text around (`**`, `__`, `)`, `.`) would break it, `**#12 **` is not bold (Codex r5 on #572).
  // NOTE: before a following mention or reference too: `#12@ana` is no longer a mention, on the
  // server either, and `ana` would silently stop being notified (Codex r14 on #572).
  const spacer = /^[\p{L}\p{N}@#]/u.test(after) || after === "" ? " " : "";
  const inserted = `@${handle}${spacer}`;
  return {
    text: text.slice(0, mention.start) + inserted + after,
    caret: mention.start + inserted.length + (/^\s/.test(after) ? 1 : 0),
  };
}
