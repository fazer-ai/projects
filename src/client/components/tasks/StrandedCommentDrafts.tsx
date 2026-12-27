import { Copy, MessageSquareWarning, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Button } from "@/client/components/Button";
import { useCopyText } from "@/client/components/CopyFallback";
import { useToast } from "@/client/components/Toast";
import { taskPath, useOpenTask } from "@/client/lib/taskLinks";
import { fetchComment } from "@/client/lib/tasks";
import { commentFragment } from "@/shared/deepLinks";

// NOTE: fazer-ai/projects#1317. A draft whose comment left this thread while it was being written:
// an edit (`commentId` is the comment) or a reply (`commentId` is its root). A merge or its undo
// carried the conversation to another task, or someone deleted it.
export interface StrandedDraft {
  key: string;
  commentId: string;
  kind: "edit" | "reply";
  text: string;
}

type Where = { taskId: string } | "here" | "gone" | "unknown";

// NOTE: the drafts stay here, text, copy and discard, so the panel's discard guard ("Keep editing")
// always has something on screen to lead to; where the conversation went is read for each draft
// whose editor the thread does not render, and linked only when the reader can open it there. One
// still on this thread (pages up, behind "more replies") is not listed: its editor comes back with
// it. A draft is listed once that read answers, and read again when its editor came back and left.
export function StrandedCommentDrafts({
  drafts: candidates,
  target,
  onDiscard,
}: {
  drafts: StrandedDraft[];
  target: { type: "TASK" | "PROJECT"; id: string };
  onDiscard: (key: string) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const copyText = useCopyText();
  const openTask = useOpenTask();
  const [where, setWhere] = useState<Record<string, Where>>({});
  const asked = useRef(new Set<string>());
  const sectionRef = useRef<HTMLElement>(null);
  const shownCount = useRef(0);

  useEffect(() => {
    const wanted = new Set(candidates.map((draft) => draft.commentId));
    const dropped = [...asked.current].filter((id) => !wanted.has(id));
    if (dropped.length > 0) {
      for (const id of dropped) asked.current.delete(id);
      setWhere((current) => {
        const next = { ...current };
        for (const id of dropped) delete next[id];
        return next;
      });
    }
    for (const draft of candidates) {
      if (asked.current.has(draft.commentId)) continue;
      asked.current.add(draft.commentId);
      const answer = (value: Where) =>
        setWhere((current) =>
          asked.current.has(draft.commentId)
            ? { ...current, [draft.commentId]: value }
            : current,
        );
      void fetchComment(draft.commentId).then(
        (comment) =>
          answer(
            !comment
              ? "gone"
              : comment.entityType === target.type &&
                  comment.entityId === target.id
                ? "here"
                : comment.entityType === "TASK"
                  ? { taskId: comment.entityId }
                  : "gone",
          ),
        () => answer("unknown"),
      );
    }
  }, [candidates, target.type, target.id]);

  const drafts = candidates.filter((draft) => {
    const went = where[draft.commentId];
    return went !== undefined && went !== "here";
  });
  const count = drafts.length;

  // NOTE: brought into view when a draft lands here, which is where "Keep editing" leaves the reader;
  // the focus only when the editor it was in took it away, never from a field being typed in.
  useEffect(() => {
    if (count > shownCount.current) {
      sectionRef.current?.scrollIntoView?.({ block: "nearest" });
      const active = document.activeElement;
      if (!active || active === document.body)
        sectionRef.current?.focus({ preventScroll: true });
    }
    shownCount.current = count;
  }, [count]);

  if (count === 0) return null;

  const copy = async (text: string) => {
    const copied = await copyText(
      text,
      t("task.comments.stranded.copyFailed", "Could not copy the draft"),
    );
    if (copied)
      showToast(t("task.comments.stranded.copied", "Draft copied"), "success");
  };

  return (
    <section
      ref={sectionRef}
      tabIndex={-1}
      aria-labelledby="stranded-drafts-title"
      className="flex flex-col gap-3 rounded-md border border-border bg-accent-soft px-3 py-3 text-sm text-text-primary"
    >
      <h3
        id="stranded-drafts-title"
        className="flex items-center gap-2 font-medium"
      >
        <MessageSquareWarning
          aria-hidden="true"
          className="size-4 shrink-0 text-accent"
        />
        {t(
          "task.comments.stranded.title",
          "Drafts of conversations that left this task",
        )}
      </h3>
      <ul className="flex flex-col gap-3">
        {drafts.map((draft) => {
          const went = where[draft.commentId];
          return (
            <li
              key={draft.key}
              data-stranded-draft={draft.key}
              className="flex flex-col gap-2"
            >
              <p className="text-text-secondary">
                {draft.kind === "reply"
                  ? t(
                      "task.comments.stranded.reply",
                      "Your reply was not sent.",
                    )
                  : t(
                      "task.comments.stranded.edit",
                      "Your edit was not saved.",
                    )}{" "}
                {went && typeof went === "object" ? (
                  <Link
                    to={`${taskPath(went.taskId)}#${commentFragment(draft.commentId)}`}
                    onClick={(event) => {
                      // NOTE: a plain click goes through the panel's discard guard, which the router's
                      // own navigation skips; a modified click (new tab, new window) keeps this panel and
                      // its drafts open, so the browser handles it.
                      if (
                        event.defaultPrevented ||
                        event.button !== 0 ||
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey
                      ) {
                        return;
                      }
                      event.preventDefault();
                      openTask(went.taskId, commentFragment(draft.commentId));
                    }}
                    className="font-medium text-accent hover:underline"
                  >
                    {t(
                      "task.comments.stranded.movedTo",
                      "The conversation is on #{{number}} now.",
                      { number: went.taskId },
                    )}
                  </Link>
                ) : went === "gone" || went === "unknown" ? (
                  t(
                    "task.comments.stranded.gone",
                    "The conversation is no longer on this task.",
                  )
                ) : null}
              </p>
              <pre className="max-h-40 overflow-auto rounded-md border border-border bg-bg-primary px-2 py-1.5 font-sans text-sm break-words whitespace-pre-wrap">
                {draft.text}
              </pre>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void copy(draft.text)}
                >
                  <Copy aria-hidden="true" />
                  {t("task.comments.stranded.copy", "Copy text")}
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onDiscard(draft.key)}
                >
                  <Trash2 aria-hidden="true" />
                  {t("task.comments.stranded.discard", "Discard draft")}
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
