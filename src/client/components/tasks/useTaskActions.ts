import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/client/components/Toast";
import { useTaskListState } from "@/client/components/tasks/TaskListContext";
import { useMe } from "@/client/contexts/MeContext";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { personLabel, requesterPerson } from "@/client/lib/reviews";
import {
  calendarDateIn,
  numericDayMonth,
  occurrenceIdentity,
  postponeToTomorrow,
} from "@/client/lib/taskDates";
import { useOpenTask } from "@/client/lib/taskLinks";
import {
  approveTaskReview,
  changeDates as changeDatesIntent,
  completeOccurrence,
  completeWithStatus,
  patchFields,
  reopenTask,
  undoDates,
} from "@/client/lib/taskMutations";
import type { Task, TaskPatch, TaskReason } from "@/client/lib/tasks";
import { toastTask } from "@/client/lib/toastTitle";
import { errorMessage } from "@/client/lib/utils";

type Completion = Awaited<ReturnType<typeof completeOccurrence>>;

// The row's verbs. Each one calls into `taskMutations.ts` -- the single client-side path for every
// task write (round 31 review: this hook used to hold the completion key, the occurrence lock and
// the date baseline itself, each moved there one round earlier than the last, because a `TaskRow`
// and the same task's open `TaskPanelBody` each have their OWN `useTaskActions()` call and per-hook
// state could serialize a caller against ITSELF but never against the OTHER caller) -- and answers
// with a toast (with an undo where there is one), and asks every live view to reread. The shown
// list is always the last successful read (see `TaskBoard`): nothing here hides a row ahead of an
// answer, or keeps one on screen past it either, and nothing reconciles by guessing at server
// state. That earlier design (rounds 9-11, `hide`/`keep`) kept opening a new gap with every fix (a
// slow reread outliving its own action, a row stuck hidden forever, a stale search or pagination
// race, and finally a `kept` row for a completed/rolled task vanishing the instant its OWN reread
// landed, since that read is what "the next successful read" always meant). The row's own in-flight
// state (`completing`, in `TaskRow`) is what covers the write itself now.
export function useTaskActions() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { timezone } = useMe();
  const list = useTaskListState();
  const { invalidate } = useTasksLive();
  const openTask = useOpenTask();

  // NOTE: this is the toast's OWN Undo action (`task` here is the closure's pre-completion
  // snapshot, captured by `complete` below). It calls the SAME `reopenTask` a live "Reopen" click
  // does (`TaskPanelBody`'s own `toggleDone`), but the toast passes `undoCompletionId` -- the
  // `completionId` ITS OWN `complete` call answered with -- while a live click passes none (round 35
  // review, finding 2). The server checks that completion is still the last one to undo, so a stale
  // toast for a completion someone else already undid (or superseded with a later one) is refused
  // (422) instead of undoing whatever roll happens to be last now; the refusal lands in the catch
  // below with the server's own message, same as any other refused reopen.
  //
  // NOTE: both verbs resolve `true`/`false` rather than throwing: every caller already gets its own
  // toast from here, so a caller with nothing extra to react to (`onClick={() => void
  // actions.complete(task)}`) can still ignore the result. `TaskRow`'s `locked` guard is the one
  // caller that reads it, to lock the checkbox only once the write actually went through — the
  // write itself was already caught below, so treating it as `true` regardless of that would lock
  // a row that is still exactly as open (or closed) as before, with no live view due to reread it
  // (round 15 review).
  const reopen = useCallback(
    async (task: Task, undoCompletionId?: string) => {
      try {
        await reopenTask(task.id, undoCompletionId);
        void invalidate();
        return true;
      } catch (err) {
        showToast(
          errorMessage(t, err, t("task.actions.undoFailed", "Could not undo")),
          "error",
        );
        // NOTE: round 24 review (r39 review-loop) — a reopen can commit server-side even when its
        // own response is lost (a timeout, a dropped connection), the same ambiguity `complete`'s
        // catch already rereads for. Without this, a lost-response reopen left the row and every
        // counter reading the pre-reopen state, with `busy` cleared and another attempt already
        // allowed — inviting a second reopen against a task the server already reopened, exactly
        // the blind-retry shape round 38's team decision moved off of a retained key and onto a
        // reread instead.
        void invalidate();
        return false;
      }
    },
    [invalidate, showToast, t],
  );

  // NOTE: what follows a completion that was answered, whichever write made it: completing the
  // task, or approving its review, which is a completion by the same path (fazer-ai/projects#260,
  // Codex r10 on #262: the approval had a copy of this, without the guard on Undo). The toast, its
  // Undo and the reread of every live view are decided here and nowhere else; `words` is the only
  // thing a caller chooses.
  const completed = useCallback(
    (
      task: Task,
      result: Completion,
      words: { rolled: (date: string) => string; done: string },
    ) => {
      // NOTE: round 41 review, finding 2. For a RECURRING task, `completionId` absent means the
      // server could not identify a completion for the occurrence this response is actually about
      // (a stale `occurrence` mismatch with nothing recorded yet for what it named, see
      // `completionForOccurrence`; or a task with its dates cleared, which closes with no
      // completion recorded) -- offering Undo there would send `reopenTask` with no
      // `undoCompletionId`, which undoes whichever roll happens to be last FOR THE TASK, not
      // necessarily the one this response is even about. A PLAIN (non-recurring) task has no
      // completion row to bind to by design (there is no "which roll" to disambiguate, only
      // `doneAt` itself), so it keeps offering the unrestricted Undo exactly as before this
      // finding.
      const undo =
        result.completionId || !task.recurrence
          ? {
              label: t("common.undo", "Undo"),
              onClick: () => void reopen(task, result.completionId),
            }
          : undefined;
      if (result.rolled) {
        const next = numericDayMonth(
          calendarDateIn(result.rolled.nextDueAt, result.task.timezone),
          i18n.language,
        );
        showToast(words.rolled(next), "success", {
          stack: true,
          action: undo,
        });
      } else if (
        task.recurrence &&
        !result.completionId &&
        result.task.doneAt === null
      ) {
        // NOTE: round 46 review. The occurrence guard (docs/recurrence.md, `occurrence`) answers
        // this same shape -- `rolled: null`, no `completionId`, the task still open -- when the
        // occurrence this request named no longer matches the task's current one and nothing got
        // recorded for it. That is not success: showing "Task completed" (and offering an Undo with
        // no completion to bind to) told the user their click was recorded when it wasn't. There is
        // nothing to undo here, so `undo` (bound above to `result.completionId || !task.recurrence`)
        // is correctly never offered for this branch either.
        showToast(
          t("task.actions.occurrenceChanged", "The task changed."),
          "info",
          {
            description: t(
              "task.actions.occurrenceChangedHint",
              "Complete it again to record it.",
            ),
          },
        );
      } else {
        showToast(words.done, "success", { stack: true, action: undo });
      }
      void invalidate();
    },
    [reopen, invalidate, showToast, t, i18n.language],
  );

  // NOTE: and what follows one that failed. No key survives the failure (round 38 review, team
  // decision item 2: `taskMutations` mints a fresh one on every attempt), so a completion that
  // actually committed server-side despite a lost response is only visible through a reread --
  // this rereads every registered view (the list this row is in, and the task's own panel if it is
  // open) before the user can act again, showing the real, possibly-already-rolled state instead
  // of a stale one that invites a blind retry.
  const notCompleted = useCallback(
    (err: unknown, fallback: string) => {
      showToast(errorMessage(t, err, fallback), "error");
      void invalidate();
    },
    [invalidate, showToast, t],
  );

  // NOTE: returns whether the write itself actually succeeded (like `save()` in TaskPanelBody),
  // rather than resolving unconditionally: every failure here is caught and turned into a toast, so
  // a caller awaiting this with no signal of its own could not tell a completed task from a rejected
  // one (round 15 review, both TaskRow and the panel's own Complete button).
  const complete = useCallback(
    async (task: Task): Promise<boolean> => {
      try {
        const result = await completeOccurrence(
          task.id,
          task.updatedAt,
          occurrenceIdentity(task),
        );
        completed(task, result, {
          rolled: (date) =>
            t("task.actions.rolled", "Completed {{task}}. Next: {{date}}", {
              date,
              task: toastTask(task),
            }),
          done: t("task.actions.completed", "Completed {{task}}", {
            task: toastTask(task),
          }),
        });
        return true;
      } catch (err) {
        notCompleted(
          err,
          t("task.actions.completeFailed", "Could not complete the task"),
        );
        return false;
      }
    },
    [completed, notCompleted, t],
  );

  // NOTE: approving the review request `reviewId` of `task`. With `complete` it completes the task:
  // the same verb as `complete` with another write and other words. With `return`
  // (fazer-ai/projects#336) the task stays open, back with whoever asked, so there is no completion
  // to undo and nothing rolled: the toast says whom it went back to, and the views read again. The
  // request named is the one on screen, which the API checks (`reviewId`).
  const approve = useCallback(
    async (task: Task, reviewId: string): Promise<boolean> => {
      try {
        const result = await approveTaskReview(task.id, reviewId);
        if (result.effect === "return") {
          showToast(
            task.review
              ? t(
                  "review.approvedReturned",
                  "Approved and returned to {{person}}",
                  {
                    person: personLabel(requesterPerson(task.review)),
                  },
                )
              : t("review.approvedReturnedPlain", "Approved and returned"),
            "success",
          );
          void invalidate();
          return true;
        }
        completed(task, result, {
          rolled: (date) =>
            t("review.approvedRolled", "Approved {{task}}. Next: {{date}}", {
              date,
              task: toastTask(task),
            }),
          done: t("review.approved", "Approved and completed {{task}}", {
            task: toastTask(task),
          }),
        });
        return true;
      } catch (err) {
        notCompleted(err, t("review.approveFailed", "Could not approve"));
        return false;
      }
    },
    [completed, invalidate, notCompleted, showToast, t],
  );

  // NOTE: fazer-ai/projects#272 and #378. Moving an open task into a DONE status completes it (or
  // rolls a recurring one) on the server exactly like `/complete` (docs/recurrence.md), so it is a
  // completion here too: bound to the occurrence on screen and followed by the checkbox's own
  // toast, Undo and reread (`completed`). It answers the task the server answered and throws when
  // the write fails, so each caller says a failure its own way: the panel's status field below,
  // and the board's drop into a DONE column, which also puts the card back.
  // NOTE: Codex r1 on #382. `onAnswered` runs before `completed` starts the reread: a caller that
  // merges the answer into a read of its own (the panel) would otherwise supersede that reread, and
  // what changed elsewhere (a title) stayed old until some later round.
  const completeIntoStatus = useCallback(
    async (
      task: Task,
      statusId: string,
      onAnswered?: (task: Task) => void,
      occurrence: string | null = occurrenceIdentity(task),
    ): Promise<Task> => {
      const result = await completeWithStatus(
        task.id,
        statusId,
        occurrence,
        task.updatedAt,
      );
      onAnswered?.(result.task);
      completed(task, result, {
        rolled: (date) =>
          t("task.actions.rolled", "Completed {{task}}. Next: {{date}}", {
            date,
            task: toastTask(task),
          }),
        done: t("task.actions.completed", "Completed {{task}}", {
          task: toastTask(task),
        }),
      });
      return result.task;
    },
    [completed, t],
  );

  // NOTE: any other status change, as a plain PATCH that throws on failure. Codex r1 on #377: a DONE
  // target is still bound to the occurrence on screen; the task shows as done here, but if it was
  // reopened elsewhere onto a new date the server must refuse to complete that one unseen, as it
  // does for the checkbox. The panel's field and the board's drop (fazer-ai/projects#378) both write
  // a status this way.
  const patchStatus = useCallback(
    (
      task: Task,
      status: { id: string; category: string },
      occurrence: string | null = occurrenceIdentity(task),
    ): Promise<Task> =>
      patchFields(
        task.id,
        status.category === "DONE"
          ? { statusId: status.id, occurrence }
          : { statusId: status.id },
        undefined,
        task.updatedAt,
      ),
    [],
  );

  // NOTE: fazer-ai/projects#272. The task panel's status field. A move into DONE is the completion
  // above, with the field's own failure wording and the reread after a failure (`notCompleted`).
  // Every other change (between open statuses, out of DONE, from one DONE status to another) is an
  // ordinary field PATCH, reread after a failure as well, since leaving DONE reopens. `onAnswered`
  // hands the caller the task the server answered, which the panel merges at once rather than
  // waiting for the reread.
  const changeStatus = useCallback(
    async (
      task: Task,
      status: { id: string; category: string },
      onAnswered?: (task: Task) => void,
      // NOTE: fazer-ai/projects#1366. For a caller that says the failure in its own place: no toast.
      onFailed?: (error: unknown) => void,
      // NOTE: the one the status was picked on, for a retry: the task may be on its next date by then,
      // and completing that one would record what nobody did.
      occurrence?: string | null,
    ): Promise<boolean> => {
      const failed = t(
        "task.actions.updateFailed",
        "Could not update the task",
      );
      if (task.doneAt === null && status.category === "DONE") {
        try {
          await completeIntoStatus(task, status.id, onAnswered, occurrence);
          return true;
        } catch (err) {
          if (onFailed) {
            onFailed(err);
            void invalidate();
          } else notCompleted(err, failed);
          return false;
        }
      }
      try {
        const answered = await patchStatus(task, status, occurrence);
        // NOTE: Codex r1 on #377. Awaited apart from `onAnswered`: an optional call skips evaluating
        // its arguments, so `onAnswered?.(await write())` wrote nothing for a caller with none.
        onAnswered?.(answered);
        void invalidate();
        return true;
      } catch (err) {
        if (onFailed) onFailed(err);
        else showToast(errorMessage(t, err, failed), "error");
        void invalidate();
        return false;
      }
    },
    [completeIntoStatus, patchStatus, notCompleted, invalidate, showToast, t],
  );

  // NOTE: a date change that takes the task out of the view it is in (a date past the week in Upcoming,
  // Today postponing it): the list's next successful reread is what actually moves it out (or shows
  // its new date, if it stays). Undo writes the old value back the same way. The queue ordering, the
  // undo baseline reconciliation and the fusion of two identical picks all live in
  // `taskMutations.changeDates` now; this hook only turns its result into a toast.
  const changeDatesAction = useCallback(
    async (task: Task, patch: TaskPatch, message: string) => {
      try {
        const { before } = await changeDatesIntent(task, patch);
        showToast(message, "success", {
          stack: true,
          action: {
            label: t("common.undo", "Undo"),
            onClick: () =>
              void (async () => {
                try {
                  await undoDates(task.id, before);
                  void invalidate();
                } catch (err) {
                  showToast(
                    errorMessage(
                      t,
                      err,
                      t("task.actions.undoFailed", "Could not undo"),
                    ),
                    "error",
                  );
                }
              })(),
          },
        });
        void invalidate();
      } catch (err) {
        showToast(
          errorMessage(
            t,
            err,
            t("task.actions.updateFailed", "Could not update the task"),
          ),
          "error",
        );
      }
    },
    [invalidate, showToast, t],
  );

  const postpone = useCallback(
    (task: Task, reason?: TaskReason) =>
      changeDatesAction(
        task,
        postponeToTomorrow(task, timezone, undefined, reason),
        t("task.actions.postponed", "Postponed {{task}} to tomorrow", {
          task: toastTask(task),
        }),
      ),
    [changeDatesAction, timezone, t],
  );

  const setDueDate = useCallback(
    (task: Task, dueAt: string, label: string) =>
      changeDatesAction(
        task,
        { dueAt },
        t("task.actions.dated", "{{task}} due {{day}}", {
          day: label,
          task: toastTask(task),
        }),
      ),
    [changeDatesAction, t],
  );

  const open = useCallback((task: Task) => openTask(task.id), [openTask]);

  return {
    complete,
    completeIntoStatus,
    patchStatus,
    changeStatus,
    approve,
    reopen,
    postpone,
    setDueDate,
    move: list.openMove,
    open,
  };
}
