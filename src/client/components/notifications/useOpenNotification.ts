import { useCallback } from "react";
import { useNavigate } from "react-router";
import { useNotifications } from "@/client/contexts/NotificationsContext";
import {
  markNotificationsRead,
  type Notification,
  rowIds,
} from "@/client/lib/notifications";
import { useOpenTask, useTaskNavigation } from "@/client/lib/taskLinks";

// NOTE: Opening a notification marks it read and goes where it points: the task panel over the current
// view, or the project page. The mark goes with the navigation, inside the unsaved-changes gate: with a
// draft open, "Keep editing" leaves the notification unread, since it was not opened (fazer-ai/projects
// #405; it was sent before the gate asked). It is not awaited, so the panel does not wait on it; a
// failed mark leaves the item unread, which the next reread shows.
//
// NOTE: fazer-ai/projects#340. The server's `path` carries the place inside the task or the project
// (`#c-<id>`, `#descricao`, `#revisao`), and the panel or the page opens there; the client follows it
// and decides nothing about it. A row of several (fazer-ai/projects#1350) carries its own in `group`, and
// is read whole.
export function useOpenNotification(): (notification: Notification) => void {
  const openTask = useOpenTask();
  const gate = useTaskNavigation();
  const navigate = useNavigate();
  const { invalidate } = useNotifications();
  return useCallback(
    (notification: Notification) => {
      const markRead = () => {
        // NOTE: fazer-ai/projects#1408. Sent for a row that looks read too: its dot, or another tab, may have
        // just marked it unread, and the list was not reread yet.
        void markNotificationsRead({ ids: rowIds(notification) })
          .then(invalidate)
          .catch(() => undefined);
      };
      const target = notification.group?.path ?? notification.path;
      if (notification.entityType === "TASK" && notification.task) {
        const fragment = target?.split("#")[1];
        openTask(notification.task.id, fragment || undefined, markRead);
      } else if (target) {
        const path = target;
        const go = () => {
          markRead();
          navigate(path);
        };
        // NOTE: through the same gate as a task, so a draft in an open panel or project thread is
        // asked about before the page changes under it (Codex r3 on #356).
        if (gate) gate.guardNavigation(go);
        else go();
      } else {
        markRead();
      }
    },
    [gate, invalidate, navigate, openTask],
  );
}
