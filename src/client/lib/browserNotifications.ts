import { useCallback, useEffect, useState } from "react";
import {
  NOTIFICATION_EVENT_KINDS,
  type NotificationEventKind,
} from "@/shared/notifications";

// Browser notifications for the Inbox (fazer-ai/projects#186): an OS notification for a new
// notification while the projects tab is in the background, opt-in per person and per browser.
//
// NOTE: The choice lives in this browser, not on the server, because the permission it depends on is
// per browser too: a server-side switch would read "on" in a browser that never granted it. It is
// keyed by the person, so another account signed in to the same browser starts off. Storage can be
// missing or throw (a private window, blocked site data); every read falls back to off and every
// write is best effort.

export interface BrowserNotificationPrefs {
  enabled: boolean;
  kinds: NotificationEventKind[];
}

export const DEFAULT_BROWSER_KINDS: NotificationEventKind[] = [
  "reminder",
  "mention",
];

const OFF: BrowserNotificationPrefs = {
  enabled: false,
  kinds: DEFAULT_BROWSER_KINDS,
};

const PREFS_KEY_PREFIX = "projects.browserNotifications.";
const SHOWN_KEY = "projects.browserNotifications.shown";
const SHOWN_LIMIT = 2000;
const SHOWN_TTL_MS = 24 * 60 * 60 * 1000;
const CHANGED_EVENT = "projects:browser-notifications-changed";

export type BrowserPermission = NotificationPermission | "unsupported";

const UNSUPPORTED_KEY = "projects.browserNotifications.unsupported";

// NOTE: The API being there is not enough. Mobile browsers list `Notification` and can grant the
// permission, but only deliver through a service worker (Chrome on Android throws on `new
// Notification()`), and this has none (fazer-ai/projects#186, Codex r1 on #189). A constructor that
// threw anyway is remembered in this browser, so the switch stops offering what never arrives.
export function browserNotificationsSupported(): boolean {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return false;
  }
  const nav = navigator as Navigator & {
    userAgentData?: { mobile?: boolean };
  };
  if (nav.userAgentData?.mobile === true) return false;
  if (/Android|iPhone|iPad|iPod/i.test(nav.userAgent)) return false;
  try {
    return window.localStorage.getItem(UNSUPPORTED_KEY) !== "1";
  } catch {
    return true;
  }
}

export function markBrowserNotificationsUnsupported(): void {
  try {
    window.localStorage.setItem(UNSUPPORTED_KEY, "1");
  } catch {
    // NOTE: nothing to keep it in; the next constructor failure says it again.
  } finally {
    window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
  }
}

export function browserPermission(): BrowserPermission {
  return browserNotificationsSupported()
    ? window.Notification.permission
    : "unsupported";
}

function prefsKey(userId: string): string {
  return `${PREFS_KEY_PREFIX}${userId}`;
}

function isKind(value: unknown): value is NotificationEventKind {
  return (NOTIFICATION_EVENT_KINDS as readonly unknown[]).includes(value);
}

export function readBrowserPrefs(userId: string): BrowserNotificationPrefs {
  try {
    const raw = window.localStorage.getItem(prefsKey(userId));
    if (!raw) return OFF;
    const parsed = JSON.parse(raw) as Partial<BrowserNotificationPrefs>;
    return {
      enabled: parsed.enabled === true,
      kinds: Array.isArray(parsed.kinds)
        ? parsed.kinds.filter(isKind)
        : DEFAULT_BROWSER_KINDS,
    };
  } catch {
    return OFF;
  }
}

// NOTE: Returns whether the choice was stored; the screen says so when it was not, rather than
// showing a switch that will read off again on the next load.
export function writeBrowserPrefs(
  userId: string,
  prefs: BrowserNotificationPrefs,
): boolean {
  try {
    window.localStorage.setItem(prefsKey(userId), JSON.stringify(prefs));
  } catch {
    return false;
  } finally {
    window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
  }
  return true;
}

// NOTE: The person's choice, followed live: a change made in Settings reaches the notifier of the
// same tab (the custom event) and of every other tab (`storage`).
export function useBrowserNotificationPrefs(
  userId: string | null,
): BrowserNotificationPrefs {
  const read = useCallback(
    () => (userId ? readBrowserPrefs(userId) : OFF),
    [userId],
  );
  const [prefs, setPrefs] = useState(read);
  useEffect(() => {
    setPrefs(read());
    const reread = () => setPrefs(read());
    window.addEventListener(CHANGED_EVENT, reread);
    window.addEventListener("storage", reread);
    return () => {
      window.removeEventListener(CHANGED_EVENT, reread);
      window.removeEventListener("storage", reread);
    };
  }, [read]);
  return prefs;
}

// NOTE: The browser permission, followed live (Codex r2 on fazer-ai/projects#189): granted from
// another tab, changed in the site settings, or a browser just found unsupported reaches the screen
// and the notifier without a reload.
export function useBrowserPermission(): BrowserPermission {
  const [permission, setPermission] =
    useState<BrowserPermission>(browserPermission);
  useEffect(() => {
    const reread = () => setPermission(browserPermission());
    reread();
    window.addEventListener(CHANGED_EVENT, reread);
    window.addEventListener("storage", reread);
    window.addEventListener("focus", reread);
    document.addEventListener("visibilitychange", reread);
    let status: PermissionStatus | null = null;
    let cancelled = false;
    navigator.permissions
      ?.query({ name: "notifications" })
      .then((result) => {
        if (cancelled) return;
        status = result;
        status.addEventListener("change", reread);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      window.removeEventListener(CHANGED_EVENT, reread);
      window.removeEventListener("storage", reread);
      window.removeEventListener("focus", reread);
      document.removeEventListener("visibilitychange", reread);
      status?.removeEventListener("change", reread);
    };
  }, []);
  return permission;
}

// NOTE: One OS notification per notification across every tab of this browser. The `tag` already
// makes the OS replace a second one with the same id, but each tab would still raise its own, so the
// tabs also agree on who shows it: the check and the mark happen under one Web Lock, which the browser
// grants to one tab at a time, and `stillWanted` is asked inside it, so a tab that was turned off,
// signed out or brought to the front while it waited for the lock neither shows it nor spends the
// claim another tab may still need (Codex r2 on #189). A claim is kept for a day, which outlasts any
// check, and the list holds more ids than one check can read, so a tab working through the same
// backlog later never finds an evicted claim. Without Web Locks the storage check alone is the
// fallback.
export async function claimNotification(
  id: string,
  stillWanted: () => boolean = () => true,
): Promise<boolean> {
  const claim = () => {
    if (!stillWanted()) return false;
    try {
      const raw = window.localStorage.getItem(SHOWN_KEY);
      const now = Date.now();
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      const shown = (Array.isArray(parsed) ? parsed : []).filter(
        (entry): entry is { id: string; at: number } =>
          typeof entry === "object" &&
          entry !== null &&
          typeof entry.id === "string" &&
          typeof entry.at === "number" &&
          now - entry.at < SHOWN_TTL_MS,
      );
      if (shown.some((entry) => entry.id === id)) return false;
      shown.push({ id, at: now });
      window.localStorage.setItem(
        SHOWN_KEY,
        JSON.stringify(shown.slice(-SHOWN_LIMIT)),
      );
      return true;
    } catch {
      return true;
    }
  };
  const locks = (navigator as { locks?: LockManager }).locks;
  if (!locks) return claim();
  return locks.request("projects.browserNotifications", claim);
}

// NOTE: Whether this browser raises OS notifications for the person right now: their choice, a kind
// to raise, a browser that can, and the permission.
export function useBrowserNotificationsActive(userId: string | null): boolean {
  const prefs = useBrowserNotificationPrefs(userId);
  const permission = useBrowserPermission();
  return (
    userId !== null &&
    prefs.enabled &&
    prefs.kinds.length > 0 &&
    browserNotificationsSupported() &&
    permission === "granted"
  );
}
