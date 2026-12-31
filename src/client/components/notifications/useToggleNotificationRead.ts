import { useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "@/client/components/Toast";
import { useNotifications } from "@/client/contexts/NotificationsContext";
import {
  markNotificationsRead,
  markNotificationsUnread,
  type Notification,
  rowIds,
} from "@/client/lib/notifications";

// NOTE: fazer-ai/projects#1408. What the dot of a notification does, in the bell and in the Inbox: the
// state it is not in. The button is never disabled while the write goes, which would drop the keyboard
// focus; a second click on the same notification before the answer does nothing instead.
export function useToggleNotificationRead(): (
  notification: Notification,
) => void {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { invalidate } = useNotifications();
  const pending = useRef(new Set<string>());
  return useCallback(
    async (notification: Notification) => {
      const { id } = notification;
      if (pending.current.has(id)) return;
      pending.current.add(id);
      const ids = rowIds(notification);
      const unread = notification.readAt === null;
      try {
        await (unread
          ? markNotificationsRead({ ids })
          : markNotificationsUnread(ids));
        await invalidate();
      } catch {
        showToast(
          unread
            ? t("inbox.markFailed", "Could not mark the notifications as read")
            : t(
                "inbox.markUnreadFailed",
                "Could not mark the notification as unread",
              ),
          "error",
        );
      } finally {
        pending.current.delete(id);
      }
    },
    [invalidate, showToast, t],
  );
}
