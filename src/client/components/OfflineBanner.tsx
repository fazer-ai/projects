import { WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  openQueuedWrites,
  QueuedWritesDialog,
} from "@/client/components/offline/QueuedWrites";
import { useMe } from "@/client/contexts/MeContext";
import { useNow } from "@/client/hooks/useNow";
import { useOffline } from "@/client/lib/connectivity";
import { eventTimeLabel } from "@/client/lib/eventTime";
import { useOfflineDataSince } from "@/client/lib/offlineCache";
import { useQueuedWrites } from "@/client/lib/offlineQueue";

// NOTE: The installed app opens with no network (the service worker serves the shell, see
// docs/pwa.md), so the page has to say that some changes fail while others wait (fazer-ai/projects#1559). It names the condition and stays out of
// the way: no action to take, it leaves on its own when the connection comes back.
export function OfflineBanner() {
  const { t } = useTranslation();
  const offline = useOffline();
  const savedAt = useOfflineDataSince();
  const writes = useQueuedWrites();
  const waiting = writes.filter((write) => write.state === "pending").length;
  const failed = writes.length - waiting;

  return (
    <div role="status" aria-live="polite">
      <QueuedWritesDialog />
      {!offline && (waiting > 0 || failed > 0) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-bg-tertiary px-4 py-1.5 text-xs text-text-primary md:px-6">
          {waiting > 0 && (
            <span>
              {t(
                "offline.queue.sending",
                "Sending {{count}} changes made offline…",
                {
                  count: waiting,
                },
              )}
            </span>
          )}
          {failed > 0 && <NotSaved count={failed} />}
        </div>
      )}
      {offline && (
        <div className="flex items-start gap-2 border-b border-border bg-warning-soft px-4 py-1.5 text-xs text-text-primary md:px-6">
          {/* NOTE: a box one line of text tall, so the icon stays on the first line when the text
              wraps (fazer-ai/projects#1417). */}
          <span className="flex h-lh shrink-0 items-center text-warning">
            <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
          {/* NOTE: each text goes on a line of its own when they do not fit beside each other, instead
              of all of them sharing the width of a phone as narrow columns. */}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <span>
              {t(
                "pwa.offline.banner",
                "No connection. Some changes can't be saved until it comes back.",
              )}
            </span>
            {savedAt !== null && <SavedAt at={savedAt} />}
            {waiting > 0 && (
              <span className="text-text-secondary">
                {t(
                  "offline.queue.waitingCount",
                  "{{count}} changes waiting to sync.",
                  {
                    count: waiting,
                  },
                )}
              </span>
            )}
            {failed > 0 && <NotSaved count={failed} />}
          </div>
        </div>
      )}
    </div>
  );
}

// NOTE: fazer-ai/projects#434. Changes made offline that the server refused, one tap from the
// dialog that shows them.
function NotSaved({ count }: { count: number }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={openQueuedWrites}
      className="text-left font-medium text-error underline"
    >
      {t("offline.queue.notSavedCount", "{{count}} changes not saved: review", {
        count,
      })}
    </button>
  );
}

// NOTE: fazer-ai/projects#433. What is on screen came from the copy kept for offline reading: how
// old the oldest of it is.
function SavedAt({ at }: { at: number }) {
  const { t, i18n } = useTranslation();
  const { timezone } = useMe();
  const now = useNow();
  return (
    <span className="text-text-secondary">
      {t("pwa.offline.savedAt", "Showing data saved {{when}}.", {
        when: eventTimeLabel(
          new Date(at).toISOString(),
          i18n.language,
          timezone,
          now,
        ),
      })}
    </span>
  );
}
