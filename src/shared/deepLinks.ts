// fazer-ai/projects#340. Where inside a task or a project an address points: the fragment after `#`,
// shared by the API (the `path` of a notification) and the screens that read it (the task panel, the
// project's comments). The fragment is part of the address, so a click in the Inbox, a copied link
// and the browser's Back all land on the same place.

export const DESCRIPTION_FRAGMENT = "descricao";
export const REVIEW_FRAGMENT = "revisao";
// NOTE: the thread as a whole: the project's comments sheet, open; on a task, its Comments tab.
export const COMMENTS_FRAGMENT = "comentarios";
const COMMENT_FRAGMENT_RE = /^c-([1-9]\d{0,18})$/;

export function commentFragment(commentId: string | bigint): string {
  return `c-${commentId}`;
}

export type DeepLinkTarget =
  | { kind: "comment"; commentId: string }
  | { kind: "description" }
  | { kind: "review" }
  | { kind: "comments" };

// NOTE: `undefined` is an address with no fragment (open at the top, say nothing); `null` is a
// fragment that names nothing this app knows, which opens at the top with a notice.
export const MARKDOWN_ANCHOR_PREFIX = "user-content-";

export function parseFragment(hash: string): DeepLinkTarget | null | undefined {
  const fragment = hash.startsWith("#") ? hash.slice(1) : hash;
  if (fragment === "") return undefined;
  // NOTE: a markdown footnote's own anchor (`#user-content-fn-1`, remark-gfm's) is the page's, not a
  // place this app names: the browser scrolls to it, and nothing here opens, closes or warns (Codex
  // r4 on #356).
  if (fragment.startsWith(MARKDOWN_ANCHOR_PREFIX)) return undefined;
  if (fragment === DESCRIPTION_FRAGMENT) return { kind: "description" };
  if (fragment === REVIEW_FRAGMENT) return { kind: "review" };
  if (fragment === COMMENTS_FRAGMENT) return { kind: "comments" };
  const comment = COMMENT_FRAGMENT_RE.exec(fragment);
  return comment?.[1] ? { kind: "comment", commentId: comment[1] } : null;
}

function commentIdOf(payload: Record<string, unknown>): string | null {
  const { commentId } = payload;
  return typeof commentId === "string" &&
    COMMENT_FRAGMENT_RE.test(`c-${commentId}`)
    ? commentId
    : null;
}

// NOTE: where a notification lands, from what it was made of (the table in fazer-ai/projects#340):
// a comment or a mention in one is that comment, a mention in a description is the description, a
// request for changes is the comment that carries it, every other event of a review request is the
// review block, and an assignment, an agent's task or a due reminder is the top of the panel. A
// project has comments and nothing else to point at.
export function notificationFragment(
  kind: string,
  entityType: string | null,
  payload: Record<string, unknown>,
): string | null {
  const commentId = commentIdOf(payload);
  if (entityType === "PROJECT") {
    return (kind === "comment" || kind === "mention") && commentId
      ? commentFragment(commentId)
      : null;
  }
  if (entityType !== "TASK") return null;
  switch (kind) {
    case "comment":
      return commentId ? commentFragment(commentId) : null;
    case "mention":
      return commentId ? commentFragment(commentId) : DESCRIPTION_FRAGMENT;
    case "review": {
      const review = payload.review;
      const event =
        review && typeof review === "object"
          ? (review as Record<string, unknown>).event
          : undefined;
      return event === "changes_requested" && commentId
        ? commentFragment(commentId)
        : REVIEW_FRAGMENT;
    }
    default:
      return null;
  }
}

export const EXPORT_PATH = "/settings/export-import";

// NOTE: fazer-ai/projects#979. Where a request to export one's own Pessoal leads, the notification's
// `path` and the e-mail's link alike: the export page with "Meu Pessoal" already chosen, so asking for
// it is one click. Relative to the organization's address (`/<slug>` before it).
export const PERSONAL_EXPORT_SCOPE_PARAM = "scope";
export const PERSONAL_EXPORT_PATH = `${EXPORT_PATH}?${PERSONAL_EXPORT_SCOPE_PARAM}=personal`;

// NOTE: fazer-ai/projects#1597. Where the e-mails about a scheduled deletion lead: the organization's
// settings with the cancel's confirmation open, for the request the e-mail speaks of and no other.
// Relative to the organization's address, as the path above.
export const CANCEL_DELETION_PARAM = "cancel-deletion";
export function cancelDeletionPath(requestId: string | bigint): string {
  return `/settings/organization?${CANCEL_DELETION_PARAM}=${requestId}`;
}
