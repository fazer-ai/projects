/// <reference lib="webworker" />

// NOTE: Web Push in the service worker (fazer-ai/projects#705, docs/notifications.md, "Web Push").
// The server writes the payload (`PushPayload` in src/api/features/notifications/push/push.service.ts)
// and this only shows it: the title, the body, the `tag` (the task's own for a notification about a
// task, the report's for news of a bug report, the notification's id for the rest, so what comes later
// on the same subject takes the place of the one on screen) and, on a click, the app: an open tab of
// this origin is focused and told which notification to open, which marks it read; a tab that does not
// acknowledge within `ackMs` (on the login page, still booting, signed out) is sent to the address
// instead, and with no tab a new window opens there.
//
// The function is self-contained on purpose: no import and nothing from the module around it, because
// the passthrough worker (src/api/lib/service-worker.ts) embeds its source, so push keeps working in
// dev and with PWA_SERVICE_WORKER=false. Keep it that way.
export const PUSH_OPEN_MESSAGE = "projects:push-open";

export function installPushHandlers(
  scope: ServiceWorkerGlobalScope,
  ackMs = 1500,
): void {
  // NOTE: PUSH_OPEN_MESSAGE, repeated: the function may not read the module around it.
  const OPEN_MESSAGE = "projects:push-open";
  const ICON = "/assets/pwa/icon-192.png";

  const text = (value: unknown, fallback: string): string =>
    typeof value === "string" && value.trim() !== "" ? value : fallback;

  // NOTE: an address of this origin only: a payload is the server's, but a path that names another
  // origin is read as the Inbox rather than followed.
  const sameOrigin = (value: unknown): URL => {
    const origin = scope.location.origin;
    try {
      const url = new URL(text(value, "/inbox"), origin);
      return url.origin === origin ? url : new URL("/inbox", origin);
    } catch {
      return new URL("/inbox", origin);
    }
  };

  scope.addEventListener("push", (event) => {
    let data: Record<string, unknown> = {};
    try {
      const parsed = event.data?.json();
      if (parsed && typeof parsed === "object") {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = {};
    }
    const tag = typeof data.tag === "string" && data.tag ? data.tag : undefined;
    const url = sameOrigin(data.url);
    const id = typeof data.event === "string" ? data.event : null;
    event.waitUntil(
      (async () => {
        // NOTE: a browser replaces a notification of the same tag in silence, right for one event
        // delivered twice and wrong for a later one (the news of one bug report share a tag). So a push
        // that takes the place of another asks for the alert again, unless its event was already shown
        // there: the notification carries the ones it stands for, since an older one may be retried
        // after a newer one. One with no events was shown by a worker from before them (fazer-ai/projects#1374).
        let news = false;
        let events: string[] = id ? [id] : [];
        if (tag && id) {
          try {
            const shown = await scope.registration.getNotifications({ tag });
            const before = shown.flatMap((each) => {
              const list = (each.data as { events?: unknown } | null)?.events;
              return Array.isArray(list) ? (list as string[]) : [];
            });
            news = shown.length > 0 && !before.includes(id);
            events = [...before.filter((each) => each !== id), id].slice(-20);
          } catch {
            news = false;
          }
        }
        await scope.registration.showNotification(
          text(data.title, "projects"),
          {
            body: text(data.body, ""),
            tag,
            // NOTE: not in TypeScript's NotificationOptions.
            ...(news ? { renotify: true } : {}),
            icon: ICON,
            data: {
              url: url.pathname + url.search + url.hash,
              notificationId:
                typeof data.notificationId === "string"
                  ? data.notificationId
                  : null,
              ...(id ? { events } : {}),
            },
          },
        );
      })(),
    );
  });

  scope.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const data = (event.notification.data ?? {}) as Record<string, unknown>;
    const target = sameOrigin(data.url);
    const notificationId =
      typeof data.notificationId === "string" ? data.notificationId : null;
    event.waitUntil(
      (async () => {
        const windows = await scope.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        const open = windows.find((client) => {
          try {
            return new URL(client.url).origin === scope.location.origin;
          } catch {
            return false;
          }
        });
        // NOTE: a page loaded for the click (a window opened cold, or a tab navigated because it did
        // not answer) has no PushOpener listening yet: the notification's id rides in the address,
        // and the app marks it read once signed in (Codex r4 on #758).
        const cold = new URL(target.href);
        if (notificationId && /^[0-9]{1,40}$/.test(notificationId)) {
          cold.searchParams.set("pushNotification", notificationId);
        }
        if (open) {
          await open.focus();
          // NOTE: the tab's PushOpener answers on the port when it takes the message; a tab with
          // none mounted would drop it silently and the click would lead nowhere (Codex r2 on #758).
          const acked = await new Promise<boolean>((resolve) => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => resolve(false), ackMs);
            channel.port1.onmessage = () => {
              clearTimeout(timer);
              resolve(true);
            };
            open.postMessage(
              {
                type: OPEN_MESSAGE,
                url: target.pathname + target.search + target.hash,
                notificationId,
              },
              [channel.port2],
            );
          });
          if (acked) return;
          const client = open as WindowClient & {
            navigate?: (url: string) => Promise<WindowClient | null>;
          };
          if (typeof client.navigate === "function") {
            try {
              await client.navigate(cold.href);
              return;
            } catch {
              // NOTE: a tab this worker does not control cannot be navigated: a new window instead.
            }
          }
        }
        await scope.clients.openWindow(cold.href);
      })(),
    );
  });
}
