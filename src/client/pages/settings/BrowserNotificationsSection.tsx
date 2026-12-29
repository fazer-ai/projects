import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Switch } from "@/client/components/Switch";
import { useAuth, useBugReportsEnabled } from "@/client/contexts/AuthContext";
import {
  readBrowserPrefs,
  useBrowserNotificationPrefs,
  useBrowserPermission,
  writeBrowserPrefs,
} from "@/client/lib/browserNotifications";
import { useHearsOfStorage } from "@/client/lib/organizationStorage";
import {
  type NotificationEventKind,
  offeredKinds,
} from "@/shared/notifications";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: Settings → Notifications → This browser (fazer-ai/projects#186): OS notifications while the tab
// is in the background, off until the person turns them on here. The browser's permission is asked
// for only from this switch (a click is the user gesture browsers require), and a denial is shown,
// never asked again on its own: the browser keeps it, and only its site settings undo it.
export function BrowserNotificationsSection({
  kindLabel,
}: {
  kindLabel: (kind: NotificationEventKind) => string;
}) {
  const { t } = useTranslation();
  const { user } = useAuth();
  // NOTE: fazer-ai/projects#1251. Only the kinds this person can receive.
  const bugReportsEnabled = useBugReportsEnabled();
  const storage = useHearsOfStorage();
  const userId = user?.id ?? null;
  const prefs = useBrowserNotificationPrefs(userId);
  const permission = useBrowserPermission();
  const [notStored, setNotStored] = useState(false);
  const [asking, setAsking] = useState(false);
  const labelId = useId();

  const on = prefs.enabled && permission === "granted";
  const store = (enabled: boolean, kinds = prefs.kinds) => {
    if (!userId) return;
    const stored = writeBrowserPrefs(userId, { enabled, kinds });
    setNotStored(!stored);
  };

  const toggle = async (next: boolean) => {
    if (!next) {
      store(false);
      return;
    }
    if (permission === "granted") {
      store(true);
      return;
    }
    if (permission !== "default") return;
    setAsking(true);
    try {
      const answer = await window.Notification.requestPermission();
      store(answer === "granted");
    } catch {
      // NOTE: the permission is read live; a prompt that failed leaves it as the browser has it.
    } finally {
      setAsking(false);
    }
  };

  const toggleKind = (kind: NotificationEventKind, enabled: boolean) => {
    if (!userId) return;
    const current = readBrowserPrefs(userId).kinds;
    const kinds = enabled
      ? [...new Set([...current, kind])]
      : current.filter((k) => k !== kind);
    store(prefs.enabled, kinds);
  };

  const status =
    permission === "unsupported"
      ? t(
          "notificationSettings.browserUnsupported",
          "This browser does not support notifications.",
        )
      : permission === "denied"
        ? t(
            "notificationSettings.browserDenied",
            "Notifications are blocked for this site in the browser. Allow them in the site settings to turn this on.",
          )
        : notStored
          ? t(
              "notificationSettings.browserNotStored",
              "This browser is not keeping site data, so the choice will not last after this page.",
            )
          : null;

  return (
    <SettingsSection
      title={t("notificationSettings.browserTitle", "This browser")}
      description={t(
        "notificationSettings.browserDescription",
        "A system notification when something new reaches your Inbox while this tab is in the background. Only on this browser, and only while a projects tab is open.",
      )}
    >
      <SettingsRow
        labelId={labelId}
        label={t(
          "notificationSettings.browserEnabled",
          "Notify me in this browser",
        )}
        description={status}
      >
        <Switch
          aria-labelledby={labelId}
          checked={on}
          disabled={
            asking || permission === "unsupported" || permission === "denied"
          }
          onCheckedChange={(next) => void toggle(next)}
        />
      </SettingsRow>
      {offeredKinds(user?.role, { bugReports: bugReportsEnabled, storage }).map(
        (kind) => (
          <SettingsRow key={kind} label={kindLabel(kind)}>
            <Switch
              aria-label={t(
                "notificationSettings.inBrowser",
                "{{event}} in this browser",
                { event: kindLabel(kind) },
              )}
              checked={on && prefs.kinds.includes(kind)}
              disabled={!on}
              onCheckedChange={(enabled) => toggleKind(kind, enabled)}
            />
          </SettingsRow>
        ),
      )}
    </SettingsSection>
  );
}
