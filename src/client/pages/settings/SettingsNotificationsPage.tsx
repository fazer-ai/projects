import { useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { DataBoundary } from "@/client/components/DataBoundary";
import { Switch } from "@/client/components/Switch";
import { useToast } from "@/client/components/Toast";
import { useAuth } from "@/client/contexts/AuthContext";
import { useResource } from "@/client/hooks/useResource";
import { useBrowserNotificationPrefs } from "@/client/lib/browserNotifications";
import { isValidLanguageCode } from "@/client/lib/languages";
import {
  fetchPreferences,
  type NotificationPreferences,
  type PreferencesPatch,
  patchPreferences,
} from "@/client/lib/notifications";
import { type BrowserPushState, useBrowserPush } from "@/client/lib/push";
import { cn } from "@/client/lib/utils";
import {
  NOTIFICATION_EVENT_KINDS,
  type NotificationChannelName,
  type NotificationEventKind,
} from "@/shared/notifications";
import { BrowserNotificationsSection } from "./BrowserNotificationsSection";
import { BrowserPushSection } from "./BrowserPushSection";
import { SettingsSection } from "./SettingsSection";

// t('notificationSettings.kinds.mention', 'Mentions')
// t('notificationSettings.kinds.assignment', 'Assigned to me')
// t('notificationSettings.kinds.agent_created', 'Created for me by an agent')
// t('notificationSettings.kinds.comment', 'Comments on tasks I follow')
// t('notificationSettings.kinds.reminder', 'Reminders')
// t('notificationSettings.kinds.review', 'Review requests')
// t('notificationSettings.kinds.bug_report', 'New bug reports')
// t('notificationSettings.kinds.bug_report_update', 'Updates on my reports')
// t('notificationSettings.kinds.merged', 'A task I follow merged into another')
// t('notificationSettings.kinds.storage_threshold', 'Storage filling up')
// t('notificationSettings.kinds.auth_burst', 'Many sign-in attempts')
// NOTE: the English default rides along with each key, so the label is right even where no catalog
// is loaded (a test that stubs react-i18next).
const KIND_LABELS: Record<NotificationEventKind, [string, string]> = {
  mention: ["notificationSettings.kinds.mention", "Mentions"],
  assignment: ["notificationSettings.kinds.assignment", "Assigned to me"],
  agent_created: [
    "notificationSettings.kinds.agent_created",
    "Created for me by an agent",
  ],
  comment: ["notificationSettings.kinds.comment", "Comments on tasks I follow"],
  reminder: ["notificationSettings.kinds.reminder", "Reminders"],
  review: ["notificationSettings.kinds.review", "Review requests"],
  bug_report: ["notificationSettings.kinds.bug_report", "New bug reports"],
  bug_report_update: [
    "notificationSettings.kinds.bug_report_update",
    "Updates on my reports",
  ],
  merged: [
    "notificationSettings.kinds.merged",
    "A task I follow merged into another",
  ],
  storage_threshold: [
    "notificationSettings.kinds.storage_threshold",
    "Storage filling up",
  ],
  auth_burst: [
    "notificationSettings.kinds.auth_burst",
    "Many sign-in attempts",
  ],
};

// NOTE: Settings → Notifications (fazer-ai/projects#88): per event, the channels it goes to. Every
// change is saved as it is made, like the rest of the preferences; the screen shows what the server
// answered, and a failed save puts the old value back.
export function SettingsNotificationsPage() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { user } = useAuth();
  const prefs = useResource(fetchPreferences, []);
  // NOTE: fazer-ai/projects#705. Whether this server has Web Push and this browser receives it; until
  // it answers, the screen shows the channels without the Push column and no browser section, rather
  // than a section that changes shape under the pointer.
  const push = useBrowserPush(user?.id ?? null);
  const saving = useRef(0);
  // NOTE: Saves go to the server one at a time, in the order they were made. The counter only
  // decides which answer the screen shows; two PATCHes in flight at once could persist in either
  // order, and a quick off-then-on would then leave the preference off with the screen showing on.
  const queue = useRef<Promise<void>>(Promise.resolve());
  // NOTE: What the server last confirmed. A failed save puts THIS back, never the snapshot taken when
  // it was queued: with saves waiting behind each other that snapshot already holds the earlier
  // optimistic changes, which may have failed too.
  const confirmed = useRef<NotificationPreferences | null>(null);
  const inFlight = useRef(0);

  const save = (
    patch: PreferencesPatch,
    optimistic: (current: NotificationPreferences) => NotificationPreferences,
  ): Promise<void> => {
    const before = prefs.data;
    if (!before) return Promise.resolve();
    // NOTE: With nothing in flight, what is on screen is what the server answered last.
    if (inFlight.current === 0) confirmed.current = before;
    inFlight.current += 1;
    const mine = ++saving.current;
    prefs.setData(() => optimistic(before));
    const run = async () => {
      try {
        const next = await patchPreferences({
          ...patch,
          // NOTE: fazer-ai/projects#1377. The emails go in the language this screen is in.
          ...(isValidLanguageCode(i18n.language)
            ? { locale: i18n.language }
            : {}),
        });
        confirmed.current = next;
        if (mine === saving.current) prefs.setData(() => next);
      } catch {
        const last = confirmed.current ?? before;
        if (mine === saving.current) prefs.setData(() => last);
        showToast(
          t("notificationSettings.saveFailed", "Could not save the change"),
          "error",
        );
      } finally {
        inFlight.current -= 1;
      }
    };
    queue.current = queue.current.then(run);
    return queue.current;
  };

  // NOTE: fazer-ai/projects#705. Turning push on writes the preferences too (the first subscription
  // brings reminders and mentions), and its answer is a snapshot of when the server ran it. Taken
  // before the request, this says whether a channel save overlapped it: with none, the answer is what
  // the server holds and goes on screen; with one, the answer may be older than that save, so the
  // screen takes a fresh read once every queued save is done (Codex r3 on #758).
  const beginPreferencesWrite = () => {
    const mark = saving.current;
    const overlapped = inFlight.current > 0;
    return (next: NotificationPreferences) => {
      if (!overlapped && mark === saving.current && inFlight.current === 0) {
        confirmed.current = next;
        prefs.setData(() => next);
        return;
      }
      queue.current = queue.current.then(async () => {
        try {
          const fresh = await fetchPreferences();
          confirmed.current = fresh;
          if (inFlight.current === 0) prefs.setData(() => fresh);
        } catch {
          // NOTE: the screen keeps the last save's answer; the next visit reads the server again.
        }
      });
    };
  };

  return (
    <DataBoundary
      loading={prefs.loading}
      error={!!prefs.error}
      errorStatus={prefs.error?.status}
      onRetry={prefs.reload}
    >
      {prefs.data && (
        <PreferencesForm
          prefs={prefs.data}
          save={save}
          push={push.loaded ? push.state : null}
          pushFailed={push.failed}
          onPushChanged={push.reload}
          beginPreferencesWrite={beginPreferencesWrite}
        />
      )}
    </DataBoundary>
  );
}

function PreferencesForm({
  prefs,
  save,
  push,
  pushFailed,
  onPushChanged,
  beginPreferencesWrite,
}: {
  prefs: NotificationPreferences;
  save: (
    patch: PreferencesPatch,
    optimistic: (current: NotificationPreferences) => NotificationPreferences,
  ) => Promise<void>;
  push: BrowserPushState | null;
  pushFailed: boolean;
  onPushChanged: () => void;
  beginPreferencesWrite: () => (preferences: NotificationPreferences) => void;
}) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const tabPrefs = useBrowserNotificationPrefs(user?.id ?? null);
  // NOTE: the events can be chosen for push from any browser; the browser section offers push where
  // this browser can take it, and the tab notifications of fazer-ai/projects#186 where it cannot (and,
  // while they are on, to turn them off).
  const pushOn = push?.enabled === true;
  const pushHere = pushOn && push?.support !== "unsupported";
  // NOTE: fazer-ai/projects#1419. A channel this server does not have keeps its column, with the
  // switches off, disabled and saying why. A column is missing only when the server did not say
  // whether it has the channel (the read failed, or a version from before the field answered).
  const pushColumn = push !== null && !pushFailed;
  const emailOn = prefs.available?.email === true;
  const emailColumn =
    prefs.available !== undefined &&
    Object.values(prefs.channels).some((each) => each?.email !== undefined);
  const columns = COLUMNS[(pushColumn ? 1 : 0) + (emailColumn ? 1 : 0)];
  const pushOff =
    pushColumn && !pushOn
      ? t(
          "notificationSettings.pushOff",
          "Push notifications are turned off on this instance.",
        )
      : undefined;
  const emailOff =
    emailColumn && !emailOn
      ? t(
          "notificationSettings.emailOff",
          "Email is turned off on this instance.",
        )
      : undefined;
  const tabSection = push !== null && (!pushHere || tabPrefs.enabled);
  const toggleChannel = (
    kind: NotificationEventKind,
    channel: SwitchName,
    on: boolean,
  ) =>
    // NOTE: the body's type leaves `email` out of one kind; a computed key widens past it.
    save(
      { channels: { [kind]: { [channel]: on } } } as PreferencesPatch,
      (current) => ({
        ...current,
        channels: {
          ...current.channels,
          [kind]: {
            web: false,
            push: false,
            ...current.channels[kind],
            [channel]: on,
          },
        },
      }),
    );

  const kindLabel = (kind: NotificationEventKind) => {
    const [key, fallback] = KIND_LABELS[kind];
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above KIND_LABELS
    return t(key, fallback);
  };

  return (
    <>
      <SettingsSection
        title={t("notificationSettings.channelsTitle", "Channels")}
        description={t(
          "notificationSettings.channelsDescription",
          "Where each event reaches you. You are never notified of what you did yourself, or of what your default agent did for you.",
        )}
        notice={
          pushOff && emailOff
            ? t(
                "notificationSettings.pushAndEmailOff",
                "Push notifications and email are turned off on this instance.",
              )
            : (pushOff ?? emailOff)
        }
      >
        <div
          className={cn(
            "grid items-center px-4 py-2 text-xs text-text-muted",
            columns,
          )}
        >
          <span>{t("notificationSettings.event", "Event")}</span>
          <span className="w-12 text-center">
            {t("notificationSettings.web", "Web")}
          </span>
          {pushColumn && (
            <span className="w-12 text-center">
              {t("notificationSettings.push", "Push")}
            </span>
          )}
          {emailColumn && (
            <span className="w-12 text-center">
              {t("notificationSettings.email", "Email")}
            </span>
          )}
        </div>
        {/* NOTE: fazer-ai/projects#1251. The events the server offers this person: an operator-only
            kind (a new bug report) is answered only for an instance operator while reports are on. */}
        {NOTIFICATION_EVENT_KINDS.map((kind) => {
          const channels = prefs.channels[kind];
          if (!channels) return null;
          return (
            <ChannelRow
              key={kind}
              kind={kind}
              web={channels.web}
              push={pushColumn ? channels.push : null}
              email={emailColumn ? (channels.email ?? "none") : null}
              pushOff={pushOff}
              emailOff={emailOff}
              columns={columns}
              onToggle={toggleChannel}
            />
          );
        })}
      </SettingsSection>

      {push && pushHere && (
        <BrowserPushSection
          push={push}
          onChanged={onPushChanged}
          beginPreferencesWrite={beginPreferencesWrite}
        />
      )}
      {tabSection && <BrowserNotificationsSection kindLabel={kindLabel} />}
    </>
  );
}

type SwitchName = NotificationChannelName | "email";

// NOTE: by how many columns besides the web's there are. The third narrows the gaps on a phone, where
// the event's name would be left with a word per line.
const COLUMNS = [
  "grid-cols-[1fr_auto] gap-x-6",
  "grid-cols-[1fr_auto_auto] gap-x-6",
  "grid-cols-[1fr_auto_auto_auto] gap-x-2 sm:gap-x-6",
] as const;

function ChannelRow({
  kind,
  web,
  push,
  email,
  pushOff,
  emailOff,
  columns,
  onToggle,
}: {
  kind: NotificationEventKind;
  web: boolean;
  // NOTE: null with no Push column.
  push: boolean | null;
  // NOTE: fazer-ai/projects#1374. null with no email column, "none" for an event with no email.
  email: boolean | "none" | null;
  // NOTE: fazer-ai/projects#1419. Why the channel cannot be used here. What the person chose stays
  // saved and is shown again once the server has the channel.
  pushOff: string | undefined;
  emailOff: string | undefined;
  columns: string | undefined;
  onToggle: (
    kind: NotificationEventKind,
    channel: SwitchName,
    on: boolean,
  ) => void;
}) {
  const { t } = useTranslation();
  const labelId = useId();
  const [labelKey, labelDefault] = KIND_LABELS[kind];
  // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via magic comments above KIND_LABELS
  const label = t(labelKey, labelDefault);
  return (
    <div className={cn("grid items-center px-4 py-3", columns)}>
      <span
        id={labelId}
        className="min-w-0 text-sm font-medium text-text-primary"
      >
        {label}
      </span>
      <span className="flex w-12 justify-center">
        <Switch
          aria-label={t("notificationSettings.onWeb", "{{event}} on the web", {
            event: label,
          })}
          checked={web}
          onCheckedChange={(on) => onToggle(kind, "web", on)}
        />
      </span>
      {push !== null && (
        <span className="flex w-12 justify-center">
          <Switch
            aria-label={t("notificationSettings.byPush", "{{event}} by push", {
              event: label,
            })}
            checked={push && !pushOff}
            unavailable={pushOff}
            onCheckedChange={(on) => onToggle(kind, "push", on)}
          />
        </span>
      )}
      {email !== null && (
        <span className="flex w-12 justify-center">
          {email !== "none" && (
            <Switch
              aria-label={t(
                "notificationSettings.byEmail",
                "{{event}} by email",
                { event: label },
              )}
              checked={email && !emailOff}
              unavailable={emailOff}
              onCheckedChange={(on) => onToggle(kind, "email", on)}
            />
          )}
        </span>
      )}
    </div>
  );
}
