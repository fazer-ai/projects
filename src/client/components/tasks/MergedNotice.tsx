import { GitMerge, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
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

// NOTE: fazer-ai/projects#1314. The notices on screen, by "source>target", each with the history
// entry it is drawn on. An Undo outside the notice (the toast the merge screen shows) retires that
// entry's notice: it is no longer drawn, whatever the discard guard answers, and it leaves for the
// task it brought back once the guard lets it (Keep editing stays on the target, without the notice).
// The retirement is kept by entry, outside the component, so the panel's remount on Discard
// (`TaskPanelHost.discardBody`) draws a notice that is still retired and leaves from there. A merge
// undone with no notice on screen retires nothing.
const liveNotices = new Map<string, string>();
const retiredEntries = new Set<string>();
const retiredListeners = new Set<() => void>();

export function noteMergeUndone(sourceId: string, targetId: string): void {
  const entry = liveNotices.get(`${sourceId}>${targetId}`);
  if (entry === undefined) return;
  retiredEntries.add(entry);
  for (const listener of retiredListeners) listener();
}

function subscribeRetired(listener: () => void): () => void {
  retiredListeners.add(listener);
  return () => {
    retiredListeners.delete(listener);
  };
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
  const shown =
    !!sourceId && sourceId !== taskId && state?.mergedInto === taskId;
  const retired = useSyncExternalStore(subscribeRetired, () =>
    retiredEntries.has(location.key),
  );
  const leave = useRef<() => void>(() => undefined);
  leave.current = () => {
    if (!sourceId) return;
    void guard(() => {
      if (entry.current === null) return;
      const { mergedFrom: _, mergedInto: __, ...rest } = state ?? {};
      navigate(taskPath(sourceId), { replace: true, state: rest });
    });
  };
  const key = shown ? `${sourceId}>${taskId}` : null;
  useEffect(() => {
    if (key === null) return;
    const at = location.key;
    liveNotices.set(key, at);
    return () => {
      if (liveNotices.get(key) === at) liveNotices.delete(key);
    };
  }, [key, location.key]);
  useEffect(() => {
    if (shown && retired) leave.current();
  }, [shown, retired]);
  if (!shown || !sourceId || retired) return null;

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
