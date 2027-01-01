import type { TFunction } from "i18next";
import { ArrowLeft, GitMerge, SearchX, ShieldAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { EmptyState } from "@/client/components/EmptyState";
import { Input } from "@/client/components/Input";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import { useMergeToast } from "@/client/components/tasks/useMergeToast";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { useTypeahead } from "@/client/hooks/useLoadOnOpen";
import { useProjectTitle } from "@/client/hooks/useProjectTitle";
import { sameTaskId } from "@/client/lib/offlineQueue";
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
  fetchRecentTasks,
  isMergeRefusal,
  MergeNotSentError,
  type MergePreview,
  type MergeStop,
  mergeLanded,
  type SearchTask,
  searchTasksByText,
} from "@/client/lib/tasks";
import { cn, errorMessage } from "@/client/lib/utils";

const SEARCH_DEBOUNCE_MS = 200;
const SEARCH_LIMIT = 10;
const SEARCHABLE = /[\p{L}\p{N}]/u;

export interface MergeSource {
  id: string;
  title: string;
}

interface MergeTarget {
  id: string;
  title: string;
}

// NOTE: the fields a dry run says the target takes, by name: the dates filled as a group list their
// zone and kind of day too, which say nothing apart from the dates. A name this client does not know
// reads as a neutral word, never as itself.
function filledFieldNames(fields: readonly string[], t: TFunction): string[] {
  const names = new Set<string>();
  for (const field of fields) {
    switch (field) {
      case "priority":
        names.add(t("task.mergeDialog.field.priority", "priority"));
        break;
      case "startAt":
        names.add(t("task.mergeDialog.field.startAt", "start date"));
        break;
      case "dueAt":
        names.add(t("task.mergeDialog.field.dueAt", "due date"));
        break;
      case "allDay":
      case "timezone":
        break;
      default:
        names.add(t("task.mergeDialog.field.other", "another field"));
    }
  }
  return [...names];
}

// NOTE: fazer-ai/projects#1314. The sentences a merge's preview reads as, from the dry run's counts:
// what goes to the target, what ends on the task that goes, who would read it after, and the refusal
// the merge would get. A refusal is named by an exhaustive switch over the dry run's own list
// (docs/i18n.md), never echoed.
export function useMergePreviewText(): (preview: MergePreview) => {
  moves: string;
  changes: string[];
  ends: string[];
  audience: string | null;
  refusal: string | null;
} {
  const { t, i18n } = useTranslation();
  return (preview) => {
    const source = preview.source.id;
    const target = preview.target.id;
    const { moves, ends } = preview;
    const parts: string[] = [];
    let things = 0;
    const add = (count: number, text: string) => {
      if (count <= 0) return;
      parts.push(text);
      things += count;
    };
    add(
      moves.comments.count,
      t("task.mergeDialog.part.comments", "{{count}} comments", {
        count: moves.comments.count,
      }),
    );
    add(
      moves.attachments.count,
      t("task.mergeDialog.part.attachments", "{{count}} files", {
        count: moves.attachments.count,
      }),
    );
    add(
      moves.subtasks.count,
      t("task.mergeDialog.part.subtasks", "{{count}} subtasks", {
        count: moves.subtasks.count,
      }),
    );
    add(
      moves.linksRepointed.count,
      t("task.mergeDialog.part.links", "{{count}} links", {
        count: moves.linksRepointed.count,
      }),
    );
    add(
      moves.assigneesAdded.length,
      t("task.mergeDialog.part.assignees", "{{count}} assignees", {
        count: moves.assigneesAdded.length,
      }),
    );
    add(
      moves.labelsAdded.length,
      t("task.mergeDialog.part.labels", "{{count}} labels", {
        count: moves.labelsAdded.length,
      }),
    );
    add(
      moves.agentSessions,
      t("task.mergeDialog.part.sessions", "{{count}} agent sessions", {
        count: moves.agentSessions,
      }),
    );
    add(
      moves.reminders,
      t("task.mergeDialog.part.reminders", "{{count}} reminders", {
        count: moves.reminders,
      }),
    );
    const listOf = (items: string[]) =>
      new Intl.ListFormat(i18n.language, {
        style: "long",
        type: "conjunction",
      }).format(items);
    const list = listOf(parts);
    // NOTE: what the merge writes on the target besides what moves: the description appended, the
    // empty fields filled from the source, the links that go away and the followers added.
    const changes: string[] = [];
    if (moves.description)
      changes.push(
        t(
          "task.mergeDialog.changes.description",
          "The description of #{{source}} is added at the end of the description of #{{target}}.",
          { source, target },
        ),
      );
    const fields = filledFieldNames(moves.fieldsFilled, t);
    if (fields.length > 0)
      changes.push(
        t(
          "task.mergeDialog.changes.fields",
          "Empty fields of #{{target}} take the value of #{{source}}: {{fields}}.",
          { source, target, fields: listOf(fields) },
        ),
      );
    if (moves.linksDropped.count > 0)
      changes.push(
        t(
          "task.mergeDialog.changes.linksDropped",
          "{{count}} links of #{{source}} are removed: links between the two tasks, links #{{target}} already has, and the one that makes #{{source}} a subtask when #{{target}} is already a subtask of another task.",
          { source, target, count: moves.linksDropped.count },
        ),
      );
    if (moves.subscribersAdded > 0)
      changes.push(
        t(
          "task.mergeDialog.changes.subscribers",
          "{{count}} people who follow #{{source}} start following #{{target}}.",
          { source, target, count: moves.subscribersAdded },
        ),
      );
    const movesText =
      parts.length === 0
        ? t(
            "task.mergeDialog.movesNothing",
            "No comments, files or subtasks go to #{{target}}.",
            { target },
          )
        : t("task.mergeDialog.moves", "{{list}} go to #{{target}}.", {
            list,
            target,
            count: things,
          });
    const endTexts: string[] = [];
    if (ends.review)
      endTexts.push(
        t(
          "task.mergeDialog.ends.review",
          "The pending review of #{{source}} will be closed, and undoing the merge does not reopen it.",
          { source },
        ),
      );
    if (ends.recurrence)
      endTexts.push(
        t(
          "task.mergeDialog.ends.recurrence",
          "The recurrence of #{{source}} will be removed. Its past completions stay in its history.",
          { source },
        ),
      );
    if (ends.relativeReminders > 0)
      endTexts.push(
        t(
          "task.mergeDialog.ends.reminders",
          "{{count}} reminders relative to the dates of #{{source}} will be removed.",
          { count: ends.relativeReminders, source },
        ),
      );
    const audience = preview.widensAudience
      ? t(
          "task.mergeDialog.audience",
          "More people see #{{target}} than #{{source}}. After the merge, whoever sees #{{target}} reads the comments, files and description that come from #{{source}}.",
          { source, target },
        )
      : null;
    const refusal = ((): string | null => {
      const reason = preview.refusal;
      switch (reason) {
        case null:
          return null;
        case "privacy":
          return t(
            "task.mergeDialog.refusal.privacy",
            "Only the owner of the project of #{{source}} or an admin can merge it into a task more people see.",
            { source },
          );
        case "uploads_pending":
          return t(
            "task.mergeDialog.refusal.uploads",
            "A file is still being sent to #{{source}}. Wait for it to finish and try again.",
            { source },
          );
        case "cycle":
          return t(
            "task.mergeDialog.refusal.cycle",
            "The merge would make #{{target}} a subtask of itself, because one of the two tasks sits above the other among the subtasks.",
            { source, target },
          );
        default:
          reason satisfies never;
          return t(
            "task.mergeDialog.refusal.other",
            "This merge cannot be done.",
          );
      }
    })();
    return { moves: movesText, changes, ends: endTexts, audience, refusal };
  };
}

// NOTE: why this client did not send a merge or its preview (fazer-ai/projects#1341).
export function mergeStopText(t: TFunction, stop: MergeStop): string {
  switch (stop.why) {
    case "waiting":
      return t(
        "task.mergeDialog.waiting",
        "#{{number}} has changes made on this device that have not reached the server yet. The merge can go once they are sent.",
        { number: stop.taskId },
      );
    case "refused":
      return t(
        "task.mergeDialog.refusedEdit",
        "#{{number}} has a change that was not saved. Open the task and decide what to do with it before merging.",
        { number: stop.taskId },
      );
    case "editFailed":
      return t(
        "task.mergeDialog.editFailed",
        "A change to #{{number}} could not be saved, so the merge stopped. Check the task and start the merge again.",
        { number: stop.taskId },
      );
    case "queueUnreadable":
      return t(
        "task.mergeDialog.queueUnreadable",
        "The changes kept on this device could not be read, so nothing was sent. Reload the page and try again.",
      );
    case "otherPerson":
      return t(
        "task.mergeDialog.otherPerson",
        "Someone else signed in on this browser since this merge was checked, so nothing was sent. Choose the task again to check it as the person signed in now.",
      );
    case "serverBehind":
      return t(
        "task.mergeDialog.serverBehind",
        "The server is on a version that cannot say who would read the merged task, so nothing was sent. Try again in a few minutes.",
      );
  }
}

// NOTE: for both screens that merge: this client's own reasons, or the server's.
export function mergeFailureText(
  t: TFunction,
  error: unknown,
  fallback: string,
): string {
  return error instanceof MergeNotSentError
    ? mergeStopText(t, error.stop)
    : errorMessage(t, error, fallback);
}

// NOTE: fazer-ai/projects#1314. "Merge into…" of the task panel: a search for the task that stays,
// then the dry run's preview of what goes along and what ends, and the merge. The task that goes
// becomes a redirect: the panel follows it to the target (`useMergedRedirect`), and the toast's Undo
// brings it back.
export function MergeTaskDialog({
  modal,
  projectId,
}: {
  modal: ModalController<MergeSource>;
  // NOTE: the task's project now, which can change with the dialog open (fazer-ai/projects#1480).
  projectId: string;
}) {
  const { t } = useTranslation();
  const projectTitle = useProjectTitle();
  const { invalidate } = useTasksLive();
  const mergeToast = useMergeToast();
  const previewText = useMergePreviewText();
  const source = modal.payload;
  const [query, setQuery] = useState("");
  // NOTE: the last answer and the text it answers: kept on screen while the next text loads, so a
  // fast search changes the list once, when its answer lands (AGENTS.md, no skeleton for a quick
  // load). Picking a kept row is safe: the preview names the task picked before anything is written.
  const [results, setResults] = useState<{
    text: string;
    tasks: SearchTask[];
    failed: boolean;
  } | null>(null);
  const [target, setTarget] = useState<MergeTarget | null>(null);
  const [preview, setPreview] = useState<MergePreview | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [merging, setMerging] = useState(false);
  // NOTE: the person ticked that the merge shows the task to more people. Only then is the dry run's
  // `audienceKey` sent (`confirmAudience`), and every new preview clears it.
  const [widenConfirmed, setWidenConfirmed] = useState(false);
  // NOTE: said above a preview read again because the server refused the merge for an audience that
  // grew since the first one (409 `audience_unconfirmed`).
  const [recheck, setRecheck] = useState<string | null>(null);
  const session = useRef(0);
  const searchSeq = useRef(0);
  // NOTE: the person signed in when the preview was asked for, which the merge and its Undo hold to:
  // once someone else signs in on this browser, neither sends anything (`submittedBy`).
  const madeBy = useRef<(() => void) | null>(null);
  const asked = useRef<WritesAhead | undefined>(undefined);

  useOnModalOpen(modal, () => {
    session.current++;
    setQuery("");
    setResults(null);
    setTarget(null);
    setPreview(null);
    setFailure(null);
    setMerging(false);
    setWidenConfirmed(false);
    setRecheck(null);
  });

  const text = query.trim();
  const sourceId = source?.id;
  // NOTE: fazer-ai/projects#1347. With nothing typed the list is the project's latest tasks.
  const listable = text === "" || SEARCHABLE.test(text);
  useEffect(() => {
    const mine = ++searchSeq.current;
    if (!modal.isOpen || !listable || !sourceId) {
      setResults(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        (text === ""
          ? fetchRecentTasks(
              projectId,
              SEARCH_LIMIT,
              (id) => sameTaskId(id, sourceId),
              controller.signal,
            )
          : searchTasksByText(text, SEARCH_LIMIT)
        )
          .then((found) => {
            if (mine === searchSeq.current)
              setResults({ text, tasks: found, failed: false });
          })
          .catch(() => {
            if (mine === searchSeq.current)
              setResults({ text, tasks: [], failed: true });
          });
      },
      text === "" ? 0 : SEARCH_DEBOUNCE_MS,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, listable, modal.isOpen, sourceId, projectId]);
  const candidates = (results?.tasks ?? []).filter(
    (task) => task.id !== source?.id,
  );
  const typeahead = useTypeahead({
    active: modal.isOpen && listable,
    pending: listable && results?.text !== text,
    kept: candidates.length,
    showEmpty: true,
  });

  const holds = useMergeHolds(source && target ? [source.id, target.id] : []);
  const hold = merging ? undefined : holds[0];
  const holdKey = hold && `${hold.why}:${hold.taskId}`;

  const choose = (
    task: MergeTarget,
    again: string | null = null,
    ahead = source ? writesAhead([source.id, task.id]) : undefined,
  ) => {
    if (!source) return;
    asked.current = ahead;
    const mine = ++session.current;
    setTarget({ id: task.id, title: task.title });
    setPreview(null);
    setFailure(null);
    setWidenConfirmed(false);
    setRecheck(again);
    madeBy.current = submittedBy();
    previewTaskMerge(source.id, task.id, ahead).then(
      (answer) => {
        if (mine === session.current) setPreview(answer);
      },
      (error: unknown) => {
        if (mine !== session.current) return;
        setFailure(
          mergeFailureText(
            t,
            error,
            t("task.mergeDialog.previewFailed", "Could not check this merge"),
          ),
        );
      },
    );
  };

  // NOTE: fazer-ai/projects#1341. Once nothing holds the merge, the preview is read again: what was
  // shown, or refused, came before.
  const wasHeld = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the end of the hold reads it again.
  useEffect(() => {
    if (holdKey !== undefined) {
      wasHeld.current = true;
      return;
    }
    if (!wasHeld.current || merging) return;
    wasHeld.current = false;
    if (!modal.isOpen || !target) return;
    // NOTE: a sign-in empties the queue too, and ends the hold: this merge stays the one of whoever
    // chose it, and is not checked again for whoever came after.
    try {
      madeBy.current?.();
    } catch {
      session.current++;
      setPreview(null);
      setFailure(mergeStopText(t, { why: "otherPerson" }));
      return;
    }
    choose(target, null, asked.current);
  }, [holdKey, merging]);

  const back = () => {
    session.current++;
    setTarget(null);
    setPreview(null);
    setFailure(null);
    setRecheck(null);
  };

  const merge = async () => {
    if (!source || !target || !preview || merging) return;
    const mine = session.current;
    const stillMadeBy = madeBy.current ?? submittedBy();
    try {
      stillMadeBy();
    } catch {
      session.current++;
      setPreview(null);
      setFailure(mergeStopText(t, { why: "otherPerson" }));
      return;
    }
    setMerging(true);
    setFailure(null);
    asked.current = writesAhead([source.id, target.id]);
    const settled = () => {
      modal.close();
      mergeToast(
        t("task.mergeDialog.done", "#{{source}} merged into #{{target}}", {
          source: source.id,
          target: target.id,
        }),
        [{ sourceId: source.id, targetId: target.id }],
        stillMadeBy,
      );
      void invalidate();
    };
    try {
      await mergeTaskInto(source.id, target.id, {
        stillMadeBy,
        asked: asked.current,
        confirmAudience:
          widenConfirmed && preview.audienceKey !== null
            ? preview.audienceKey
            : undefined,
      });
    } catch (error) {
      // NOTE: the audience grew since the preview: it is read again and asked again.
      if (error instanceof ApiError && error.code === "audience_unconfirmed") {
        if (mine === session.current) {
          setMerging(false);
          choose(
            target,
            t(
              "task.mergeDialog.audienceChanged",
              "Who sees these tasks changed since the check. Read the merge again before confirming it.",
            ),
            asked.current,
          );
        }
        return;
      }
      // NOTE: a merge with no readable answer may have committed: the task that went says.
      const landed = isMergeRefusal(error)
        ? false
        : await mergeLanded(source.id, target.id);
      if (landed) {
        settled();
        return;
      }
      if (mine === session.current) {
        setMerging(false);
        setFailure(
          landed === null
            ? t(
                "task.mergeDialog.unconfirmed",
                "The server did not confirm the merge, and #{{number}} could not be read to check it. Open it to see whether it was merged.",
                { number: source.id },
              )
            : mergeFailureText(
                t,
                error,
                t("task.mergeDialog.failed", "Could not merge the task"),
              ),
        );
      }
      return;
    }
    settled();
  };

  // NOTE: a preview read before a write held now says nothing about the merge that would go.
  const words = preview && !hold ? previewText(preview) : null;
  const holdText = hold ? mergeStopText(t, hold) : null;

  return (
    <Modal
      modal={modal}
      title={
        source
          ? t("task.mergeDialog.title", "Merge #{{number}} into…", {
              number: source.id,
            })
          : t("task.mergeDialog.titleBare", "Merge into…")
      }
      description={preview?.source.title ?? source?.title}
      size="md"
      closeDisabled={merging}
      footer={({ requestClose }) =>
        target ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" onClick={back} disabled={merging}>
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              {t("task.mergeDialog.back", "Choose another task")}
            </Button>
            <Button
              onClick={() => void merge()}
              loading={merging}
              disabled={
                !preview ||
                words?.refusal !== null ||
                (preview.widensAudience && !widenConfirmed)
              }
            >
              <GitMerge className="h-4 w-4" aria-hidden="true" />
              {t("task.mergeDialog.confirm", "Merge into #{{number}}", {
                number: target.id,
              })}
            </Button>
          </div>
        ) : (
          <div className="flex justify-end">
            <Button variant="secondary" onClick={requestClose}>
              {t("common.cancel", "Cancel")}
            </Button>
          </div>
        )
      }
    >
      {target ? (
        <div className="flex flex-col gap-3 text-sm">
          <p className="text-text-secondary">
            {t(
              "task.mergeDialog.into",
              "#{{source}} goes into #{{target}} {{title}}, which keeps its own title, status and filled fields.",
              {
                source: source?.id,
                target: target.id,
                title: preview?.target.title ?? target.title,
              },
            )}
          </p>
          {recheck && (
            <p role="status" className="text-text-primary">
              {recheck}
            </p>
          )}
          {!preview && !failure && !holdText ? (
            <div role="status" className="flex flex-col gap-2">
              <span className="sr-only">
                {t("common.loading", "Loading...")}
              </span>
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : null}
          {words && (
            <div data-merge-preview className="flex flex-col gap-2">
              <p className="text-text-primary">{words.moves}</p>
              {words.changes.map((line) => (
                <p key={line} className="text-text-primary">
                  {line}
                </p>
              ))}
              {words.ends.map((line) => (
                <p key={line} className="text-text-primary">
                  {line}
                </p>
              ))}
              {words.audience && (
                <div
                  role="note"
                  className="flex items-start gap-2 rounded-md border border-border bg-warning-soft px-3 py-2 text-text-primary"
                >
                  <ShieldAlert
                    aria-hidden="true"
                    className="mt-0.5 h-4 w-4 shrink-0 text-warning"
                  />
                  <div className="flex flex-col gap-2">
                    <span>{words.audience}</span>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={widenConfirmed}
                        disabled={merging}
                        onChange={(e) => setWidenConfirmed(e.target.checked)}
                        className="size-4 shrink-0 accent-accent-solid"
                      />
                      {t(
                        "task.mergeDialog.audienceConfirm",
                        "I understand that more people will read it",
                      )}
                    </label>
                  </div>
                </div>
              )}
              {words.refusal && (
                <p role="alert" className="text-error">
                  {words.refusal}
                </p>
              )}
            </div>
          )}
          {/* NOTE: not an error of the merge: it waits for the writes, or for the person. */}
          {holdText && (
            <p role="status" className="text-text-primary">
              {holdText}
            </p>
          )}
          {failure && !holdText && (
            <p role="alert" className="text-error">
              {failure}
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <Input
            autoFocus
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t(
              "task.mergeDialog.search",
              "Search the task that stays",
            )}
            aria-label={t(
              "task.mergeDialog.search",
              "Search the task that stays",
            )}
          />
          {/* NOTE: once the loading rows were shown, the list keeps their height until the search
              closes, so a short or empty answer does not shrink the dialog under the person
              (useTypeahead's `held`, docs/modals.md). */}
          <div
            data-typeahead-held={typeahead.held || undefined}
            className={cn("flex flex-col", {
              "min-h-[min(24rem,50dvh)]": typeahead.held,
            })}
          >
            {!listable ||
            (text === "" && typeahead.state === "empty" && !results?.failed) ? (
              <p className="text-sm text-text-muted">
                {t(
                  "task.mergeDialog.hint",
                  "Type part of the title or the number of the task this one duplicates.",
                )}
              </p>
            ) : typeahead.state === "loading-shown" ? (
              <div role="status" className="flex flex-col gap-2">
                <span className="sr-only">
                  {t("common.loading", "Loading...")}
                </span>
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-5/6" />
                <Skeleton className="h-8 w-2/3" />
              </div>
            ) : !typeahead.visible ? null : typeahead.state === "empty" &&
              results?.failed ? (
              <p role="alert" className="text-sm text-error">
                {t(
                  "task.mergeDialog.searchFailed",
                  "Could not search the tasks",
                )}
              </p>
            ) : typeahead.state === "empty" ? (
              <EmptyState
                compact
                icon={SearchX}
                title={t("task.picker.empty", "Nothing found")}
              />
            ) : (
              <ul
                aria-label={t("task.mergeDialog.results", "Tasks found")}
                aria-busy={typeahead.state === "results-pending"}
                className="-mx-1 flex max-h-[min(24rem,50dvh)] flex-col overflow-y-auto"
              >
                {candidates.map((task) => (
                  <li key={task.id}>
                    <button
                      type="button"
                      onClick={() => choose(task)}
                      className="flex w-full items-baseline gap-2 rounded-md px-2 py-1.5 text-left text-sm text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary"
                    >
                      <span className="shrink-0 text-xs text-text-muted tabular-nums">
                        {`#${task.id}`}
                      </span>
                      <span className="min-w-0 flex-1 truncate">
                        {task.title}
                      </span>
                      {/* NOTE: the latest tasks all sit in this task's project; what a search finds
                          may sit in any. */}
                      {results?.text !== "" && (
                        <span className="max-w-40 shrink-0 truncate text-xs text-text-muted">
                          {projectTitle(task.project)}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
