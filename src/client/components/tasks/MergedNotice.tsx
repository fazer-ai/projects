import { GitMerge, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { Button } from "@/client/components/Button";
import { useGuardedAction } from "@/client/components/Modal";
import { useToast } from "@/client/components/Toast";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { type TaskLocationState, taskPath } from "@/client/lib/taskLinks";
import { tick } from "@/client/lib/taskParts";
import { unmergeTask } from "@/client/lib/tasks";
import { afterHistorySettles } from "@/client/lib/unsavedGuard";
import { errorMessage } from "@/client/lib/utils";

// NOTE: fazer-ai/projects#1241. The address of a merged task leads to the task it was merged into,
// in place (`replace`), carrying the source's number in the history state for the notice below. A
// merge a live reread finds while the panel holds a draft goes through the discard guard first
// (docs/unsaved-changes.md): Keep editing stays on the merged task, with the draft, and asks once.
export function useMergedRedirect(
  taskId: string,
  mergedInto: { id: string } | null | undefined,
  // NOTE: when the read that brought `mergedInto` was sent (`taskParts.ts`). One sent before an undo
  // was answered says nothing about the merge now, and the reread the undo asks for does
  // (fazer-ai/projects#1415).
  asOf: number | undefined,
): boolean {
  const location = useLocation();
  const navigate = useNavigate();
  const guard = useGuardedAction();
  const target = standingTarget(taskId, mergedInto, asOf);
  // NOTE: asked again when the discard question is answered: the merge may have been undone while it
  // was open, before any read says so.
  const targetNow = useRef(() => target);
  targetNow.current = () => standingTarget(taskId, mergedInto, asOf);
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
      if (targetNow.current() !== target) return;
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

// NOTE: fazer-ai/projects#1314. By "source>target", the history entries a notice of that merge is or
// was on, counted from before the target is read, and kept after the panel left them, since Forward
// comes back to one (fazer-ai/projects#1415). An undo retires them all: the notice is no longer drawn,
// whatever the discard guard answers, and the one on screen, or the one a person comes back to,
// leaves for the task the undo brought back once the guard lets it (Keep editing stays on the target,
// without the notice). The retirement is kept by entry, outside the component, so the panel's remount
// on Discard (`TaskPanelHost.discardBody`) draws a notice that is still retired and leaves from there.
const noticeEntries = new Map<string, Set<string>>();
const retiredEntries = new Set<string>();
// NOTE: by "source>target", when the last undo of that merge was answered, on the clock of the task
// reads: the same two merged again are read after it, and lead to the target as any merge does.
const undoneAt = new Map<string, number>();
const retiredListeners = new Set<() => void>();

// NOTE: the task a merged one leads to, null when what says so was read before the merge was undone.
function standingTarget(
  taskId: string,
  mergedInto: { id: string } | null | undefined,
  asOf: number | undefined,
): string | null {
  if (!mergedInto) return null;
  const undone = undoneAt.get(`${taskId}>${mergedInto.id}`);
  return undone !== undefined && (asOf ?? 0) < undone ? null : mergedInto.id;
}

// NOTE: `leaving` is the entry whose notice undid the merge and opens the source itself.
export function noteMergeUndone(
  sourceId: string,
  targetId: string,
  leaving?: string,
): void {
  const key = `${sourceId}>${targetId}`;
  undoneAt.set(key, tick());
  for (const entry of noticeEntries.get(key) ?? [])
    if (entry !== leaving) retiredEntries.add(entry);
  noticeEntries.delete(key);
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
  loaded,
  onUndoing,
}: {
  taskId: string;
  // NOTE: whether the task is on screen. Until then nothing is drawn, and an Undo in the toast still
  // finds this notice to retire (fazer-ai/projects#1415).
  loaded: boolean;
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
    const entries = noticeEntries.get(key) ?? new Set();
    noticeEntries.set(key, entries.add(location.key));
  }, [key, location.key]);
  // NOTE: Discard remounts the panel with its guard's traversal still queued.
  useEffect(() => {
    if (shown && retired) return afterHistorySettles(() => leave.current());
  }, [shown, retired]);
  if (!loaded || !shown || !sourceId || retired) return null;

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
        // NOTE: a Discard remounted the panel before the request was sent: the notice drawn since on
        // this same entry is the one that leaves (fazer-ai/projects#1415).
        const here = entry.current === from;
        noteMergeUndone(sourceId, taskId, here ? from : undefined);
        void invalidate();
        if (!here) return true;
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
