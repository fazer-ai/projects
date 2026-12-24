import { useCallback, useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/client/components/Toast";
import { sameTaskId, taskNumber } from "@/client/lib/offlineQueue";
import { toastTask } from "@/client/lib/toastTitle";
import { generateId } from "@/client/lib/utils";

// The failed save of a task's field, told by a toast that stays until the person acts on it or closes
// it, with "Try again". One toast per field and task (docs/unsaved-changes.md, fazer-ai/projects#1366).

// NOTE: `why` is null when the failure was already told another way (the field that asked is gone).
export type FieldSave = { saved: true } | { saved: false; why: string | null };

// NOTE: whether the field is still on the visit it asked from, read when an answer lands. Leaving the
// task and coming back is another visit: what was typed on the first is gone from the field.
export function useVisit(taskId: string): () => () => boolean {
  const visit = useRef({});
  const last = useRef(taskId);
  if (last.current !== taskId) {
    if (!sameTaskId(last.current, taskId)) visit.current = {};
    last.current = taskId;
  }
  useEffect(
    () => () => {
      visit.current = {};
    },
    [],
  );
  return useCallback(() => {
    const asked = visit.current;
    return () => visit.current === asked;
  }, []);
}

// NOTE: for a field that keeps what was typed (the title, a date). The toast follows `failed`: a new
// failure is a new object and replaces it, and it goes with the failure, with the field and with the task.
export function useUnsavedToast(
  what: string,
  failed: { why: string } | null | undefined,
  retry: () => void,
) {
  const { t } = useTranslation();
  const { showToast, dismissToast } = useToast();
  const id = `unsaved:${useId()}`;
  const latest = useRef({ what, retry, label: "" });
  latest.current = {
    what,
    retry,
    label: t("task.unsaved.retry", "Try again"),
  };
  useEffect(() => {
    if (!failed) return;
    const { what, label } = latest.current;
    showToast([what, failed.why].filter(Boolean).join(" "), "error", {
      id,
      persistent: true,
      // NOTE: what is in the field when it is pressed, not when it failed.
      action: { label, onClick: () => latest.current.retry() },
    });
    return () => dismissToast(id);
  }, [failed, id, showToast, dismissToast]);
}

export interface Pick {
  // NOTE: what the pick was about: a person or a label, or the field itself for a single value.
  key: string;
  // NOTE: the single value picked, or, for a person or a label, whether it was being added.
  value?: string;
  select?: boolean;
  what: string;
}

type Send = (picks: readonly Pick[]) => Promise<FieldSave>;

interface FailedPicks {
  id: string;
  taskId: string;
  field: string;
  picks: Pick[];
  why: string;
  send: Send;
}

// NOTE: the toasts on screen, by the provider that shows them, not by the panel that raised them: they
// outlive it, and a panel opened again on the task has to find them.
const onScreen = new WeakMap<object, Set<FailedPicks>>();

function failedPicksOf({
  showToast,
}: ReturnType<typeof useToast>): Set<FailedPicks> {
  const known = onScreen.get(showToast);
  if (known) return known;
  const failed = new Set<FailedPicks>();
  onScreen.set(showToast, failed);
  return failed;
}

// NOTE: for a field saved on the click (the status, the priority, the people, the labels). It shows the
// saved value again, and the toast sends the pick that failed alone, on the task it was made on, also
// once the panel is closed or on another task. Two people that failed share the field's one toast, and
// are sent together. `settled` says that the field already shows a pick (someone else made it).
export function useFailedPicks(
  task: { id: string; title: string },
  field: string,
  settled: (pick: Pick) => boolean,
): (picks: readonly Pick[], send: Send) => Promise<void> {
  const { t } = useTranslation();
  const toast = useToast();
  const failed = failedPicksOf(toast);

  const latest = useRef<{
    id: string;
    settled: (pick: Pick) => boolean;
  } | null>(null);
  latest.current = { id: task.id, settled };
  useEffect(
    () => () => {
      latest.current = null;
    },
    [],
  );

  const find = (taskId: string) =>
    [...failed].find(
      (entry) => entry.field === field && sameTaskId(entry.taskId, taskId),
    );
  const raise = (entry: FailedPicks) =>
    toast.showToast(
      // NOTE: which task, since the toast outlives the panel. The number alone, as the panel is titled: with
      // the title too it took seven lines on a phone.
      `${taskNumber(task.id) ?? toastTask(task)} · ${[...entry.picks.map((pick) => pick.what), entry.why].filter(Boolean).join(" ")}`,
      "error",
      {
        id: entry.id,
        persistent: true,
        // NOTE: it names a task, and would act on it as whoever signs in next.
        ofIdentity: true,
        action: {
          label: t("task.unsaved.retry", "Try again"),
          onClick: () => void run(entry.picks, entry.send),
        },
        // NOTE: also after "Try again" and on signing out, which close it.
        onDismiss: () => failed.delete(entry),
      },
    );
  const drop = (taskId: string, done: (pick: Pick) => boolean) => {
    const entry = find(taskId);
    if (!entry?.picks.some(done)) return;
    entry.picks = entry.picks.filter((pick) => !done(pick));
    if (entry.picks.length > 0) return raise(entry);
    failed.delete(entry);
    toast.dismissToast(entry.id);
  };
  const run = async (picks: readonly Pick[], send: Send): Promise<void> => {
    const keys = new Set(picks.map((pick) => pick.key));
    const answer = await send(picks);
    if (answer.saved) return drop(task.id, (pick) => keys.has(pick.key));
    const now = latest.current;
    const left = picks.filter(
      (pick) => !(now && sameTaskId(now.id, task.id) && now.settled(pick)),
    );
    if (answer.why === null || left.length === 0) return;
    const entry = find(task.id) ?? {
      id: `unsaved:${generateId()}`,
      taskId: task.id,
      field,
      picks: [],
      why: "",
      send,
    };
    entry.picks = [
      ...entry.picks.filter((pick) => !keys.has(pick.key)),
      ...left,
    ];
    entry.why = answer.why;
    entry.send = send;
    failed.add(entry);
    raise(entry);
  };

  // NOTE: settled for good: a later change must not make it a failure again.
  useEffect(() => drop(task.id, settled));
  return run;
}
