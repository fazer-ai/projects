import { MessageSquare } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { PersonAvatar } from "@/client/components/Avatar";
import { Button } from "@/client/components/Button";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { useConfirmDiscard } from "@/client/components/DiscardDialog";
import { EmptyState } from "@/client/components/EmptyState";
import { EventTime } from "@/client/components/EventTime";
import { MarkdownEditor } from "@/client/components/MarkdownEditor";
import { MarkdownView } from "@/client/components/MarkdownView";
import {
  useModalController,
  useUnsavedChanges,
} from "@/client/components/Modal";
import { QueuedMark } from "@/client/components/offline/QueuedWrites";
import { PersonCard } from "@/client/components/people/PersonCard";
import { Skeleton } from "@/client/components/Skeleton";
import { useToast } from "@/client/components/Toast";
import { Tooltip } from "@/client/components/Tooltip";
import { CommentMenu } from "@/client/components/tasks/CommentMenu";
import {
  CommentReactions,
  useReactionToggle,
} from "@/client/components/tasks/CommentReactions";
import { NoAccessNotice } from "@/client/components/tasks/NoAccessNotice";
import {
  StrandedCommentDrafts,
  type StrandedDraft,
} from "@/client/components/tasks/StrandedCommentDrafts";
import { useMe } from "@/client/contexts/MeContext";
import {
  projectCommentsKey,
  useAfterHold,
  useTasksLive,
} from "@/client/contexts/TasksLiveContext";
import { useCopyLink } from "@/client/hooks/useCopyLink";
import { usePastedFiles } from "@/client/hooks/usePastedFiles";
import { type Resource, useResource } from "@/client/hooks/useResource";
import {
  asThread,
  byCommentOrder,
  commentsOf,
  isOlderId,
  mapThread,
} from "@/client/lib/commentThreads";
import { revealElement } from "@/client/lib/deepLink";
import { isTemporaryId, realCommentIdOf } from "@/client/lib/offlineQueue";
import {
  beginTick,
  queueTick,
  tickFailed,
  tickLanded,
  usePendingTick,
} from "@/client/lib/pendingTicks";
import { type SearchPeople, searchPeopleIn } from "@/client/lib/people";
import type { PersonRef } from "@/client/lib/personPage";
import {
  type Confirmed,
  clearPostedComments,
  confirmDeleted,
  confirmEdited,
  confirmedIn,
  confirmReacted,
  droppedCommentsVersion,
  isDroppedComment,
  keepPosted,
  postedIn,
  postedSession,
  replacedComment,
  setPosted,
  settleReactions,
  subscribePosted,
  threadKey,
} from "@/client/lib/postedComments";
import { shortDateTime } from "@/client/lib/taskDates";
import { projectPath, taskPath } from "@/client/lib/taskLinks";
import {
  countIsCurrent,
  tick,
  useTaskReadVerdicts,
} from "@/client/lib/taskParts";
import {
  ChecklistConflictError,
  COMMENTS_PAGE_SIZE,
  type Comment,
  type CommentsPage,
  type CommentTarget,
  deleteComment,
  editComment,
  fetchAllReplies,
  fetchComments,
  fetchCommentsFrom,
  fetchLatestComments,
  fromCopyIf,
  isFromCopy,
  isPageFromCopy,
  markPageFromCopy,
  newKey,
  postComment,
  postReply,
  type ThreadComment,
  toggleCommentCheckbox,
  withPartial,
} from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";
import { type ChecklistItem, toggleChecklistItem } from "@/shared/checklist";
import { commentFragment } from "@/shared/deepLinks";
import { extractMentionHandles } from "@/shared/markdown";
import { COMMENT_BODY_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: fazer-ai/projects#265. A person and their agents may change each other's comments, so an
// edit by someone other than the author says who made it, and that name opens their card like the
// author's does; the author's own edit keeps "(edited)". When, to the minute, is in the tooltip and
// read to a screen reader with the mark.
// NOTE: the sentence is translated whole and cut at the name, so a locale may put the name anywhere.
const EDITOR_SLOT = "\u2063";

// NOTE: the start of the read each page came from, so the comments posted before it are left out.
const readStartOf = new WeakMap<CommentsPage, number>();

function EditedMark({
  editedAt,
  editor,
}: {
  editedAt: string;
  editor: PersonRef | null;
}) {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const when = shortDateTime(editedAt, i18n.language, timezone);
  const [before = "", after = ""] = editor
    ? t("task.comments.editedBy", "(edited by {{name}})", {
        name: EDITOR_SLOT,
      }).split(EDITOR_SLOT)
    : [];
  return (
    <Tooltip content={when}>
      <span data-edited className="text-text-muted">
        {editor ? (
          <>
            {before}
            <PersonCard person={editor} className="text-text-muted">
              {editor.name ?? editor.handle}
            </PersonCard>
            {after}
          </>
        ) : (
          t("task.comments.edited", "(edited)")
        )}
        <span className="sr-only">{` ${when}`}</span>
      </span>
    </Tooltip>
  );
}

function CommentItem({
  comment,
  path,
  canChange,
  editing,
  draft,
  onDraftChange,
  onStartEdit,
  onCancelEdit,
  onSaved,
  onReacted,
  onDelete,
  dispatchEdit,
  dispatchToggle,
  onToggled,
  onToggleFailed,
  onPasteFiles,
  onReply,
  searchPeople,
  notice,
  children,
}: {
  comment: Comment;
  // NOTE: the comment's own address (`/t/<id>#c-<id>`, `/p/<id>#c-<id>`): what "Copy link" copies,
  // absolute.
  path: string;
  // NOTE: the author, or the person who owns the agent that wrote it (fazer-ai/projects#265).
  canChange: boolean;
  editing: boolean;
  draft: string;
  onDraftChange: (v: string) => void;
  // NOTE: with the body on screen, which a tick still on the wire has already changed (Codex r1 on
  // #459): editing from the stored body and saving would undo the tick.
  onStartEdit: (body: string) => void;
  onCancelEdit: () => void;
  onSaved: (comment: Comment, submittedDraft: string) => void;
  onReacted: (comment: Comment) => void;
  onDelete: (comment: Comment) => void;
  // NOTE: queues this comment's edit PATCH onto whatever THIS comment's own queue already holds
  // (lifted above `<TaskComments>`, which unmounts on tab switch, exactly like `pendingKey`), so a
  // second edit issued after a tab-switch remount is not SENT until the first has settled. `saving`
  // below is local state and resets to `false` on that same remount (letting the Save button fire
  // again), but it only ever protected the CLIENT's own re-entry, never the two PATCH REQUESTS
  // reaching the server out of order: the newer edit could otherwise land first, only for the
  // older, orphaned one to overwrite it moments later (round 21 review, the same shape as
  // `TaskPanelBody`'s own `fieldQueueRef`).
  dispatchEdit: (body: string) => Promise<Comment>;
  // NOTE: fazer-ai/projects#454. A box of the comment, on the same queue as its edits.
  dispatchToggle: (item: ChecklistItem) => Promise<Comment>;
  onToggled: (comment: Comment) => void;
  onToggleFailed: () => void;
  onPasteFiles?: (files: File[]) => Promise<string[]>;
  // NOTE: fazer-ai/projects#458. Opens the reply composer under the comment's thread.
  onReply?: () => void;
  searchPeople: SearchPeople;
  // NOTE: fazer-ai/projects#1126. Whom it mentions without access.
  notice: ReactNode;
  // NOTE: the replies, under a root.
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [saving, setSaving] = useState(false);
  const reactions = useReactionToggle(comment, onReacted);
  // NOTE: a comment written offline has no link and takes no reaction until the server gives it its
  // id (Codex r102 on #438).
  const waiting = isTemporaryId(comment.id);
  // NOTE: a pasted file still uploading holds Save until its markdown is in the text.
  const [uploading, setUploading] = useState(false);
  const changed = editing && draft !== comment.body;
  useUnsavedChanges(changed);
  const discard = useConfirmDiscard();
  const name = comment.author?.name ?? comment.author?.handle ?? "?";
  // NOTE: fazer-ai/projects#969 (docs/portability.md 4.5): an imported comment whose author is nobody
  // here shows that author, from the archive, in place of whoever ran the import.
  const imported = comment.importedAuthor ?? null;
  // NOTE: fazer-ai/projects#454. Only who may edit the comment ticks its boxes, and a tick shows at
  // once. What is on the wire lives outside this item (`pendingTicks.ts`): a remount on a tab switch
  // still shows it, and Edit waits for it, so an edit never starts from a body a tick has changed.
  const tickKey = `comment:${comment.id}`;
  const { shown, busy: ticking } = usePendingTick(tickKey, {
    body: comment.body,
    at: comment.updatedAt,
  });
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const toggle = useCallback(
    async (item: ChecklistItem) => {
      const next = toggleChecklistItem(shownRef.current, item);
      if (next === null) return;
      shownRef.current = next;
      beginTick(tickKey, next);
      try {
        const saved = await dispatchToggle(item);
        tickLanded(tickKey, { body: saved.body, at: saved.updatedAt });
        onToggled(saved);
      } catch (err) {
        if (err instanceof ChecklistConflictError) {
          const current = err.current as Comment;
          tickFailed(tickKey, { body: current.body, at: current.updatedAt });
          onToggled(current);
        } else {
          tickFailed(tickKey);
        }
        showToast(
          errorMessage(
            t,
            err,
            t("task.comments.checkboxFailed", "Could not tick the box"),
          ),
          "error",
        );
        onToggleFailed();
      }
    },
    [tickKey, dispatchToggle, onToggled, onToggleFailed, showToast, t],
  );

  const save = async () => {
    if (!draft.trim() || uploading) return;
    setSaving(true);
    try {
      // NOTE: `saving` is local state, so switching to the Links or Activity tab and back
      // remounts this item with `saving=false` while its lifted draft survives, letting the user
      // type something new before this stale request resolves. `draft` is captured here, before
      // the request, so the caller can tell whether ITS OWN submission is still the current one
      // before it decides to exit edit mode (round 6 review).
      onSaved(await dispatchEdit(draft), draft);
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("task.comments.saveFailed", "Could not save the comment"),
        ),
        "error",
      );
    } finally {
      setSaving(false);
    }
  };

  const copyLinkTo = useCopyLink();
  const copyLink = () => copyLinkTo(path);

  return (
    <div data-comment-id={comment.id} className="flex gap-3">
      {discard.dialog}
      {imported ? (
        <PersonAvatar
          name={imported.name}
          handle={imported.name}
          size="md"
          className="mt-0.5"
        />
      ) : comment.author ? (
        <PersonCard
          person={comment.author}
          tabStop={false}
          className="mt-0.5 self-start rounded-full"
        >
          <PersonAvatar
            name={comment.author.name}
            handle={comment.author.handle}
            kind={comment.author.kind}
            avatarUrl={comment.author.avatarUrl}
            owner={comment.author.owner}
            size="md"
          />
        </PersonCard>
      ) : (
        <PersonAvatar name={null} handle="?" size="md" className="mt-0.5" />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
          {imported ? (
            <>
              <span
                data-imported-author
                className="text-sm font-medium text-text-primary"
              >
                {imported.name}
              </span>
              <span className="text-text-muted">
                {imported.source
                  ? t(
                      "task.comments.importedFrom",
                      "imported from {{source}}",
                      { source: imported.source },
                    )
                  : t("task.comments.imported", "imported")}
              </span>
            </>
          ) : comment.author ? (
            <PersonCard
              person={comment.author}
              className="text-sm font-medium text-text-primary"
            >
              {name}
            </PersonCard>
          ) : (
            <span className="text-sm font-medium text-text-primary">
              {name}
            </span>
          )}
          {/* NOTE: the date is text, not the comment's link. A click on it replaced the history entry
              under an open draft's Back trap, burying its sentinel (Codex r2 on #356), and on a phone a
              tap cannot both navigate and show the exact time (fazer-ai/projects#384). The address is
              "Copy link" in the comment's menu. */}
          <EventTime at={comment.createdAt} />
          <QueuedMark commentId={comment.id} />
          {comment.editedAt && (
            <EditedMark
              editedAt={comment.editedAt}
              editor={
                // NOTE: an imported author is not the stored author, so any edit here is someone else's.
                comment.editedBy &&
                (imported || comment.editedBy.id !== comment.authorId)
                  ? comment.editedBy
                  : null
              }
            />
          )}
          <CommentMenu
            mine={canChange && !editing}
            editable={!ticking}
            onCopyLink={waiting ? undefined : () => void copyLink()}
            onEdit={() => onStartEdit(shown)}
            onDelete={() => onDelete(comment)}
          />
        </div>
        {editing ? (
          <div className="flex flex-col gap-2">
            <MarkdownEditor
              searchPeople={searchPeople}
              label={t("task.comments.edit", "Edit comment")}
              maxLength={COMMENT_BODY_MAX_LENGTH}
              value={draft}
              onChange={onDraftChange}
              disabled={saving}
              rows={3}
              autoFocus
              onSubmit={() => void save()}
              onPasteFiles={onPasteFiles}
              onUploadingChange={setUploading}
            />
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={saving}
                onClick={() => discard.ask(changed, onCancelEdit)}
              >
                {t("common.cancel", "Cancel")}
              </Button>
              <Button
                size="sm"
                loading={saving}
                disabled={!draft.trim() || uploading}
                onClick={() => void save()}
              >
                {t("common.save", "Save")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <MarkdownView
              markdown={shown}
              mentionHandles={comment.mentionedHandles}
              className="text-sm"
              onToggleChecklist={canChange ? toggle : undefined}
            />
            {notice}
            {(!waiting || onReply) && (
              <div className="flex flex-wrap items-center gap-2">
                {!waiting && (
                  <CommentReactions comment={comment} reactions={reactions} />
                )}
                {onReply && (
                  <Button size="sm" variant="ghost" onClick={onReply}>
                    {t("task.comments.reply", "Reply")}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
        {children}
      </div>
    </div>
  );
}

// NOTE: fazer-ai/projects#458. A root deleted while its replies stay: its place in the thread, with
// nothing of what it said.
function DeletedComment({ children }: { children?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="flex gap-3">
      <PersonAvatar name={null} handle="?" size="md" className="mt-0.5" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-sm text-text-muted italic">
          {t("task.comments.deleted", "Comment deleted")}
        </p>
        {children}
      </div>
    </div>
  );
}

// NOTE: fazer-ai/projects#458. The composer under a thread. Its draft lives with the edit drafts
// (lifted, so a tab switch keeps it); the post's lock is its own, and the key that retries the same
// text lives with the edit keys, for the same reason.
function ReplyComposer({
  draft,
  onDraftChange,
  onCancel,
  onSubmit,
  onPasteFiles,
  searchPeople,
}: {
  draft: string;
  onDraftChange: (v: string) => void;
  onCancel: () => void;
  onSubmit: (body: string) => Promise<void>;
  onPasteFiles?: (files: File[]) => Promise<string[]>;
  searchPeople: SearchPeople;
}) {
  const { t } = useTranslation();
  const [posting, setPosting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const typed = draft.trim() !== "";
  useUnsavedChanges(typed);
  const discard = useConfirmDiscard();
  const submit = async () => {
    if (!draft.trim() || posting || uploading) return;
    setPosting(true);
    try {
      await onSubmit(draft);
    } finally {
      setPosting(false);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      {discard.dialog}
      <MarkdownEditor
        searchPeople={searchPeople}
        label={t("task.comments.replyLabel", "Reply")}
        maxLength={COMMENT_BODY_MAX_LENGTH}
        placeholder={t(
          "task.comments.replyPlaceholder",
          "Write a reply, @ to mention someone",
        )}
        value={draft}
        onChange={onDraftChange}
        disabled={posting}
        rows={2}
        autoFocus
        onSubmit={() => void submit()}
        onPasteFiles={onPasteFiles}
        onUploadingChange={setUploading}
      />
      <div className="flex justify-end gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={posting}
          onClick={() => discard.ask(typed, onCancel)}
        >
          {t("common.cancel", "Cancel")}
        </Button>
        <Button
          size="sm"
          loading={posting}
          disabled={!draft.trim() || uploading}
          onClick={() => void submit()}
        >
          {t("task.comments.reply", "Reply")}
        </Button>
      </div>
    </div>
  );
}

const replyDraftKey = (rootId: string) => `reply:${rootId}`;

// NOTE: fazer-ai/projects#340. A comment to bring into view, asked by the address (`#c-<id>`): the
// thread reads older pages until it holds it, then scrolls to it once, and answers `onRevealed` with
// whether it was there (`false`: deleted, or never this thread's) or the read failed (`null`, whose
// error is already on screen).
export interface CommentReveal {
  key: string;
  commentId: string;
}

type ThreadProps = {
  draft?: string;
  onDraftChange?: (v: string | ((current: string) => string)) => void;
  editingDrafts?: Record<string, string>;
  onEditingDraftsChange?: (
    next:
      | Record<string, string>
      | ((current: Record<string, string>) => Record<string, string>),
  ) => void;
  // NOTE: lifted for the same reason `draft` is: switching to the Links or Activity tab and back
  // unmounts this component, and a submission still in flight would otherwise lose its lock (a
  // fresh, local `posting` starts at `false`) while the lifted `draft` still shows the submitted
  // text, letting the same draft be posted again with a NEW idempotency key (round 5 review).
  posting?: boolean;
  onPostingChange?: (v: boolean) => void;
  // NOTE: lifted for the same reason `draft` and `posting` are: a `useRef` INSIDE this component
  // dies on the same tab-switch-and-back remount the lifted `draft` survives, so a retry of the
  // SAME draft after that remount minted a fresh key anyway (its lifted body compared against an
  // undefined `pendingKey`), defeating the very retry protection `postComment`'s key retention
  // exists for (round 19 review, a gap in round 18's own fix).
  pendingKey?: { key: string; body: string } | undefined;
  onPendingKeyChange?: (v: { key: string; body: string } | undefined) => void;
  // NOTE: lifted for the same reason `pendingKey` is: a `useRef` INSIDE this component dies on the
  // Links/Activity tab-switch remount, so a comment's own edit-save queue (see `dispatchEdit`
  // below) would silently reset with it, defeating the very serialization it exists for (round 21
  // review).
  editQueueRef?: { current: Map<string, Promise<unknown>> };
  // NOTE: lifted for the same reason `editQueueRef` is: a comment edit's key (round 38 review, team
  // decision item 3 -- lives with the draft's CURRENT body, regenerated whenever it changes, never
  // retained/retired by HTTP status) needs to survive the SAME tab-switch remount, or a retry of the
  // SAME edit after a lost response mints a fresh key and can double-apply it server-side.
  editKeysRef?: { current: Map<string, { key: string; body: string }> };
  // NOTE: fazer-ai/projects#297. The task's `commentsCount`, when the caller has the task, and when
  // the read of the task that brought it started (`tick()` in `taskParts.ts`): with none, counted
  // after the last comment this tab wrote, and none on screen, the list is empty without asking, on
  // opening and on every live round, and it is read once the task's reread counts one. Without
  // them, the list is read as always.
  count?: number;
  countAsOf?: number;
  reveal?: CommentReveal | null;
  onRevealed?: (key: string, found: boolean | null) => void;
  // NOTE: fazer-ai/projects#1126. The project whose access the thread's readers need.
  projectId?: string;
};

// The conversation on a task: markdown with @mentions, edit and delete on one's own comments only.
//
// The new-comment draft and the per-comment edit drafts are controllable from outside (used by
// TaskPanelBody to survive an unmount: switching to the Links or Activity tab tears this component
// down, and a draft that lived only in its own state would go with it). Falling back to local state
// when the caller passes none keeps every other call site (tests included) working unchanged.
export function resetConfirmedCommentsForTests(): void {
  clearPostedComments();
}

// NOTE: a page from the offline copy is older than what this panel saved: a comment deleted here
// stays gone, and an edit saved here is newer than the copy's body (Codex r13 on #437).
function withConfirmed(
  page: CommentsPage,
  confirmed: Confirmed,
  shownPage: CommentsPage | undefined,
): CommentsPage {
  const onScreen = new Map<string, Comment>(
    commentsOf(shownPage).map((comment) => [comment.id, comment]),
  );
  // NOTE: an edit confirmed later than the comment on screen stands over it (Codex r29 on #437).
  for (const [id, saved] of confirmed.edited) {
    const shown = onScreen.get(id);
    if (
      !shown ||
      (saved.editedAt && (!shown.editedAt || saved.editedAt > shown.editedAt))
    )
      onScreen.set(id, saved);
  }
  // NOTE: a reply as a root (fazer-ai/projects#458).
  return markPageFromCopy(
    mapThread(page, (comment) => {
      if (confirmed.deleted.has(comment.id)) return null;
      const shown = onScreen.get(comment.id);
      const merged =
        shown?.editedAt &&
        (!comment.editedAt || shown.editedAt > comment.editedAt)
          ? shown
          : comment;
      // NOTE: and the reactions a toggle here confirmed, whatever the text (Codex r59 on #437).
      const reacted = confirmed.reacted.get(comment.id);
      return reacted
        ? { ...merged, reactions: reacted.comment.reactions }
        : merged;
    }),
  );
}

// NOTE: fazer-ai/projects#458. The comments posted here laid over a page: a root after its last
// one, a reply under its root (by the server's id once the root has one), and a reply whose root is
// not on the page left out.
function withPosted(page: CommentsPage, posted: Comment[]): CommentsPage {
  if (posted.length === 0) return page;
  const roots = posted.filter((c) => !c.parentId).map(asThread);
  const replies = posted.filter((c) => !!c.parentId);
  const all = [...page.data, ...roots];
  const data =
    replies.length === 0
      ? all
      : all.map((root) => {
          const under = replies.filter(
            (r) =>
              realCommentIdOf(String(r.parentId)) === realCommentIdOf(root.id),
          );
          return under.length === 0
            ? root
            : {
                ...root,
                replies: [...root.replies, ...under],
                repliesCount: root.repliesCount + under.length,
              };
        });
  return { ...page, total: page.total + roots.length, data };
}

// NOTE: when the read of a root's replies went (fazer-ai/projects#489).
const repliesReadAt = new WeakMap<Comment[], number>();

export function TaskComments({
  taskId,
  ...props
}: ThreadProps & { taskId: string }) {
  return <CommentThread target={{ type: "TASK", id: taskId }} {...props} />;
}

// NOTE: fazer-ai/projects#340. A project's thread, the same as a task's minus what only a task has:
// pasting a file (an attachment belongs to a task) and the count that skips reading an empty list.
export function ProjectComments({
  projectId,
  ...props
}: Pick<
  ThreadProps,
  "reveal" | "onRevealed" | "editQueueRef" | "editKeysRef"
> & { projectId: string }) {
  return (
    <CommentThread
      target={{ type: "PROJECT", id: projectId }}
      projectId={projectId}
      {...props}
    />
  );
}

// NOTE: fazer-ai/projects#492. How many times "more replies" asks again when reads of the thread
// keep landing while it is out.
const EXPAND_TRIES = 3;

function CommentThread({
  target,
  draft: draftProp,
  onDraftChange: onDraftChangeProp,
  editingDrafts: editingDraftsProp,
  onEditingDraftsChange: onEditingDraftsChangeProp,
  posting: postingProp,
  onPostingChange: onPostingChangeProp,
  pendingKey: pendingKeyProp,
  onPendingKeyChange: onPendingKeyChangeProp,
  editQueueRef: editQueueRefProp,
  editKeysRef: editKeysRefProp,
  count,
  countAsOf,
  reveal,
  onRevealed,
  projectId,
}: ThreadProps & { target: CommentTarget }) {
  const { t } = useTranslation();
  const searchPeople = useMemo(() => searchPeopleIn(projectId), [projectId]);
  const { showToast } = useToast();
  const { me } = useMe();
  const { invalidate, invalidateComments } = useTasksLive();
  // NOTE: the id the task-only parts key on (the counts of `taskParts.ts`, which a project's thread,
  // with no `count`, never consults); every read and write goes to `target`.
  const taskId = target.id;
  const pathOf = (commentId: string) =>
    `${target.type === "TASK" ? taskPath(target.id) : projectPath(target.id)}#${commentFragment(commentId)}`;
  const pastedFiles = usePastedFiles(target.id);
  const pasteFiles = target.type === "TASK" ? pastedFiles : undefined;
  // NOTE: a write to this thread tells its readers: a task's comments reread that task only
  // (fazer-ai/projects#313); a project's thread has no task part, so the views reread as a whole.
  const commentsChanged = () =>
    target.type === "TASK" ? invalidateComments(taskId) : void invalidate();
  // NOTE: a reaction changes only the thread, on a project too: never the views, the tree or the
  // counters (Codex r3 on #436).
  const reactionsChanged = () =>
    invalidateComments(
      target.type === "TASK" ? taskId : projectCommentsKey(target.id),
    );
  // NOTE: `comments` is referenced before its own declaration finishes, which is fine here: this
  // closure only ever runs later, by which point the assignment below has long since completed. A
  // live refresh (a mention, another tab, the WS reconnecting) reruns this SAME loader, not just the
  // initial fetch, so once `Load older` has grown the loaded range, the reload has to cover that
  // whole range again (via `fetchCommentsFrom`) instead of resetting to just the latest page, or it
  // silently dropped every older comment while it was being read or edited (round 4 review).
  // NOTE: read at the moment a read or a live round runs, not from the render that scheduled it.
  const counts = useRef({ count, countAsOf });
  counts.current = { count, countAsOf };
  const noneCounted = () =>
    counts.current.count === 0 &&
    countIsCurrent(taskId, "comments", counts.current.countAsOf);
  // NOTE: whether the list on screen is one passed over on a trusted zero (the first read, or a live
  // round), not one read: a zero that a later task read fails to confirm reads it then.
  const passedOver = useRef(false);
  // NOTE: the page on screen, read when a reread lands.
  const shownPage = useRef<CommentsPage | undefined>(undefined);
  // NOTE: comments deleted or edited here that the server confirmed, kept by thread past this
  // component (Codex r24 and r25 on #437).
  const confirmed = confirmedIn(threadKey(target));
  // NOTE: the session this render belongs to: a delete or an edit answered after the person changed
  // keeps nothing (Codex r56 on #437).
  const commentsSession = postedSession();
  const comments: Resource<CommentsPage> = useResource<CommentsPage>(() => {
    // NOTE: the first read of a task that counts none is the empty list, unasked. Any later read
    // asks (this tab's own comment, the count going up), the reread of an empty list included.
    passedOver.current = noneCounted() && comments.data === undefined;
    if (passedOver.current) {
      const page: CommentsPage = {
        data: [],
        total: 0,
        limit: COMMENTS_PAGE_SIZE,
        offset: 0,
      };
      // NOTE: #400. A count trusted is one read after this tab's last comment landed.
      if (counts.current.countAsOf !== undefined)
        readStartOf.set(page, counts.current.countAsOf);
      return Promise.resolve(page);
    }
    const started = tick();
    return (
      comments.data && comments.data.data.length > 0
        ? fetchCommentsFrom(target, comments.data.offset)
        : fetchLatestComments(target)
    ).then((answered) => {
      const page = withPartial(shownPage.current, answered);
      // NOTE: a page from the offline copy is older than a comment posted here, which stays shown
      // until a read from the server has it (Codex r11 on #437).
      if (!isPageFromCopy(page)) {
        readStartOf.set(page, started);
        settleReactions(
          confirmed,
          commentsOf(page).map((comment) => comment.id),
          started,
        );
        return page;
      }
      return withConfirmed(page, confirmed, shownPage.current);
    });
  }, [target.type, target.id]);
  shownPage.current = comments.data;
  const readFromCopyRef = useRef(false);
  readFromCopyRef.current = !!comments.data && isPageFromCopy(comments.data);
  const key = threadKey(target);
  const mine = useSyncExternalStore(subscribePosted, () => postedIn(key));
  const read = comments.data;
  const shown = useMemo(() => {
    if (mine.length === 0) return read;
    // NOTE: Codex r2 on #403. A thread mounted again whose first read is still out shows what was
    // posted here meanwhile, not a skeleton beside the cleared composer.
    if (!read) {
      return withPosted(
        { data: [], total: 0, limit: COMMENTS_PAGE_SIZE, offset: 0 },
        mine.map((entry) => entry.comment),
      );
    }
    const since = readStartOf.get(read) ?? 0;
    const held = new Set(commentsOf(read).map((comment) => comment.id));
    const extra = mine
      .filter((entry) => entry.at > since && !held.has(entry.comment.id))
      .map((entry) => entry.comment);
    return extra.length === 0 ? read : withPosted(read, extra);
  }, [read, mine]);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // NOTE: a comment written offline that the person dropped leaves the thread holding it, which no
  // reread may correct while offline (Codex r56 on #438).
  const droppedAt = useSyncExternalStore(
    subscribePosted,
    droppedCommentsVersion,
  );
  const { setData: setComments } = comments;
  useEffect(() => {
    const settled = (c: Comment) =>
      isDroppedComment(c.id) || replacedComment(c.id) !== undefined;
    if (droppedAt === 0 || !commentsOf(read).some(settled)) return;
    setComments((page) => {
      if (!page || !commentsOf(page).some(settled)) return page;
      const held = new Set(commentsOf(page).map((c) => c.id));
      const next = mapThread(page, (c) => {
        if (isDroppedComment(c.id)) return null;
        const real = replacedComment(c.id);
        if (!real) return c;
        // NOTE: the server's comment once, where the temporary one was.
        return held.has(real.id) ? null : real;
      });
      return isPageFromCopy(page) ? markPageFromCopy(next) : next;
    });
  }, [droppedAt, read, setComments]);
  // NOTE: a read that started after a comment was posted here lands with it, or after it was deleted.
  useEffect(() => {
    const since = read ? readStartOf.get(read) : undefined;
    if (since === undefined) return;
    const left = postedIn(key).filter((entry) => entry.at > since);
    if (left.length !== postedIn(key).length) setPosted(key, left);
  }, [read, key]);
  // NOTE: a live round passes over a list that is empty while the task counts none. It never goes
  // through the read itself, so it cannot overtake one in flight (this tab's own comment).
  useTasksLive(
    () => {
      if (noneCounted() && (shownRef.current?.data.length ?? 0) === 0) {
        passedOver.current = true;
        return Promise.resolve();
      }
      return comments.reload();
    },
    {
      commentsOf:
        target.type === "TASK" ? taskId : projectCommentsKey(target.id),
    },
  );
  // NOTE: a comment made elsewhere comes with a `comments` event (fazer-ai/projects#313), which stamps
  // the comments changed, so the live round its event causes reads the list. When a task's reread
  // fails, the zero is no longer confirmed either (Codex r4 on #312), and a list passed over on it is
  // read.
  useTaskReadVerdicts();
  const counted = count !== undefined && count > 0;
  const doubted = count === 0 && !countIsCurrent(taskId, "comments", countAsOf);
  const empty = shown !== undefined && shown.data.length === 0;
  const { reload: readComments, readingNow, appliedNow } = comments;
  // NOTE: a read outside the live round waits out a 429's hold (Codex r5 on #312), and is dropped
  // when a read of the list (the round the hold kept) started or landed meanwhile.
  const afterHold = useAfterHold();
  useEffect(() => {
    if (!(empty && (counted || (doubted && passedOver.current)))) return;
    const seen = appliedNow();
    return afterHold(() => {
      if (readingNow() || appliedNow() !== seen) return;
      void readComments();
    });
  }, [
    counted,
    doubted,
    empty,
    readComments,
    readingNow,
    appliedNow,
    afterHold,
  ]);
  // NOTE: `loadOlder` closes over `comments.data` from the render it started in; a live refresh (a
  // mention, another tab, the WS reconnecting) can replace it with a fresh snapshot while that
  // older-page fetch is still in flight. This ref carries the LATEST data across the `await`, so
  // `loadOlder` can tell whether that happened: the page it fetched was read at an offset that
  // belonged to the OLD list, and merging it into the refreshed one would silently drop or
  // duplicate rows depending on what moved underneath it (round 13 review, same fix as Inbox's own
  // `loadMore`).
  const commentsDataRef = useRef(comments.data);
  commentsDataRef.current = comments.data;
  // NOTE: a key retained across a failed post of the SAME text, exactly like `useQuickCaptureSubmit`
  // and `useTaskActions.complete` (round 16, round 18): `postComment` mints a fresh key by default,
  // and retrying after a response that never arrived (the write actually landed) would then post a
  // second, duplicate comment, since the server only dedupes a repeat of the SAME key. A DIFFERENT
  // draft mints its own key, the same rule `useQuickCaptureSubmit` uses for a changed title/due
  // (round 18 review). Lifted (like `draft`/`posting`) so it survives the Links/Activity tab-switch
  // remount instead of living in a local `useRef` (round 19 review).
  const [localPendingKey, setLocalPendingKey] = useState<
    { key: string; body: string } | undefined
  >(undefined);
  const pendingKey = pendingKeyProp ?? localPendingKey;
  const setPendingKey = onPendingKeyChangeProp ?? setLocalPendingKey;
  // NOTE: one promise chain per comment id, so a second edit of the SAME comment (issued after a
  // tab-switch remount, which resets `CommentItem`'s own local `saving`) is not SENT until the
  // first one has settled: the server only ever sees a comment's own edits in the order they were
  // issued, the same `fieldQueueRef` shape `TaskPanelBody.save()` uses (round 21 review).
  const localEditQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const editQueueRef = editQueueRefProp ?? localEditQueueRef;
  const localEditKeysRef = useRef<Map<string, { key: string; body: string }>>(
    new Map(),
  );
  const editKeysRef = editKeysRefProp ?? localEditKeysRef;
  // NOTE: the key lives with THIS comment's last-attempted body, not with HTTP status (round 38
  // review, team decision item 3, fixing the r38 finding: editing A -- lost response, key retained --
  // then to B -- succeeds, retiring on success -- then back to A used to replay A's now-stale key).
  // Retrying the SAME edit (same comment, same body as the last attempt) reuses the same key; editing
  // to a DIFFERENT body -- including back to an earlier one -- always mints a fresh one, because the
  // last recorded body no longer matches. Nothing here ever clears the entry on failure: the next
  // attempt's own body comparison is what decides, exactly like `post` below.
  const dispatchEdit = (id: string, body: string): Promise<Comment> => {
    const prior = editQueueRef.current.get(id) ?? Promise.resolve();
    const next = prior
      .catch(() => {})
      .then(async () => {
        const last = editKeysRef.current.get(id);
        const key = last && last.body === body ? last.key : newKey();
        editKeysRef.current.set(id, { key, body });
        const result = await editComment(
          id,
          body,
          key,
          target.type === "TASK" ? target.id : undefined,
        );
        // NOTE: round 39 review: retired on SUCCESS, unlike a failure -- without this, a LATER edit
        // back to this exact same body (changed elsewhere, or genuinely re-typed) reused this now-
        // stale, already-applied key, and the ledger's own replay answered with the recorded response
        // from THIS successful save instead of running the new one, silently discarding it. Only
        // clears the entry this call itself just minted: a newer edit racing in behind it (queued
        // right after, on a different body) already overwrote it with its OWN `{key, body}` by the
        // time this resolves, and that must survive untouched.
        if (editKeysRef.current.get(id)?.key === key) {
          editKeysRef.current.delete(id);
        }
        return result;
      });
    editQueueRef.current.set(id, next);
    return next;
  };
  // NOTE: fazer-ai/projects#454. A box goes on the comment's edit queue, so it never passes an edit of
  // the same comment issued before it; each with its own key, dead with the answer.
  const dispatchToggle = (
    id: string,
    item: ChecklistItem,
  ): Promise<Comment> => {
    // NOTE: Codex r2 and r3 on #459. A tick changes the body, so a retried edit's retained key no
    // longer names this comment's current text: an edit back to that body must run, not replay the
    // response recorded before the tick. Dropped before the tick is sent, since a tick whose answer
    // is lost may still have landed.
    const next = queueTick(
      `comment:${id}`,
      editQueueRef.current.get(id),
      () => {
        editKeysRef.current.delete(id);
        return toggleCommentCheckbox(
          id,
          { index: item.index, checked: item.checked, text: item.text },
          newKey(),
        );
      },
    );
    editQueueRef.current.set(id, next);
    return next;
  };
  const confirm = useModalController<ConfirmPayload>();
  const [localPosting, setLocalPosting] = useState(false);
  const posting = postingProp ?? localPosting;
  // NOTE: a pasted file still uploading holds Comment until its markdown is in the text.
  const [uploading, setUploading] = useState(false);
  const setPosting = onPostingChangeProp ?? setLocalPosting;
  const [loadingOlder, setLoadingOlder] = useState(false);
  // NOTE: fazer-ai/projects#458. Every reply of a root whose "more replies" was asked, by root: the
  // ones older than the newest few its page brings. The page stays the word on those.
  const [expanded, setExpanded] = useState<Record<string, Comment[]>>({});
  const [expanding, setExpanding] = useState<Record<string, boolean>>({});
  const repliesOf = (root: ThreadComment): Comment[] => {
    // NOTE: fazer-ai/projects#489. Read from the copy offline, they take what this panel saved since,
    // as a page from the copy does: a reply deleted here stays gone, an edit here stands.
    const all = expanded[root.id]?.flatMap((reply) => {
      if (confirmed.deleted.has(reply.id)) return [];
      const saved = confirmed.edited.get(reply.id);
      const merged =
        saved?.editedAt && (!reply.editedAt || saved.editedAt > reply.editedAt)
          ? saved
          : reply;
      // NOTE: and the reactions a toggle here confirmed (Codex r1 on #513); a read from the server
      // that started after the toggle settles it (`settledReplies`).
      const reacted = confirmed.reacted.get(reply.id);
      return [
        reacted ? { ...merged, reactions: reacted.comment.reactions } : merged,
      ];
    });
    if (!all) return root.replies;
    const newest = root.replies[0];
    const older = newest
      ? all.filter((reply) => byCommentOrder(reply, newest) < 0)
      : all;
    return [...older, ...root.replies];
  };
  // NOTE: fazer-ai/projects#492. How many reads of the thread from the server have landed. A root
  // being expanded is not expanded yet, so such a read skips it; its answer, asked before that read,
  // may predate it, and is asked again instead (a few times at most: once installed, the root is
  // read again with every later read of the thread).
  const threadReadsRef = useRef(0);
  // NOTE: Codex r4 on #513. A read that answers after this panel left settles nothing.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // NOTE: fazer-ai/projects#489. A root's replies, with when their read went.
  const readReplies = async (rootId: string): Promise<Comment[]> => {
    const started = tick();
    const all = await fetchAllReplies(rootId);
    repliesReadAt.set(all, started);
    return all;
  };
  // NOTE: replies taken onto the screen; read from the server, they settle the reactions toggled here
  // before the read went, as a page of the thread does. Only those taken: a read set aside does not
  // take back what protects the ones shown (Codex r3 on #513).
  // NOTE: and only those shown from this answer, the ones older than the root's newest few, which
  // its page shows instead (Codex r5 on #513).
  const takeReplies = (rootId: string, all: Comment[]) => {
    if (!mountedRef.current) return;
    const started = repliesReadAt.get(all);
    if (isFromCopy(all) || started === undefined) return;
    const newest = shownRef.current?.data.find((root) => root.id === rootId)
      ?.replies[0];
    settleReactions(
      confirmed,
      all
        .filter((reply) => !newest || byCommentOrder(reply, newest) < 0)
        .map((reply) => reply.id),
      started,
    );
  };
  // NOTE: answers whether it read them.
  const expandReplies = async (rootId: string): Promise<boolean> => {
    setExpanding((current) => ({ ...current, [rootId]: true }));
    try {
      let seen = threadReadsRef.current;
      let all = await readReplies(rootId);
      for (
        let tries = 1;
        tries < EXPAND_TRIES && threadReadsRef.current !== seen;
        tries++
      ) {
        seen = threadReadsRef.current;
        all = await readReplies(rootId);
      }
      const read = all;
      takeReplies(rootId, read);
      setExpanded((current) => ({ ...current, [rootId]: read }));
      return true;
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("task.comments.repliesFailed", "Could not load the replies"),
        ),
        "error",
      );
      return false;
    } finally {
      setExpanding((current) => {
        const next = { ...current };
        delete next[rootId];
        return next;
      });
    }
  };
  const expandRef = useRef(expandReplies);
  expandRef.current = expandReplies;
  const readRepliesRef = useRef(readReplies);
  readRepliesRef.current = readReplies;
  const takeRepliesRef = useRef(takeReplies);
  takeRepliesRef.current = takeReplies;

  const [localDraft, setLocalDraft] = useState("");
  const draft = draftProp ?? localDraft;
  const setDraft = onDraftChangeProp ?? setLocalDraft;
  const [localEditingDrafts, setLocalEditingDrafts] = useState<
    Record<string, string>
  >({});
  const editingDrafts = editingDraftsProp ?? localEditingDrafts;
  const setEditingDrafts = onEditingDraftsChangeProp ?? setLocalEditingDrafts;
  // NOTE: fazer-ai/projects#1317. A draft whose editor this thread does not render: its comment (or,
  // for a reply, its root) is not among the roots shown and the replies shown under them, or the root
  // is the placeholder of a deleted one, which has no editor of its own (its replies and the reply box
  // stay). Where it is now is read for each (`StrandedCommentDrafts`), so it does not depend on what
  // this mount saw before a tab switch: one still on this thread, pages up or behind "more replies",
  // is left alone; one a merge or its undo carried away, or deleted, is listed on its own instead of
  // staying behind the discard guard with nothing on screen.
  const rendered = new Set<string>();
  for (const root of shown?.data ?? []) {
    if (!root.deleted) rendered.add(root.id);
    rendered.add(replyDraftKey(root.id));
    for (const reply of repliesOf(root)) rendered.add(reply.id);
  }
  const stranded: StrandedDraft[] = shown
    ? Object.entries(editingDrafts).flatMap(([draftKey, text]) => {
        if (rendered.has(draftKey)) return [];
        const reply = draftKey.startsWith("reply:");
        const commentId = reply ? draftKey.slice("reply:".length) : draftKey;
        if (isTemporaryId(commentId)) return [];
        if (reply && text.trim() === "") return [];
        return [
          {
            key: draftKey,
            commentId,
            kind: reply ? ("reply" as const) : ("edit" as const),
            text,
          },
        ];
      })
    : [];
  const discardStranded = (draftKey: string) => {
    editKeysRef.current.delete(draftKey);
    setEditingDrafts((current) => {
      if (!(draftKey in current)) return current;
      const next = { ...current };
      delete next[draftKey];
      return next;
    });
  };
  // NOTE: Codex r1 on #488. A root written offline takes the server's id when the queue sends it:
  // the reply being written under it, and the key that retries it, go with it.
  useEffect(() => {
    // NOTE: the thread rereads when the root takes its id, which is what runs this again.
    if (!shown) return;
    const moved = Object.keys(editingDrafts).filter((draftKey) => {
      if (!draftKey.startsWith("reply:")) return false;
      const rootId = draftKey.slice("reply:".length);
      return realCommentIdOf(rootId) !== rootId;
    });
    if (moved.length === 0) return;
    setEditingDrafts((current) => {
      const next = { ...current };
      for (const from of moved) {
        if (!(from in next)) continue;
        const to = replyDraftKey(realCommentIdOf(from.slice("reply:".length)));
        if (!(to in next)) next[to] = next[from] as string;
        delete next[from];
        const retry = editKeysRef.current.get(from);
        if (retry && !editKeysRef.current.has(to))
          editKeysRef.current.set(to, retry);
        editKeysRef.current.delete(from);
      }
      return next;
    });
  }, [editingDrafts, setEditingDrafts, editKeysRef, shown]);
  // NOTE: Codex r1 on #488. The replies read with "more replies" are read again with every read of
  // the thread from the server, so one deleted or edited elsewhere does not stay as it was.
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  // NOTE: fazer-ai/projects#617. Counted in the commit that shows the read, not in the passive
  // effect below. A query update is a sync render, whose passive effects React 19 runs inside the
  // commit, so in the browser the two coincide (measured in Chromium). The unit suite runs them after
  // the commit (measured by logging the effect), and a "more replies" answer landing in between saw
  // no new read and put its older list, a deleted reply included, back on screen.
  useLayoutEffect(() => {
    if (!read || isPageFromCopy(read)) return;
    threadReadsRef.current += 1;
  }, [read]);
  useEffect(() => {
    if (!read || isPageFromCopy(read)) return;
    const roots = Object.keys(expandedRef.current);
    if (roots.length === 0) return;
    let left = false;
    // NOTE: Codex r2 on #488. Marked as being read, so an address naming a reply waits for it.
    const done = (rootId: string) =>
      setExpanding((current) => {
        const next = { ...current };
        delete next[rootId];
        return next;
      });
    setExpanding((current) => ({
      ...current,
      ...Object.fromEntries(roots.map((rootId) => [rootId, true])),
    }));
    for (const rootId of roots)
      readRepliesRef
        .current(rootId)
        .then(
          (all) => {
            if (left || !(rootId in expandedRef.current)) return;
            takeRepliesRef.current(rootId, all);
            setExpanded((current) =>
              rootId in current ? { ...current, [rootId]: all } : current,
            );
          },
          // NOTE: the list on screen stays; the next read tries again.
          () => {},
        )
        .finally(() => done(rootId));
    return () => {
      left = true;
    };
  }, [read]);

  useUnsavedChanges(draft.trim() !== "");

  const post = async () => {
    if (!draft.trim() || posting || uploading) return;
    setPosting(true);
    // NOTE: captured before the request, not read again after it: switching to the Links or
    // Activity tab and back remounts this component with a fresh `posting` (local state, gone
    // with the unmount) while `draft` (lifted to TaskDetail) survives showing the ORIGINAL text,
    // so the composer looks enabled again and the user can type something new into it before this
    // request resolves. Clearing unconditionally on success would drop that newer, unsent text;
    // the functional update below only clears what THIS submission actually sent (round 3 review).
    const submitted = draft;
    const session = postedSession();
    const last = pendingKey;
    const idem = last && last.body === submitted ? last.key : newKey();
    setPendingKey({ key: idem, body: submitted });
    try {
      // NOTE: marks the comments changed whether or not the answer arrives (`changingPart`).
      const made = await postComment(target, submitted, idem);
      setPendingKey(undefined);
      // NOTE: #400. The comment the answer brings is on every list of this thread as the draft
      // clears (the registry above), so neither is missing from the screen while the reread is out,
      // in this thread or in one mounted again after a tab switch; the reread brings it again, kept
      // once by its id. The composer is free once the post answered, not once the reread did.
      keepPosted(key, { comment: made, at: tick() }, session);
      setDraft((current) => (current === submitted ? "" : current));
      setPosting(false);
      commentsChanged();
      void comments.reload();
    } catch (err) {
      // NOTE: round 38 review, team decision item 3: `pendingKey` is never cleared here on ANY
      // failure, HTTP status or otherwise -- the next `post()` call's own `last.body === submitted`
      // check above is what decides whether to reuse this key (same draft, retried) or mint a fresh
      // one (the user changed the text), so retention follows the draft's content alone.
      setPosting(false);
      showToast(
        errorMessage(
          t,
          err,
          t("task.comments.postFailed", "Could not post the comment"),
        ),
        "error",
      );
    }
  };

  // NOTE: answers whether it failed, so the reveal below stops instead of asking again.
  const loadOlder = async (): Promise<boolean> => {
    if (!comments.data || loadingOlder || comments.data.offset <= 0)
      return true;
    setLoadingOlder(true);
    try {
      for (;;) {
        const startData = commentsDataRef.current;
        if (!startData || startData.offset <= 0) return true;
        const limit = Math.min(startData.offset, COMMENTS_PAGE_SIZE);
        const offset = startData.offset - limit;
        const startedOlder = tick();
        // NOTE: asked as a whole page and cut to the comments it lacks, so the pages a thread
        // opened with (`limit=200`) answer it offline too (Codex r62 on #437).
        const whole = await fetchComments(target, {
          limit: COMMENTS_PAGE_SIZE,
          offset,
        });
        const read: CommentsPage = {
          ...whole,
          limit,
          data: whole.data.slice(0, limit),
        };
        if (isPageFromCopy(whole)) markPageFromCopy(read);
        // NOTE: a page from the server settles the reactions confirmed before it, as a reread does
        // (Codex r61 on #437).
        if (!isPageFromCopy(read))
          settleReactions(
            confirmed,
            commentsOf(read).map((comment) => comment.id),
            startedOlder,
          );
        // NOTE: an older page from the copy takes the same confirmations as a reread (Codex r27
        // on #437).
        const older = isPageFromCopy(read)
          ? withConfirmed(read, confirmed, startData)
          : read;
        // A live refresh landed while this page was in flight: retry against the now-current list
        // instead of ever merging a page that no longer lines up with it.
        if (commentsDataRef.current !== startData) continue;
        // NOTE: a page from the copy on either side keeps the whole list one from the copy
        // (Codex r16 on #437).
        comments.setData((current) =>
          current
            ? fromCopyIf(
                { ...current, offset, data: [...older.data, ...current.data] },
                [current, older],
              )
            : current,
        );
        return true;
      }
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("task.comments.loadOlderFailed", "Could not load older comments"),
        ),
        "error",
      );
      return false;
    } finally {
      setLoadingOlder(false);
    }
  };

  // NOTE: fazer-ai/projects#340. The comment the address names: older pages are read until the list
  // holds it or there is nothing older (a page at a time, `Load older`'s own read, so a live round
  // landing in between is merged the same way), and it is brought into view once, after it rendered.
  // A list passed over on a count of zero that is not trusted yet is read first (the effect above),
  // and the answer waits for that read. Whatever comes after (a live round, a tab switched and back)
  // finds the reveal resolved and moves nothing.
  const listRef = useRef<HTMLUListElement>(null);
  const onRevealedRef = useRef(onRevealed);
  onRevealedRef.current = onRevealed;
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;
  const revealKey = reveal?.key;
  const revealId = reveal?.commentId;
  // NOTE: Codex r3 on #403. The comments posted here before the first read landed are not a read:
  // a comment the address names is looked for once the list was read.
  const page = comments.data ? shown : undefined;
  const loadingFirst = comments.loading;
  const failedFirst = !!comments.error && !page;
  // NOTE: Codex r18 on #356. A list already on screen when the address arrived can predate the
  // comment it names (one made since, in a thread left open): before calling it removed, that list
  // is read again once for this navigation. A list first read after the address arrived is fresh.
  const freshness = useRef<{
    key: string;
    stale: boolean;
    waiting: { applied: number; settled: number } | null;
  }>(null);
  const settled = comments.settled;
  const expandingAny = Object.keys(expanding).length > 0;
  const reloadRef = useRef(comments.reload);
  reloadRef.current = comments.reload;
  const appliedNowRef = useRef(comments.appliedNow);
  appliedNowRef.current = comments.appliedNow;
  const showToastRef = useRef(showToast);
  showToastRef.current = showToast;
  const loadFailedRef = useRef("");
  loadFailedRef.current = t(
    "task.comments.loadFailed",
    "Could not load the comments.",
  );
  const readingNowRef = useRef(comments.readingNow);
  readingNowRef.current = comments.readingNow;
  useEffect(() => {
    if (revealKey === undefined || revealId === undefined) {
      // NOTE: Codex r20 on #356. Leaving the address ends this visit: Back or Forward to the same
      // history entry is a new one, whose list on screen is read again too.
      freshness.current = null;
      return;
    }
    if (freshness.current?.key !== revealKey) {
      freshness.current = {
        key: revealKey,
        stale: !!page && !loadingFirst,
        waiting: null,
      };
    }
    const answer = (found: boolean | null) =>
      onRevealedRef.current?.(revealKey, found);
    // NOTE: Codex r21 on #356. A failure is this thread's only once no read is out: the list keeps
    // the last error while the read of the thread now shown (another task's) is on its way.
    if (failedFirst) {
      if (!readingNowRef.current()) answer(null);
      return;
    }
    if (loadingFirst || !page || loadingOlder || expandingAny) return;
    const held = [...commentsOf(page), ...Object.values(expanded).flat()];
    if (held.some((comment) => comment.id === revealId)) {
      const frame = requestAnimationFrame(() => {
        const item = listRef.current?.querySelector<HTMLElement>(
          `[data-comment-id="${revealId}"]`,
        );
        if (item) revealElement(item);
        answer(!!item);
      });
      return () => cancelAnimationFrame(frame);
    }
    // NOTE: fazer-ai/projects#458. A reply its root does not show: the address carries only its id,
    // and a reply is written after its root, so it is under a root with a smaller id that has replies
    // not shown. A reply written here is numbered in the order it was written, so its root is the one
    // whose shown replies are all numbered after it, as before. Since fazer-ai/projects#1240 the shown
    // ones are the newest by date, which an imported reply's id does not follow: when no root fits
    // that way, the others are read newest first until one holds it.
    const candidates = page.data.filter(
      (root) =>
        !(root.id in expanded) &&
        root.repliesCount > root.replies.length &&
        isOlderId(root.id, revealId),
    );
    const newestOf = (roots: typeof candidates) =>
      roots.reduce<(typeof candidates)[number] | undefined>(
        (best, root) => (!best || isOlderId(best.id, root.id) ? root : best),
        undefined,
      );
    const holding =
      newestOf(
        candidates.filter((root) =>
          root.replies.every((shown) => isOlderId(revealId, shown.id)),
        ),
      ) ?? newestOf(candidates);
    if (holding) {
      void expandRef.current(holding.id).then((ok) => {
        if (!ok) answer(null);
      });
      return;
    }
    if (page.offset > 0) {
      void loadOlderRef.current().then((ok) => {
        if (!ok) answer(null);
      });
      return;
    }
    if (passedOver.current && (counted || doubted)) return;
    const fresh = freshness.current;
    if (fresh?.waiting) {
      // NOTE: Codex r19 on #356. The reread is over once any read after it settled with nothing
      // still out: one that applied ran this again with the new list (the comment is not in it);
      // one that failed, this one or a newer that took its place, answers that it could not tell.
      const { applied, settled: from } = fresh.waiting;
      if (appliedNowRef.current() === applied) {
        if (settled > from && !readingNowRef.current()) {
          fresh.waiting = null;
          // NOTE: Codex r3 on #392. The list on screen stays, so its load error does not show:
          // the reader is told the comments could not be read instead of being left on the old list.
          showToastRef.current(loadFailedRef.current, "error");
          answer(null);
        }
        return;
      }
      fresh.waiting = null;
    } else if (fresh?.stale) {
      fresh.stale = false;
      fresh.waiting = { applied: appliedNowRef.current(), settled };
      void reloadRef.current();
      return;
    }
    // NOTE: a list from the offline copy cannot say the comment is gone: the server was not asked
    // (Codex r15 on #437); nor can a root's replies read from it (Codex r2 on #513).
    if (
      readFromCopyRef.current ||
      Object.values(expanded).some((replies) => isFromCopy(replies))
    ) {
      answer(null);
      return;
    }
    answer(false);
  }, [
    revealKey,
    revealId,
    page,
    loadingFirst,
    failedFirst,
    loadingOlder,
    counted,
    doubted,
    settled,
    expanded,
    expandingAny,
  ]);

  const remove = (comment: Comment) =>
    confirm.open({
      title: t("task.comments.deleteTitle", "Delete this comment?"),
      confirmLabel: t("task.delete.confirm", "Delete"),
      danger: true,
      onConfirm: async () => {
        try {
          await deleteComment(comment.id);
          confirmDeleted(key, comment.id, commentsSession);
          setExpanded((current) => {
            const list = comment.parentId
              ? current[comment.parentId]
              : undefined;
            if (!comment.parentId || !list) return current;
            return {
              ...current,
              [comment.parentId]: list.filter(
                (reply) => reply.id !== comment.id,
              ),
            };
          });
          // NOTE: and out of the comments posted here, which the thread lays over its reads (Codex
          // r26 on #437).
          const entries = postedIn(key);
          if (entries.some((entry) => entry.comment.id === comment.id))
            setPosted(
              key,
              entries.filter((entry) => entry.comment.id !== comment.id),
            );
        } catch (err) {
          showToast(
            errorMessage(
              t,
              err,
              t("task.comments.deleteFailed", "Could not delete the comment"),
            ),
            "error",
          );
          throw err;
        }
        await comments.reload();
        commentsChanged();
      },
    });

  // NOTE: `onlyIfNewer` keeps a comment this thread already holds at a later revision (Codex r13 on
  // #459): a tick's answer can arrive after a reread brought someone else's newer edit.
  const replace = (updated: Comment, onlyIfNewer = false) => {
    const pick = (held: Comment) =>
      onlyIfNewer && Date.parse(held.updatedAt) > Date.parse(updated.updatedAt)
        ? held
        : updated;
    if (updated.editedAt) confirmEdited(key, updated, commentsSession);
    const entries = postedIn(key);
    if (entries.some((entry) => entry.comment.id === updated.id)) {
      setPosted(
        key,
        entries.map((entry) =>
          entry.comment.id === updated.id
            ? { ...entry, comment: pick(entry.comment) }
            : entry,
        ),
      );
    }
    comments.setData((page) =>
      page ? mapThread(page, (c) => (c.id === updated.id ? pick(c) : c)) : page,
    );
    if (updated.parentId)
      setExpanded((current) => {
        const parent = updated.parentId as string;
        const list = current[parent];
        if (!list?.some((c) => c.id === updated.id)) return current;
        return {
          ...current,
          [parent]: list.map((c) => (c.id === updated.id ? pick(c) : c)),
        };
      });
  };

  // NOTE: fazer-ai/projects#458. "Reply" on a root opens its composer; on a reply too, with whoever
  // wrote it mentioned (once), since the reply goes to the same root.
  const openReply = (root: ThreadComment, answered?: Comment) => {
    // NOTE: fazer-ai/projects#969. A reply whose author came from an archive and is nobody here mentions
    // no one: the stored author is whoever ran the import, not the person the header shows.
    const handle =
      answered && answered.authorId !== me?.user.id && !answered.importedAuthor
        ? answered.author?.handle
        : undefined;
    setEditingDrafts((current) => {
      const draftKey = replyDraftKey(root.id);
      const held = current[draftKey] ?? "";
      // NOTE: Codex r8 on #488. A mention as the server reads it: whole, any case, outside code.
      if (!handle || extractMentionHandles(held).includes(handle.toLowerCase()))
        return draftKey in current ? current : { ...current, [draftKey]: held };
      return { ...current, [draftKey]: `@${handle} ${held}` };
    });
  };
  const sendReply = async (root: ThreadComment, body: string) => {
    const draftKey = replyDraftKey(root.id);
    const session = postedSession();
    const last = editKeysRef.current.get(draftKey);
    const idem = last && last.body === body ? last.key : newKey();
    editKeysRef.current.set(draftKey, { key: idem, body });
    try {
      const made = await postReply(
        target,
        { id: root.id, rootId: root.id },
        body,
        idem,
      );
      // NOTE: Codex r5 on #488. Only this send's key: a newer reply sent meanwhile keeps its own.
      if (editKeysRef.current.get(draftKey)?.key === idem)
        editKeysRef.current.delete(draftKey);
      keepPosted(key, { comment: made, at: tick() }, session);
      stopEdit(draftKey, body);
      commentsChanged();
      void comments.reload();
    } catch (err) {
      showToast(
        errorMessage(
          t,
          err,
          t("task.comments.replyFailed", "Could not post the reply"),
        ),
        "error",
      );
    }
  };

  // NOTE: every write here is a functional update, resolved against whatever the map actually is
  // WHEN IT APPLIES rather than the `editingDrafts` this render closed over: two comments being
  // edited at once resolve their saves independently, and a slower one's `stopEdit` must not
  // overwrite a faster one's still-open edit (or a newer draft it just typed) with the stale map
  // captured back when the slower save started (round 5 review).
  const startEdit = (comment: Comment) =>
    setEditingDrafts((current) => ({ ...current, [comment.id]: comment.body }));
  // NOTE: `expected`, when passed, only stops editing if the draft still matches it: a save whose
  // response lands after the user has already typed a newer draft (see the tab-switch note on
  // `save` above) must not discard that newer text or silently exit edit mode out from under it
  // (round 6 review). `onCancelEdit` omits it on purpose: an explicit cancel always discards
  // whatever is there, unconditionally.
  const stopEdit = (id: string, expected?: string) =>
    setEditingDrafts((current) => {
      if (!(id in current)) return current;
      if (expected !== undefined && current[id] !== expected) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });

  const renderComment = (
    comment: Comment,
    onReply?: () => void,
    children?: ReactNode,
  ) => (
    <CommentItem
      key={comment.id}
      comment={comment}
      path={pathOf(comment.id)}
      onPasteFiles={pasteFiles}
      // NOTE: a comment still waiting to be sent has no id on the server to edit or delete
      // under, and an edit begun on it would be lost when the replay gives it the server's
      // (Codex r90 on #438).
      canChange={
        !!me &&
        !isTemporaryId(comment.id) &&
        (comment.authorId === me.user.id ||
          comment.author?.ownerId === me.user.id)
      }
      editing={comment.id in editingDrafts}
      draft={editingDrafts[comment.id] ?? comment.body}
      onDraftChange={(v) =>
        setEditingDrafts((current) => ({ ...current, [comment.id]: v }))
      }
      onStartEdit={(body) => startEdit({ ...comment, body })}
      onCancelEdit={() => stopEdit(comment.id)}
      onSaved={(updated, submitted) => {
        replace(updated);
        stopEdit(comment.id, submitted);
        // NOTE: `replace()` only updates THIS mounted instance's own `comments`
        // resource. A save whose PATCH resolves after the user switched tabs and back
        // (unmounting this instance, then mounting a fresh one that already read the OLD
        // body) would otherwise never reach that new instance: `invalidateComments()` is
        // what tells every CURRENTLY mounted reader of the task's comments (this one, or
        // the new one that replaced it) to reread, exactly like posting and deleting a
        // comment already do (a review finding on this round's PR; narrowed to the task's
        // comments in fazer-ai/projects#313).
        commentsChanged();
      }}
      onReacted={(updated) => {
        confirmReacted(key, updated, commentsSession, tick());
        replace(updated);
        reactionsChanged();
      }}
      onDelete={remove}
      dispatchEdit={(body) => dispatchEdit(comment.id, body)}
      dispatchToggle={(item) => dispatchToggle(comment.id, item)}
      onToggled={(updated) => {
        replace(updated, true);
        commentsChanged();
      }}
      onToggleFailed={commentsChanged}
      onReply={onReply}
      searchPeople={searchPeople}
      notice={
        <NoAccessNotice
          spot={`comment:${comment.id}`}
          projectId={projectId}
          where={target.type === "TASK" ? "task" : "project"}
          stillNamed={comment.mentionUserIds}
        />
      }
    >
      {children}
    </CommentItem>
  );

  const loadError = comments.error && (
    <p role="alert" className="text-sm text-error">
      {errorMessage(
        t,
        comments.error,
        t("task.comments.loadFailed", "Could not load the comments."),
      )}
    </p>
  );

  return (
    <div className="flex flex-col gap-4">
      <StrandedCommentDrafts
        drafts={stranded}
        target={target}
        onDiscard={discardStranded}
      />
      {failedFirst && shown && loadError}
      {shown && shown.offset > 0 && (
        <div className="flex justify-center">
          <Button
            size="sm"
            variant="secondary"
            loading={loadingOlder}
            onClick={() => void loadOlder()}
          >
            {t("task.comments.loadOlder", "Load older comments")}
          </Button>
        </div>
      )}
      {comments.loading && !shown ? (
        <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-4 w-3/4" />
        </div>
      ) : failedFirst && !shown ? (
        loadError
      ) : shown && shown.data.length > 0 ? (
        <ul ref={listRef} className="flex flex-col gap-4">
          {shown.data.map((root) => {
            const replies = repliesOf(root);
            // NOTE: the replies deleted here that the ones read still held are counted off too
            // (Codex r6 on #513).
            const goneHere = (expanded[root.id] ?? []).filter((reply) =>
              confirmed.deleted.has(reply.id),
            ).length;
            const hidden = Math.max(
              0,
              root.repliesCount - goneHere - replies.length,
            );
            const draftKey = replyDraftKey(root.id);
            const replying = draftKey in editingDrafts;
            const thread = (replies.length > 0 || hidden > 0 || replying) && (
              <div className="mt-2 flex flex-col gap-3 border-l-2 border-border pl-3">
                {hidden > 0 && (
                  <div>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={!!expanding[root.id]}
                      onClick={() => void expandReplies(root.id)}
                    >
                      {t("task.comments.moreReplies", {
                        count: hidden,
                        defaultValue: "{{count}} more replies",
                      })}
                    </Button>
                  </div>
                )}
                {replies.length > 0 && (
                  <ul className="flex flex-col gap-3">
                    {replies.map((reply) => (
                      <li key={reply.id}>
                        {renderComment(
                          reply,
                          // NOTE: under a deleted root too: its thread goes on (holdout s8 on #488).
                          () => openReply(root, reply),
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {replying && (
                  <ReplyComposer
                    draft={editingDrafts[draftKey] ?? ""}
                    onDraftChange={(v) =>
                      setEditingDrafts((current) => ({
                        ...current,
                        [draftKey]: v,
                      }))
                    }
                    onCancel={() => stopEdit(draftKey)}
                    onSubmit={(body) => sendReply(root, body)}
                    onPasteFiles={pasteFiles}
                    searchPeople={searchPeople}
                  />
                )}
              </div>
            );
            return (
              <li key={root.id}>
                {root.deleted ? (
                  <DeletedComment>{thread}</DeletedComment>
                ) : (
                  renderComment(root, () => openReply(root), thread)
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyState
          compact
          icon={MessageSquare}
          title={t("task.comments.empty", "No comments yet")}
          description={t(
            "task.comments.emptyDescription",
            "Write the first one in the field below.",
          )}
        />
      )}

      <div className="flex flex-col gap-2">
        <MarkdownEditor
          searchPeople={searchPeople}
          label={t("task.comments.new", "New comment")}
          maxLength={COMMENT_BODY_MAX_LENGTH}
          placeholder={t(
            "task.comments.placeholder",
            "Write a comment, @ to mention someone",
          )}
          value={draft}
          onChange={setDraft}
          disabled={posting}
          rows={3}
          onSubmit={() => void post()}
          onPasteFiles={pasteFiles}
          onUploadingChange={setUploading}
        />
        <div className="flex justify-end">
          <Button
            size="sm"
            loading={posting}
            disabled={!draft.trim() || uploading}
            onClick={() => void post()}
          >
            {t("task.comments.post", "Comment")}
          </Button>
        </div>
      </div>
      <ConfirmDialog modal={confirm} />
    </div>
  );
}
