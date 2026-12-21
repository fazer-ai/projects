import { GitMerge, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { Button } from "@/client/components/Button";
import { useGuardedAction } from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { type TaskLocationState, taskPath } from "@/client/lib/taskLinks";
import { unmergeTask } from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#1241. The address of a merged task leads to the task it was merged into,
// in place (`replace`), carrying the source's number in the history state for the notice below. A
// merge a live reread finds while the panel holds a draft goes through the discard guard first
// (docs/unsaved-changes.md): Keep editing stays on the merged task, with the draft, and asks once.
export function useMergedRedirect(
  taskId: string,
  mergedInto: { id: string } | null | undefined,
): boolean {
  const location = useLocation();
  const navigate = useNavigate();
  const guard = useGuardedAction();
  const target = mergedInto?.id ?? null;
  const locationRef = useRef(location);
  locationRef.current = location;
  const guardRef = useRef(guard);
  guardRef.current = guard;
  // NOTE: one question per redirect of the task on screen: a declined one is not asked again while
  // the panel stays on it, and a task the panel left and opens again redirects anew.
  const asked = useRef<string | null>(null);
  const askedFor = useRef(taskId);
  if (askedFor.current !== taskId) {
    askedFor.current = taskId;
    asked.current = null;
  }
  useEffect(() => {
    if (target === null) {
      asked.current = null;
      return;
    }
    const key = `${taskId}>${target}`;
    if (asked.current === key) return;
    asked.current = key;
    void guardRef.current(() => {
      const { state, hash } = locationRef.current;
      navigate(
        { pathname: taskPath(target), hash },
        {
          replace: true,
          state: {
            ...((state as TaskLocationState | null) ?? {}),
            mergedFrom: taskId,
            mergedInto: target,
          },
        },
      );
    });
  }, [navigate, target, taskId]);
  return target !== null;
}

// NOTE: "#12 foi mesclada aqui", above the task a merged task's address led to, with its undo, which
// brings the merged task back and opens it.
export function MergedNotice({
  taskId,
  onUndoing,
}: {
  taskId: string;
  // NOTE: told while the undo is in flight, so the panel holds the task still meanwhile.
  onUndoing?: (undoing: boolean) => void;
}) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const { invalidate } = useTasksLive();
  const guard = useGuardedAction();
  const [undoing, setUndoing] = useState(false);
  // NOTE: the history entry the panel is on, null once it left it or closed: an undo that answers
  // after that leaves the panel where the person took it.
  const entry = useRef<string | null>(location.key);
  useEffect(() => {
    entry.current = location.key;
    return () => {
      entry.current = null;
    };
  }, [location.key]);
  const state = location.state as TaskLocationState | null;
  const sourceId = state?.mergedFrom;
  if (!sourceId || sourceId === taskId || state?.mergedInto !== taskId)
    return null;

  // NOTE: the undo leaves this task for the one it brings back, so a draft here is asked about first,
  // and the task is held still while the request runs. A refusal (403, 409) is told here, inside the
  // confirmed action, which answers false so the guard stands up again.
  const undo = async () => {
    const from = location.key;
    setUndoing(true);
    onUndoing?.(true);
    try {
      await guard(async () => {
        try {
          await unmergeTask(sourceId, taskId);
        } catch (error) {
          showToast(
            errorMessage(
              t,
              error,
              t("task.merged.undoFailed", "Could not undo the merge"),
            ),
            "error",
          );
          return false;
        }
        void invalidate();
        if (entry.current !== from) return true;
        const { mergedFrom: _, mergedInto: __, ...rest } = state ?? {};
        navigate(taskPath(sourceId), { replace: true, state: rest });
        return true;
      });
    } finally {
      setUndoing(false);
      onUndoing?.(false);
    }
  };

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-accent-soft px-3 py-2 text-sm text-text-primary"
    >
      <GitMerge aria-hidden="true" className="size-4 shrink-0 text-accent" />
      <span className="min-w-0 flex-1">
        {t("task.merged.notice", "#{{number}} was merged here", {
          number: sourceId,
        })}
      </span>
      <Button
        variant="secondary"
        size="sm"
        loading={undoing}
        onClick={() => void undo()}
      >
        <Undo2 aria-hidden="true" />
        {t("task.merged.undo", "Undo")}
      </Button>
    </div>
  );
}
