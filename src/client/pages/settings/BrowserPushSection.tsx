import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Switch } from "@/client/components/Switch";
import { useToast } from "@/client/components/Toast";
import type { NotificationPreferences } from "@/client/lib/notifications";
import {
  type BrowserPushState,
  PushPermissionDeniedError,
  subscribeBrowserPush,
  unsubscribeBrowserPush,
} from "@/client/lib/push";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: Settings → Notifications → This browser, with Web Push (fazer-ai/projects#705): the switch
// that subscribes this browser. Which events go by push is the Push column of the channels above,
// the person's for every browser of theirs; this switch decides only whether THIS browser receives
// them. The permission is asked only from here (a click is the user gesture browsers require), and
// a denial is shown, never asked again on its own.
export function BrowserPushSection({
  push,
  onChanged,
  beginPreferencesWrite,
}: {
  push: BrowserPushState;
  onChanged: () => void;
  // NOTE: called before the request; the function it returns takes the preferences the server
  // answered, which the page shows only when no channel save overlapped the subscription.
  beginPreferencesWrite: () => (preferences: NotificationPreferences) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const labelId = useId();

  // NOTE: read on every render, which every change of this section causes (`onChanged` rereads the
  // state): a prompt answered, or a switch flipped in another tab and brought back to the front.
  const permission =
    typeof window !== "undefined" && "Notification" in window
      ? window.Notification.permission
      : "default";
  const supported = push.support === "supported";
  const denied = permission === "denied";
  const on = push.subscribed && permission === "granted";

  const toggle = async (next: boolean) => {
    setBusy(true);
    try {
      if (next) {
        if (!push.publicKey) return;
        const apply = beginPreferencesWrite();
        const answer = await subscribeBrowserPush(push.publicKey);
        apply(answer.preferences);
      } else {
        await unsubscribeBrowserPush();
      }
    } catch (error) {
      if (!(error instanceof PushPermissionDeniedError)) {
        showToast(
          next
            ? t(
                "notificationSettings.pushSubscribeFailed",
                "Could not turn on push in this browser",
              )
            : t(
                "notificationSettings.pushUnsubscribeFailed",
                "Could not turn off push in this browser",
              ),
          "error",
        );
      }
    } finally {
      setBusy(false);
      onChanged();
    }
  };

  const status =
    push.support === "ios-not-installed"
      ? t(
          "notificationSettings.pushIos",
          "On iPhone and iPad, push only reaches the app added to the Home Screen (iOS 16.4 or later). Open projects from the Home Screen icon to turn it on there.",
        )
      : !supported
        ? t(
            "notificationSettings.pushUnsupported",
            "This browser does not support push notifications.",
          )
        : denied
          ? t(
              "notificationSettings.browserDenied",
              "Notifications are blocked for this site in the browser. Allow them in the site settings to turn this on.",
            )
          : push.disabled
            ? t(
                "notificationSettings.pushDisabled",
                "Push stopped in this browser after several failed deliveries. Turn it on again to resume.",
              )
            : null;

  return (
    <SettingsSection
      title={t("notificationSettings.browserTitle", "This browser")}
      description={t(
        "notificationSettings.pushDescription",
        "A system notification for what reaches you by push, even with projects closed. The Push column above says which events; this switch says whether this browser receives them.",
      )}
    >
      <SettingsRow
        labelId={labelId}
        label={t(
          "notificationSettings.pushEnabled",
          "Push notifications in this browser",
        )}
        description={status}
      >
        <Switch
          aria-labelledby={labelId}
          checked={on}
          disabled={busy || !supported || denied || !push.publicKey}
          onCheckedChange={(next) => void toggle(next)}
        />
      </SettingsRow>
    </SettingsSection>
  );
}
