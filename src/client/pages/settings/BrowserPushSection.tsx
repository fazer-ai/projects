import { BellOff, Send } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { EmptyState } from "@/client/components/EmptyState";
import { Switch } from "@/client/components/Switch";
import { useToast } from "@/client/components/Toast";
import { describeBrowser } from "@/client/lib/bugReportContext";
import type { NotificationPreferences } from "@/client/lib/notifications";
import {
  type BrowserPushState,
  PushPermissionDeniedError,
  sendTestPush,
  subscribeBrowserPush,
  type TestPushResult,
  unsubscribeBrowserPush,
} from "@/client/lib/push";
import { cn } from "@/client/lib/utils";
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
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<TestPushResult[] | null>(null);
  const labelId = useId();
  const testLabelId = useId();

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
    // NOTE: an earlier test's answer no longer describes the subscriptions once this one changes.
    setResults(null);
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

  // NOTE: fazer-ai/projects#1129. A push to every browser of the person, with what each push service
  // answered, so "the server did not send" and "this device did not show it" are told apart here,
  // without anyone reading the database.
  const test = async () => {
    setTesting(true);
    setResults(null);
    try {
      setResults(await sendTestPush());
    } catch {
      showToast(
        t(
          "notificationSettings.pushTestFailed",
          "Could not send the test push",
        ),
        "error",
      );
    } finally {
      setTesting(false);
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
          disabled={busy || testing || !supported || denied || !push.publicKey}
          onCheckedChange={(next) => void toggle(next)}
        />
      </SettingsRow>
      {push.enabled && (
        <SettingsRow
          labelId={testLabelId}
          label={t("notificationSettings.pushTestLabel", "Test push")}
          description={t(
            "notificationSettings.pushTestDescription",
            "Sends a push to every browser of yours with push on and shows what the push service answered for each.",
          )}
        >
          <Button
            variant="secondary"
            size="sm"
            loading={testing}
            disabled={busy}
            aria-describedby={testLabelId}
            onClick={() => void test()}
          >
            <Send aria-hidden="true" />
            {t("notificationSettings.pushTestButton", "Send test")}
          </Button>
        </SettingsRow>
      )}
      {results && <PushTestResults results={results} />}
    </SettingsSection>
  );
}

function PushTestResults({ results }: { results: TestPushResult[] }) {
  const { t } = useTranslation();
  if (results.length === 0) {
    return (
      // NOTE: fazer-ai/projects#1343. An empty state, still announced as the test's answer.
      <div role="status">
        <EmptyState
          compact
          icon={BellOff}
          title={t(
            "notificationSettings.pushTestNoneTitle",
            "No browser of yours has push on",
          )}
          description={t(
            "notificationSettings.pushTestNoneDescription",
            "Turn it on in a browser and try again.",
          )}
        />
      </div>
    );
  }
  const answer = (result: TestPushResult) => {
    const status = result.status ?? undefined;
    switch (result.outcome) {
      case "sent":
        return t(
          "notificationSettings.pushTestSent",
          "Accepted by the push service ({{status}}). Whether it reached the browser, the push service does not say.",
          { status },
        );
      case "gone":
        return t(
          "notificationSettings.pushTestGone",
          "The push service says this browser dropped the subscription ({{status}}). It was removed: turn push on again there.",
          { status },
        );
      case "disabled":
        return `${failure(status)} ${t(
          "notificationSettings.pushTestDisabled",
          "Push stopped in this browser after several failures in a row. Turn it on again there to resume.",
        )}`;
      default:
        return failure(status);
    }
  };
  const failure = (status: number | undefined) =>
    status === undefined
      ? t(
          "notificationSettings.pushTestNoAnswer",
          "The push service did not answer.",
        )
      : t(
          "notificationSettings.pushTestRefused",
          "The push service refused the push ({{status}}).",
          { status },
        );
  // NOTE: `describeBrowser` names what it cannot read in English, for the bug reports it was written
  // for; here the name is shown, so that part is translated.
  const browserName = (userAgent: string | null) => {
    const unknown = t(
      "notificationSettings.pushTestUnknownBrowser",
      "A browser",
    );
    return userAgent
      ? describeBrowser(userAgent).replace(/^Unknown browser/, unknown)
      : unknown;
  };
  return (
    <ul
      role="status"
      aria-label={t("notificationSettings.pushTestResults", "Test results")}
      className="divide-y divide-border"
    >
      {results.map((result, index) => (
        <li
          // biome-ignore lint/suspicious/noArrayIndexKey: the answer of one test, never reordered
          key={index}
          className="flex flex-col gap-0.5 px-4 py-3 text-sm"
        >
          <span className="font-medium text-text-primary">
            {browserName(result.userAgent)}
            {result.thisBrowser &&
              ` (${t("notificationSettings.pushTestThisBrowser", "this browser")})`}
          </span>
          <span
            className={cn({
              "text-text-secondary": result.outcome === "sent",
              "text-error": result.outcome !== "sent",
            })}
          >
            {answer(result)}
          </span>
        </li>
      ))}
    </ul>
  );
}
