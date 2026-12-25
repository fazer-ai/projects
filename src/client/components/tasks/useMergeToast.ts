import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/client/components/Toast";
import { noteMergeUndone } from "@/client/components/tasks/MergedNotice";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { submittedBy } from "@/client/lib/taskMutations";
import { isMergeRefusal, unmergeLanded, unmergeTask } from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";

export interface DoneMerge {
  sourceId: string;
  targetId: string;
}

// NOTE: fazer-ai/projects#1314. The toast after a merge, with its Undo: every merge of that action
// undone in the reverse order it was made, each naming the target it went into (so the server
// refuses one whose last merge went elsewhere since, `undo_stale`). An undo refused midway stops
// there and says which task it could not bring back; the ones already undone stay undone.
export function useMergeToast(): (
  message: string,
  merges: readonly DoneMerge[],
  // NOTE: who made the merges, captured when their preview was asked for: the Undo sends nothing once
  // someone else is signed in. Without it, the person signed in when the toast is shown.
  madeBy?: () => void,
) => void {
  const { t, i18n } = useTranslation();
  const language = i18n.language;
  const { showToast } = useToast();
  const { invalidate } = useTasksLive();
  return useCallback(
    (message, merges, madeBy) => {
      const stillMadeBy = madeBy ?? submittedBy();
      const listOf = (items: string[]) =>
        new Intl.ListFormat(language, { type: "conjunction" }).format(items);
      const undo = async () => {
        // NOTE: every undo is sent only while the person who made the merges is still the one
        // signed in (another tab's sign-in included), as the row writes are (`submittedBy`,
        // taskMutations.ts), the first one too: a toast left on screen after a switch of account
        // undoes nothing as the other person.
        const order = [...merges].reverse();
        const stillMerged = (from: number) =>
          t("task.mergeDialog.stillMerged", "Still merged: {{list}}.", {
            list: listOf(order.slice(from).map((m) => `#${m.sourceId}`)),
          });
        for (const [index, merge] of order.entries()) {
          try {
            stillMadeBy();
          } catch {
            void invalidate();
            showToast(
              t(
                "task.mergeDialog.undoOtherPerson",
                "Undo stopped: someone else signed in on this browser.",
              ),
              "error",
              { description: stillMerged(index) },
            );
            return;
          }
          try {
            await unmergeTask(merge.sourceId, merge.targetId);
          } catch (error) {
            // NOTE: an undo whose answer was lost may have committed, and another Undo (the notice
            // on the task) may have brought the task back already, which the server refuses as
            // `not_merged`: the task itself says, read fresh. Unknown is told apart from a refusal:
            // a refusal the read cannot confirm keeps the server's reason.
            const back = await unmergeLanded(merge.sourceId, merge.targetId);
            if (back) {
              noteMergeUndone(merge.sourceId, merge.targetId);
              continue;
            }
            void invalidate();
            const rest =
              index + 1 < order.length ? stillMerged(index + 1) : null;
            if (back === null && !isMergeRefusal(error)) {
              const check = t(
                "task.mergeDialog.undoUnknownHint",
                "Open it to check.",
              );
              showToast(
                t(
                  "task.mergeDialog.undoUnknown",
                  "It is not known whether #{{number}} came back: the server did not confirm it.",
                  { number: merge.sourceId },
                ),
                "error",
                { description: rest ? `${check} ${rest}` : check },
              );
              return;
            }
            // NOTE: the task named apart from the reason, which is the server's own sentence and
            // names no task, and the merges this undo did not reach, which still stand.
            const reason = errorMessage(
              t,
              error,
              t("task.mergeDialog.undoFailedReason", "Could not undo"),
            );
            showToast(
              t(
                "task.mergeDialog.undoFailedOne",
                "#{{number}} was not brought back.",
                { number: merge.sourceId },
              ),
              "error",
              {
                description:
                  index + 1 < order.length
                    ? `${reason.replace(/\.?$/, ".")} ${stillMerged(index)}`
                    : reason,
              },
            );
            return;
          }
          noteMergeUndone(merge.sourceId, merge.targetId);
        }
        void invalidate();
        showToast(
          t("task.mergeDialog.undone", "Merge undone", {
            count: merges.length,
          }),
          "success",
        );
      };
      showToast(message, "success", {
        stack: true,
        action: {
          label: t("common.undo", "Undo"),
          onClick: () => void undo(),
        },
      });
    },
    [invalidate, showToast, t, language],
  );
}
