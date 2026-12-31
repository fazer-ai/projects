import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "@/client/contexts/AuthContext";
import { useLiveSignal } from "@/client/contexts/TasksLiveContext";
import {
  claimNotification,
  markBrowserNotificationsUnsupported,
  useBrowserNotificationPrefs,
  useBrowserNotificationsActive,
} from "@/client/lib/browserNotifications";
import {
  fetchNotifications,
  fetchPreferences,
  type Notification,
  notificationVerb,
  withGroup,
} from "@/client/lib/notifications";
import { pageOrganizationSlug } from "@/client/lib/pageOrganization";
import { pushCarriesThisBrowser } from "@/client/lib/push";
import { taskNotificationTag } from "@/shared/notifications";
import { useOpenNotification } from "./useOpenNotification";

export const CHECK_PAGE_SIZE = 50;
// NOTE: How much of one announcement is looked up: a batch bigger than this many pages is raised from
// its newest end and the rest stays in the Inbox.
export const CHECK_MAX_PAGES = 10;

// NOTE: OS notifications for the Inbox while the tab is in the background (fazer-ai/projects#186).
// The server says which web notifications a commit created (`notifications.changed` with `created`,
// sent after the commit), and the tab raises exactly those, so nothing that was already there, and
// nothing a later commit of a smaller id would hide, is decided on the client (Codex r2 and r3 on
// #189). It raises one only if the tab was hidden when the announcement arrived and still is when it
// shows it, and only for an enabled kind. A tab that changed in the meantime (turned off, signed out,
// brought to the front) raises nothing. The app's socket reconnects while the tab is hidden whether
// this is on or not (fazer-ai/projects#610); what is created while a tab has no socket at all reaches
// the bell and the Inbox, not the OS. Renders nothing.
// NOTE: fazer-ai/projects#705. The events Web Push carries to this browser: where it receives push,
// the push is the OS notification of every event the person keeps on push, and raising the tab's too
// would show it twice. An event kept on the tab and not on push gets no PUSH row, so it stays here
// (Codex r16 on #758). Preferences that fail to load read as none on push: a duplicate is better than
// no notification.
async function kindsOnPush(): Promise<ReadonlySet<string>> {
  if (!(await pushCarriesThisBrowser())) return new Set();
  try {
    const { channels } = await fetchPreferences();
    return new Set(
      Object.entries(channels)
        .filter(([, channel]) => channel.push)
        .map(([kind]) => kind),
    );
  } catch {
    return new Set();
  }
}

export function BrowserNotifier() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const prefs = useBrowserNotificationPrefs(userId);
  const active = useBrowserNotificationsActive(userId);
  const open = useOpenNotification();

  const generation = useRef(0);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef({ active, prefs, open, t });
  latest.current = { active, prefs, open, t };

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on every change of `active` on purpose; the bump is what invalidates a check from the previous state
  useEffect(() => {
    generation.current++;
    return () => {
      generation.current++;
    };
  }, [active]);

  const show = useCallback((item: Notification) => {
    const { t } = latest.current;
    const actor = item.actor
      ? item.actor.name?.trim() || `@${item.actor.handle}`
      : null;
    const what = notificationVerb(item, t);
    const title =
      item.task?.title ?? item.project?.title ?? t("inbox.title", "Inbox");
    const body = actor ? `${actor} ${what}` : what;
    let os: globalThis.Notification;
    try {
      // NOTE: fazer-ai/projects#1350. A task's notifications replace each other, as its pushes do, and
      // `renotify` (not in TypeScript's NotificationOptions) alerts for the new one.
      const options = item.task
        ? {
            tag: taskNotificationTag(pageOrganizationSlug(), item.task.id),
            renotify: true,
          }
        : { tag: item.id };
      os = new window.Notification(title, { body, ...options });
    } catch {
      // NOTE: a browser that lists the API but only delivers through a service worker (Chrome on
      // Android throws here): Settings shows it unsupported from now on.
      markBrowserNotificationsUnsupported();
      return;
    }
    // NOTE: the navigation callback read when it is clicked, not when it was shown: it carries the
    // view the task opens over (Codex r4 on #189).
    os.onclick = () => {
      window.focus();
      void withGroup(item).then((row) => latest.current.open(row));
      os.close();
    };
  }, []);

  // NOTE: the announced ids themselves, newest first, a page of them per request: an offset over
  // the unread list skips what another tab or device reads in between (Codex r5 on #189). What is
  // not unread any more does not come back, and is not raised.
  const lookUp = useCallback(async (ids: ReadonlySet<string>) => {
    const newestFirst = [...ids].sort((a, b) =>
      BigInt(a) < BigInt(b) ? 1 : -1,
    );
    const found: Notification[] = [];
    for (let page = 0; page < CHECK_MAX_PAGES; page++) {
      const chunk = newestFirst.slice(
        page * CHECK_PAGE_SIZE,
        (page + 1) * CHECK_PAGE_SIZE,
      );
      if (chunk.length === 0) break;
      const { data } = await fetchNotifications({
        unread: true,
        ids: chunk,
        limit: chunk.length,
      });
      found.push(...data.filter((item) => ids.has(item.id)));
    }
    return found;
  }, []);

  const announce = useCallback(
    (created: readonly string[]) => {
      const run = generation.current;
      const current = () =>
        generation.current === run &&
        latest.current.active &&
        document.visibilityState === "hidden";
      if (!current() || created.length === 0) return;
      chain.current = chain.current
        .then(async () => {
          if (!current()) return;
          const onPush = await kindsOnPush();
          const found = await lookUp(new Set(created));
          const ordered = [...found].sort((a, b) =>
            BigInt(a.id) < BigInt(b.id) ? -1 : 1,
          );
          for (const item of ordered) {
            const wanted = () =>
              current() &&
              !onPush.has(item.kind) &&
              (latest.current.prefs.kinds as string[]).includes(item.kind);
            if (!wanted()) continue;
            if (!(await claimNotification(item.id, wanted))) continue;
            show(item);
          }
        })
        .catch(() => undefined);
    },
    [lookUp, show],
  );

  // NOTE: hidden when the announcement ARRIVES, read synchronously here: a tab that was in front
  // when its Inbox changed already showed it on the bell.
  useLiveSignal((signal) => {
    if (signal.type === "notifications.changed" && signal.created) {
      announce(signal.created);
    }
  });

  return null;
}
