import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/client/components/Toast";
import { nudgeTaskReview } from "@/client/lib/taskMutations";
import type { Task } from "@/client/lib/tasks";
import { errorMessage } from "@/client/lib/utils";

// "Cobrar" (fazer-ai/projects#259): whoever asked for a review has the approver told again, from
// the notification that says the request still waits (the task panel goes through its own `run`,
// like its other review writes), with its toast; it answers the task the API sent back. The API decides who may and how often (once a
// day, on the approver's calendar), and its refusal is what the toast says.
export function useNudgeReview() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  return useCallback(
    async (taskId: string, reviewId: string): Promise<Task | null> => {
      try {
        const task = await nudgeTaskReview(taskId, reviewId);
        showToast(t("review.nudged", "The approver was told again"), "success");
        return task;
      } catch (err) {
        showToast(
          errorMessage(
            t,
            err,
            t("review.nudgeFailed", "Could not tell the approver again"),
          ),
          "error",
        );
        return null;
      }
    },
    [showToast, t],
  );
}
