import { ExternalLink, GitMerge, ShieldAlert, X } from "lucide-react";
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import {
  mergeFailureText,
  mergeStopText,
  useMergePreviewText,
} from "@/client/components/tasks/MergeTaskDialog";
import type { TaskSelection } from "@/client/components/tasks/TaskListContext";
import { useMergeToast } from "@/client/components/tasks/useMergeToast";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useOpenTask } from "@/client/lib/taskLinks";
import {
  mergeTaskInto,
  previewTaskMerge,
  submittedBy,
  useMergeHolds,
  type WritesAhead,
  writesAhead,
} from "@/client/lib/taskMutations";
import {
  ApiError,
  isMergeRefusal,
  MergeNotSentError,
  type MergePreview,
  mergeLanded,
} from "@/client/lib/tasks";
import { cn } from "@/client/lib/utils";

export interface BulkMergeTask {
  id: string;
  title: string;
  createdAt: string;
}

// NOTE: fazer-ai/projects#1314. The task a bulk merge keeps by default: the oldest by creation, the
// lower number breaking a tie (a number is given in creation order within an organization).
export function oldestTask(tasks: readonly BulkMergeTask[]): BulkMergeTask {
  return [...tasks].sort(byCreation)[0] as BulkMergeTask;
}

function byCreation(a: BulkMergeTask, b: BulkMergeTask): number {
  const at = Date.parse(a.createdAt);
  const bt = Date.parse(b.createdAt);
  if (at !== bt) return at - bt;
  return Number(a.id) - Number(b.id);
}

function useSelectionVersion(selection: TaskSelection): number {
  return useSyncExternalStore(selection.subscribe, selection.version);
}

// NOTE: the bar over the list while it is selecting: how many are picked, "Merge N tasks" (two at
// least) and the way out.
export function TaskSelectionBar({
  selection,
  onMerge,
}: {
  selection: TaskSelection;
  onMerge: (tasks: BulkMergeTask[]) => void;
}) {
  const { t } = useTranslation();
  useSelectionVersion(selection);
  if (!selection.active()) return null;
  const picked = selection.selected();
  return (
    <div
      role="toolbar"
      aria-label={t("task.select.toolbar", "Selected tasks")}
      className="mb-3 flex flex-wrap items-center gap-2 rounded-md border border-border bg-bg-secondary px-3 py-2 text-sm"
    >
      <span role="status" className="min-w-0 flex-1 text-text-secondary">
        {t("task.select.count", "{{count}} tasks selected", {
          count: picked.length,
        })}
      </span>
      <Button
        size="sm"
        disabled={picked.length < 2}
        onClick={() => onMerge(picked)}
      >
        <GitMerge className="h-4 w-4" aria-hidden="true" />
        {t("task.select.merge", "Merge {{count}} tasks", {
          count: picked.length,
        })}
      </Button>
      <Button size="sm" variant="secondary" onClick={selection.clear}>
        <X className="h-4 w-4" aria-hidden="true" />
        {t("task.select.cancel", "Stop selecting")}
      </Button>
    </div>
  );
}

interface BulkReport {
  merged: string[];
  // NOTE: `unknown` when the merge got no answer and the task could not be read to tell: the report
  // then says it is not known, never that it was not merged.
  failed: { id: string; unknown: boolean; reason: string } | null;
  notTried: string[];
}

// NOTE: what the dry run of one proposed merge (a task that goes, into the one that stays) said: its
// answer, or the reason it could not be read, which counts as a refusal (nothing is written then).
type BulkPreview =
  | { id: string; preview: MergePreview; error: null }
  | { id: string; preview: null; error: string };

// NOTE: fazer-ai/projects#1314. "Merge N tasks": which one stays (the oldest by default), the dry run
// of every proposed merge into it (read again whenever another one is chosen to stay), then the
// others merged into it one at a time, oldest first. A merge that would show a task to people who do
// not see it now is named and has to be confirmed, and one the server would refuse (privacy, a file
// still uploading, a cycle) keeps the merge off and says why. A refusal while merging stops there
// and says which went in, which failed and why, and which were not tried; the ones that went in keep
// their Undo (the toast, and the notice their own address opens on).
export function BulkMergeDialog({
  modal,
  selection,
}: {
  modal: ModalController<BulkMergeTask[]>;
  selection: TaskSelection;
}) {
  const { t, i18n } = useTranslation();
  const { invalidate } = useTasksLive();
  const mergeToast = useMergeToast();
  const previewText = useMergePreviewText();
  const openTask = useOpenTask();
  // NOTE: the tasks this dialog already merged, left out when a merge stopped to have a wider
  // audience confirmed again: the rest goes on from there.
  const [gone, setGone] = useState<readonly string[]>([]);
  const tasks = [...(modal.payload ?? [])]
    .filter((task) => !gone.includes(task.id))
    .sort(byCreation);
  const [keeper, setKeeper] = useState<string | null>(null);
  // NOTE: bumped to read every preview again, after the server refused a merge for an audience that
  // grew since they were read (409 `audience_unconfirmed`).
  const [round, setRound] = useState(0);
  const [recheck, setRecheck] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<BulkReport | null>(null);
  // NOTE: `madeBy` is the person signed in when the dry runs were asked for: the merges and their
  // Undo hold to that person, and send nothing once someone else signed in (`submittedBy`).
  const [previews, setPreviews] = useState<{
    keeper: string;
    items: BulkPreview[];
    madeBy: () => void;
  } | null>(null);
  const [widenConfirmed, setWidenConfirmed] = useState(false);
  const groupId = useId();
  const confirmId = useId();

  useOnModalOpen(modal, () => {
    setKeeper(modal.payload ? oldestTask(modal.payload).id : null);
    setRunning(false);
    setReport(null);
    setPreviews(null);
    setWidenConfirmed(false);
    setGone([]);
    setRecheck(null);
  });

  const keep = keeper ?? tasks[0]?.id ?? null;
  const others = tasks.filter((task) => task.id !== keep);
  const otherIds = others.map((task) => task.id).join(",");
  // NOTE: fazer-ai/projects#1341. The previews are read again when what holds a merge of these tasks on
  // this device changes.
  const holds = useMergeHolds(modal.isOpen ? tasks.map((task) => task.id) : []);
  const holdKey = running
    ? ""
    : holds.map((hold) => `${hold.why}:${hold.taskId}`).join(",");

  // NOTE: a sign-in empties the queue too, and changes what holds the merge: the previews read again for
  // that stay bound to whoever asked for the first ones, and only a choice of the person binds anew.
  const asked = useRef<{ choice: string; madeBy: () => void } | null>(null);
  const ahead = useRef<WritesAhead | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `round` reads the previews again on purpose.
  useEffect(() => {
    if (!modal.isOpen) {
      asked.current = null;
      ahead.current = null;
    }
    if (!modal.isOpen || !keep || otherIds === "") return;
    let current = true;
    // NOTE: the old checks go before the new ones are read: a tick given to what they showed would
    // otherwise count for an audience only the new ones name.
    setPreviews(null);
    setWidenConfirmed(false);
    const choice = `${keep} ${otherIds} ${round}`;
    const madeBy =
      asked.current?.choice === choice ? asked.current.madeBy : submittedBy();
    asked.current = { choice, madeBy };
    const edits = ahead.current ?? writesAhead([keep, ...otherIds.split(",")]);
    ahead.current = edits;
    void Promise.all(
      otherIds.split(",").map(
        (id): Promise<BulkPreview> =>
          previewTaskMerge(id, keep, edits).then(
            (preview) => ({ id, preview, error: null }),
            (error: unknown) => ({
              id,
              preview: null,
              error: mergeFailureText(
                t,
                error,
                t(
                  "task.mergeDialog.previewFailed",
                  "Could not check this merge",
                ),
              ),
            }),
          ),
      ),
    ).then((items) => {
      if (current) setPreviews({ keeper: keep, items, madeBy });
    });
    return () => {
      current = false;
    };
  }, [modal.isOpen, keep, otherIds, t, round, holdKey]);

  const checked =
    previews?.keeper === keep &&
    previews.items.map((item) => item.id).join(",") === otherIds
      ? previews.items
      : null;
  // NOTE: the titles as the dry runs read them, newer than the selection's copy.
  const titleOf = (task: BulkMergeTask) => {
    for (const item of checked ?? []) {
      if (!item.preview) continue;
      if (item.preview.source.id === task.id) return item.preview.source.title;
      if (item.preview.target.id === task.id) return item.preview.target.title;
    }
    return task.title;
  };
  const endings = (checked ?? []).flatMap((item) =>
    item.preview ? previewText(item.preview).ends : [],
  );
  const widening = (checked ?? []).filter(
    (item) => item.preview?.widensAudience,
  );
  const refused = (checked ?? []).flatMap((item) => {
    if (item.error !== null) return [{ id: item.id, reason: item.error }];
    const reason = previewText(item.preview).refusal;
    return reason === null ? [] : [{ id: item.id, reason }];
  });
  const ready =
    checked !== null &&
    refused.length === 0 &&
    (widening.length === 0 || widenConfirmed);

  const numbers = (ids: readonly string[]) =>
    new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(
      ids.map((id) => `#${id}`),
    );

  const run = async () => {
    if (!keep || running || !ready || !previews) return;
    setRunning(true);
    setRecheck(null);
    // NOTE: the person the dry runs were read for. Every merge, the first one too, is sent only while
    // that person is still the one signed in (another tab's sign-in included), as the row writes are
    // (`submittedBy`, taskMutations.ts).
    const stillMadeBy = previews.madeBy;
    const edits = writesAhead([keep, ...others.map((task) => task.id)]);
    ahead.current = edits;
    const keys = new Map(
      widening.map((item) => [item.id, item.preview?.audienceKey ?? undefined]),
    );
    const merged: string[] = [];
    let failed: BulkReport["failed"] = null;
    let audienceChanged = false;
    for (const task of others) {
      try {
        await mergeTaskInto(task.id, keep, {
          stillMadeBy,
          asked: edits,
          confirmAudience: widenConfirmed ? keys.get(task.id) : undefined,
        });
        merged.push(task.id);
      } catch (error) {
        // NOTE: the audience grew since the previews: the merge stops, the previews are read again
        // and the wider audience is asked about again before the rest goes on.
        if (
          error instanceof ApiError &&
          error.code === "audience_unconfirmed"
        ) {
          audienceChanged = true;
          break;
        }
        // NOTE: a merge with no readable answer may have committed: the task that went says, so a
        // merge that landed counts as merged (and gets its Undo) instead of as failed.
        const landed = isMergeRefusal(error)
          ? false
          : await mergeLanded(task.id, keep);
        if (landed) {
          merged.push(task.id);
          continue;
        }
        failed =
          landed === null
            ? { id: task.id, unknown: true, reason: "" }
            : {
                id: task.id,
                unknown: false,
                reason:
                  error instanceof MergeNotSentError &&
                  error.stop.why === "otherPerson"
                    ? t(
                        "task.bulkMerge.otherPerson",
                        "someone else signed in on this browser, so nothing more was sent",
                      )
                    : mergeFailureText(
                        t,
                        error,
                        t(
                          "task.mergeDialog.failed",
                          "Could not merge the task",
                        ),
                      ),
              };
        break;
      }
    }
    selection.drop(merged);
    void invalidate();
    if (merged.length > 0)
      mergeToast(
        t("task.bulkMerge.done", "{{count}} tasks merged into #{{target}}", {
          count: merged.length,
          target: keep,
        }),
        merged.map((sourceId) => ({ sourceId, targetId: keep })),
        stillMadeBy,
      );
    if (audienceChanged) {
      setGone((before) => [...before, ...merged]);
      setKeeper(keep);
      setPreviews(null);
      setWidenConfirmed(false);
      setRound((n) => n + 1);
      setRecheck(
        t(
          "task.bulkMerge.audienceChanged",
          "Who sees these tasks changed since the check, so the merge stopped. Read the merges again before confirming the rest.",
        ),
      );
      setRunning(false);
      return;
    }
    if (failed) {
      const failedId = failed.id;
      const tried = new Set([...merged, failedId]);
      setReport({
        merged,
        failed,
        notTried: others
          .filter((task) => !tried.has(task.id))
          .map((task) => task.id),
      });
      setRunning(false);
      return;
    }
    selection.clear();
    modal.close();
  };

  // NOTE: a merged task's own address leads to the task it went into with the notice and its Undo,
  // which is how a merge stays undoable once the toast is gone.
  const openMerged = (id: string) => {
    modal.close();
    openTask(id);
  };

  return (
    <Modal
      modal={modal}
      title={t("task.bulkMerge.title", "Merge {{count}} tasks", {
        count: tasks.length,
      })}
      description={t(
        "task.bulkMerge.description",
        "Choose the task that stays. The others are merged into it one at a time: their comments, files and subtasks go to it, and each one can be undone.",
      )}
      size="md"
      closeDisabled={running}
      holdBackWhileCloseDisabled
      footer={({ requestClose }) =>
        report ? (
          <div className="flex justify-end">
            <Button variant="secondary" onClick={requestClose}>
              <X className="h-4 w-4" aria-hidden="true" />
              {t("common.close", "Close")}
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="secondary"
              onClick={requestClose}
              disabled={running}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              onClick={() => void run()}
              loading={running}
              disabled={!keep || others.length === 0 || !ready}
            >
              <GitMerge className="h-4 w-4" aria-hidden="true" />
              {t("task.bulkMerge.confirm", "Merge into #{{number}}", {
                number: keep ?? "",
              })}
            </Button>
          </div>
        )
      }
    >
      {report ? (
        <div role="alert" className="flex flex-col gap-2 text-sm">
          {report.merged.length > 0 && (
            <p className="text-text-primary">
              {t(
                "task.bulkMerge.reportMerged",
                "Merged into #{{target}}: {{list}}.",
                { target: keep, list: numbers(report.merged) },
              )}
            </p>
          )}
          {report.failed?.unknown ? (
            <div className="flex flex-col gap-1.5">
              <p className="text-error">
                {t(
                  "task.bulkMerge.reportUnknown",
                  "It is not known whether #{{number}} was merged: the server did not confirm it, and the task could not be read to check. Open it to see.",
                  { number: report.failed.id },
                )}
              </p>
              <div>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => report.failed && openMerged(report.failed.id)}
                >
                  <ExternalLink className="h-4 w-4" aria-hidden="true" />
                  {t("task.bulkMerge.openMerged", "Open #{{number}}", {
                    number: report.failed.id,
                  })}
                </Button>
              </div>
            </div>
          ) : (
            report.failed && (
              <p className="text-error">
                {t(
                  "task.bulkMerge.reportFailed",
                  "#{{number}} was not merged: {{reason}}",
                  { number: report.failed.id, reason: report.failed.reason },
                )}
              </p>
            )
          )}
          {report.notTried.length > 0 && (
            <p className="text-text-secondary">
              {t(
                "task.bulkMerge.reportNotTried",
                "Not tried, still selected: {{list}}.",
                { list: numbers(report.notTried) },
              )}
            </p>
          )}
          {report.merged.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <p className="text-text-secondary">
                {t(
                  "task.bulkMerge.reportUndo",
                  "To undo one of them later, open it: it leads to #{{target}} with its Undo.",
                  { target: keep },
                )}
              </p>
              <ul className="flex flex-wrap gap-2">
                {report.merged.map((id) => (
                  <li key={id}>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => openMerged(id)}
                    >
                      <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      {t("task.bulkMerge.openMerged", "Open #{{number}}", {
                        number: id,
                      })}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <fieldset
            aria-labelledby={groupId}
            className="flex flex-col gap-1"
            disabled={running}
          >
            <legend id={groupId} className="mb-1 text-sm text-text-secondary">
              {t("task.bulkMerge.keeper", "The task that stays")}
            </legend>
            {tasks.map((task) => (
              <label
                key={task.id}
                className={cn(
                  "flex items-baseline gap-2 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-bg-hover",
                  {
                    "bg-bg-hover text-text-primary": task.id === keep,
                    "text-text-secondary": task.id !== keep,
                  },
                )}
              >
                <input
                  type="radio"
                  name={groupId}
                  value={task.id}
                  checked={task.id === keep}
                  onChange={() => {
                    ahead.current = null;
                    setKeeper(task.id);
                  }}
                  className="size-4 shrink-0 self-center accent-accent-solid"
                />
                <span className="shrink-0 text-xs text-text-muted tabular-nums">
                  {`#${task.id}`}
                </span>
                <span className="min-w-0 flex-1 truncate">{titleOf(task)}</span>
              </label>
            ))}
          </fieldset>
          {recheck && (
            <p role="status" className="text-sm text-text-primary">
              {recheck}
            </p>
          )}
          {holdKey !== "" ? (
            <div
              role="status"
              className="flex flex-col gap-1 text-sm text-text-primary"
            >
              {holds.map((hold) => (
                <p key={hold.taskId}>{mergeStopText(t, hold)}</p>
              ))}
            </div>
          ) : checked === null ? (
            <div role="status" className="flex flex-col gap-2">
              <span className="sr-only">
                {t("task.bulkMerge.checking", "Checking the merges…")}
              </span>
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : (
            <>
              {refused.length > 0 && (
                <div role="alert" className="flex flex-col gap-1 text-sm">
                  <p className="text-error">
                    {t(
                      "task.bulkMerge.refused",
                      "These cannot go into #{{target}}. Choose another task to stay, or stop selecting them:",
                      { target: keep },
                    )}
                  </p>
                  <ul className="flex flex-col gap-1 text-error">
                    {refused.map((item) => (
                      <li key={item.id}>{`#${item.id}: ${item.reason}`}</li>
                    ))}
                  </ul>
                </div>
              )}
              {endings.length > 0 && (
                <div className="flex flex-col gap-1 text-sm text-text-primary">
                  <p className="text-text-secondary">
                    {t("task.bulkMerge.ends", "What ends with the merge:")}
                  </p>
                  <ul className="flex list-disc flex-col gap-1 pl-5">
                    {endings.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                </div>
              )}
              {widening.length > 0 && (
                <div
                  role="note"
                  className="flex flex-col gap-2 rounded-md border border-border bg-warning-soft px-3 py-2 text-sm text-text-primary"
                >
                  <p className="flex items-start gap-2">
                    <ShieldAlert
                      aria-hidden="true"
                      className="mt-0.5 h-4 w-4 shrink-0 text-warning"
                    />
                    <span>
                      {t(
                        "task.bulkMerge.audience",
                        "More people see #{{target}} than {{list}}. After the merge, whoever sees #{{target}} reads their comments, files and description.",
                        {
                          target: keep,
                          list: numbers(widening.map((item) => item.id)),
                        },
                      )}
                    </span>
                  </p>
                  <label
                    htmlFor={confirmId}
                    className="flex items-center gap-2"
                  >
                    <input
                      id={confirmId}
                      type="checkbox"
                      checked={widenConfirmed}
                      disabled={running}
                      onChange={(e) => setWidenConfirmed(e.target.checked)}
                      className="size-4 shrink-0 accent-accent-solid"
                    />
                    {t(
                      "task.bulkMerge.audienceConfirm",
                      "I understand that more people will read them",
                    )}
                  </label>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
