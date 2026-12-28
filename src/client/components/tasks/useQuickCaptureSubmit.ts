import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { QuickCaptureSubmit } from "@/client/components/QuickCapture";
import { useToast } from "@/client/components/Toast";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import {
  peopleWithoutAccess,
  withoutAccessSentence,
} from "@/client/lib/noAccess";
import { isQueuedResult } from "@/client/lib/offlineQueue";
import { addDays, todayIn, zonedIso } from "@/client/lib/taskDates";
import { useOpenTask } from "@/client/lib/taskLinks";
import { createTask, newKey } from "@/client/lib/tasks";
import { errorMessage, formatPlainDate } from "@/client/lib/utils";

// What the quick capture does with its line: `POST /tasks` with the project it names (or none: the
// API puts a person's task in their own personal project), the date, the assignees and the
// repetition, all in one request, so a refused repetition leaves no task behind.
export function useQuickCaptureSubmit(): QuickCaptureSubmit {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { invalidate } = useTasksLive();
  const openTask = useOpenTask();
  // NOTE: `useOpenTask()`'s returned function closes over the CURRENT `useLocation()`, which is
  // what lets it stamp the right background behind `/t/:id`. The toast's `onClick` below is created
  // once, at submission time, and normally that snapshot is exactly what you want (the location the
  // task was captured from); but here the toast can survive a LATER navigation (`Layout` stays
  // mounted across routes, per docs/frontend-architecture.md), so a captured `openTask` from Today still points at
  // Today even after the user has moved on to Inbox, and clicking "Open" there reopened the panel
  // with the WRONG view behind it (round 22 review). A ref updated on every render (this component
  // re-renders on navigation, since `useOpenTask` itself calls `useLocation()`) lets `onClick` read
  // whichever `openTask` is current at CLICK time instead of the one this submission closed over.
  const openTaskRef = useRef(openTask);
  openTaskRef.current = openTask;
  // NOTE: round 38 review, team decision item 3: the key lives with the draft's own text, not with
  // HTTP status. A retry of the SAME draft (the form keeps the text and re-enables on failure, see
  // QuickCapture.tsx) reuses the SAME key -- a fresh one every call means a response lost to a
  // network drop after the server already committed the task looks, from here, identical to a
  // request that never reached the server at all, and retrying creates a genuine duplicate instead
  // of replaying the first response (round 16 review). Editing the text before retrying (a real,
  // different action) mints a fresh key, because the last recorded `actionId` no longer matches.
  // Nothing here ever clears the entry on failure: the next attempt's own comparison is what
  // decides, exactly like `TaskComments.tsx`'s comment draft/edit.
  const lastRef = useRef<{ key: string; actionId: string } | undefined>(
    undefined,
  );
  return useCallback(
    async (submission) => {
      const { title, projectId, date, timezone, recurrence } = submission;
      const actionId = JSON.stringify(submission);
      const last = lastRef.current;
      const key = last && last.actionId === actionId ? last.key : newKey();
      lastRef.current = { key, actionId };
      // NOTE: fazer-ai/projects#1075. A day alone goes as `YYYY-MM-DD`, which the API keeps as a
      // whole day; a day with a time is that instant on the person's wall clock.
      const moment = (day: string | null, time: string | null) =>
        day === null || time === null ? day : zonedIso(day, time, timezone);
      const startAt = moment(submission.startDate, submission.startTime);
      const dueAt = submission.dueInstant ?? moment(date, submission.time);
      try {
        const task = await createTask(
          {
            title,
            ...(startAt && { startAt }),
            ...(dueAt && { dueAt }),
            ...(projectId && { projectId }),
            ...(submission.assigneeIds.length > 0 && {
              assigneeIds: submission.assigneeIds,
            }),
            ...(submission.labelIds.length > 0 && {
              labelIds: submission.labelIds,
            }),
            ...(submission.description && {
              description: submission.description,
            }),
            ...(recurrence && { recurrence }),
            ...(submission.priority && { priority: submission.priority }),
          },
          key,
        );
        // NOTE: cleared on success, unlike a failure: a genuinely NEW capture of the exact same
        // line typed again afterward (a real, separate task, not a retry) must mint its own fresh
        // key rather than reusing this one and being folded into the ledger's replay of the
        // request that already created the first task.
        if (lastRef.current?.actionId === actionId) lastRef.current = undefined;
        // NOTE: fazer-ai/projects#434. Made with no connection: it waits on this device, and says so
        // instead of "created".
        if (isQueuedResult(task)) {
          showToast(
            t(
              "quickCapture.queued",
              "Task saved on this device. It is sent when the connection returns.",
            ),
            "info",
          );
          void invalidate();
          return;
        }
        const today = todayIn(timezone);
        const message =
          date === today
            ? t("quickCapture.createdToday", "Task created for today")
            : date === addDays(today, 1)
              ? t("quickCapture.createdTomorrow", "Task created for tomorrow")
              : date
                ? t("quickCapture.createdOn", "Task created for {{date}}", {
                    date: formatPlainDate(date, i18n.language),
                  })
                : projectId && submission.projectTitle
                  ? t("quickCapture.createdIn", "Task created in {{project}}", {
                      project: submission.projectTitle,
                    })
                  : t(
                      "quickCapture.createdPersonal",
                      "Task created in Personal",
                    );
        // NOTE: fazer-ai/projects#1126. The task is not on screen yet, so the toast says it here, and the
        // panel's notice once the task is opened.
        const left = peopleWithoutAccess(task);
        const told =
          left.length > 0
            ? `${message}. ${withoutAccessSentence(t, i18n.language, left, "task")}`
            : message;
        showToast(told, "success", {
          stack: true,
          action: {
            label: t("quickCapture.open", "Open"),
            onClick: () => openTaskRef.current(task.id),
          },
        });
        void invalidate();
      } catch (err) {
        showToast(
          errorMessage(
            t,
            err,
            t("quickCapture.failed", "Could not create the task"),
          ),
          "error",
        );
        throw err;
      }
    },
    [t, i18n, showToast, invalidate],
  );
}
