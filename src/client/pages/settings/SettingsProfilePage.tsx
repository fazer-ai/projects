import { type FormEvent, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Avatar,
  Badge,
  Button,
  DataBoundary,
  FormField,
  Input,
  Skeleton,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { PhotoControls } from "@/client/components/people/PhotoControls";
import { TimezoneSelect } from "@/client/components/TimezoneSelect";
import { useAuth } from "@/client/contexts/AuthContext";
import { useMe } from "@/client/contexts/MeContext";
import { useTasksLive } from "@/client/contexts/TasksLiveContext";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/utils";
import { HANDLE_RE, NAME_MAX_LENGTH, normalizeHandle } from "@/shared/handles";
import { AccountDeletionSection } from "./AccountDeletionSection";
import { ForgeConnectionsSection } from "./ForgeConnectionsSection";
import { SettingsRow, SettingsSection } from "./SettingsSection";

type MeResponse = Awaited<ReturnType<typeof api.api.v1.me.get>>["data"];
type Me = Extract<NonNullable<MeResponse>, { user: unknown }>;

interface ProfileForm {
  name: string;
  handle: string;
  timezone: string;
}

const formFrom = (me: Me): ProfileForm => ({
  name: me.user.name ?? "",
  handle: me.user.handle,
  timezone: me.user.timezone,
});

// NOTE: "Wednesday, September 23, 2026" in the UI language, for the zone being picked: the date
// `today` will report once it is saved, shown before saving.
function todayLabel(timezone: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: timezone,
      dateStyle: "full",
    }).format(new Date());
  } catch {
    return "";
  }
}

// NOTE: what the name field should hold once a save of `submitted` comes back as `saved`. It is only
// normalized if it still holds what was submitted; an edit typed while the request was in flight is
// kept, and stays dirty.
export function nameAfterSave(
  current: string,
  submitted: string,
  saved: string,
): string {
  return current.trim() === submitted ? saved : current;
}

const SKELETON_KEYS = ["profile-field-0", "profile-field-1", "profile-field-2"];

export function SettingsProfilePage() {
  const { t, i18n } = useTranslation();
  const { updateUser } = useAuth();
  // NOTE: `useAuth().updateUser()` above only follows the SESSION state (the name shown in the user
  // menu); it never touches `MeContext`, which is where every "today" on screen, every date chip
  // and every timed postponement actually reads the viewer's timezone from (round 26 review). The
  // user id is unchanged by this save, so `MeContext`'s own resource has no dependency that would
  // otherwise reload it; without refreshing it directly here, a saved timezone change is invisible
  // until the next window-focus/visibility event happens to fire. `useTasksLive().invalidate()`
  // rereads every registered view and its counts too, since My tasks/Today/Upcoming all bucket by the
  // viewer's day boundary, which just moved.
  const { refresh: refreshMe } = useMe();
  const { invalidate: invalidateViews } = useTasksLive();
  const { showToast } = useToast();
  const [me, setMe] = useState<Me | null>(null);
  const [form, setForm] = useState<ProfileForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  // NOTE: what the server said about the handle it was last sent (taken, invalid). Cleared as soon
  // as the handle changes, because it describes a value that is no longer in the field.
  const [handleServerError, setHandleServerError] = useState<string | null>(
    null,
  );
  const [formError, setFormError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data, error } = await api.api.v1.me.get();
      if (error || !data || !("user" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setMe(data);
      setForm(formFrom(data));
    } catch {
      // NOTE: Eden rejects instead of resolving `{ error }` for a request that never reached the
      // server or came back with a body it could not parse (interrupted response, truncated JSON).
      // Without this branch `finally` still clears `loading`, but `loadError` stays null and the
      // page renders neither the form nor a Retry button.
      setLoadError({ status: null });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const baseline = me ? formFrom(me) : null;
  const handle = form ? normalizeHandle(form.handle) : "";
  const changes: Partial<{
    name: string | null;
    handle: string;
    timezone: string;
  }> = {};
  if (form && baseline) {
    if (form.name.trim() !== baseline.name) {
      changes.name = form.name.trim() === "" ? null : form.name.trim();
    }
    if (handle !== baseline.handle) changes.handle = handle;
    if (form.timezone !== baseline.timezone) changes.timezone = form.timezone;
  }
  const isDirty = Object.keys(changes).length > 0;
  const handleFormatError =
    form && !HANDLE_RE.test(handle)
      ? t(
          "profile.handleFormat",
          "2 to 32 characters: lowercase letters, digits, dots, hyphens and underscores, starting with a letter or digit.",
        )
      : null;
  const handleError = handleFormatError ?? handleServerError;

  useUnsavedChanges(isDirty);

  const update = (patch: Partial<ProfileForm>) => {
    setForm((current) => (current ? { ...current, ...patch } : current));
    if (patch.handle !== undefined) setHandleServerError(null);
    setFormError(null);
  };

  // NOTE: the name goes through the template's `PATCH /api/auth/me` and the handle and timezone
  // through `PATCH /api/v1/me`; both write with `updateOwnProfile`, so the rules are the same. The
  // v1 half goes first because it is the one the server can refuse (a taken or invalid handle): a
  // refusal there stops before the name is written, so a failed Save changes nothing.
  const saveProfile = async (): Promise<boolean> => {
    const { name, ...rest } = changes;
    let saved = me;
    if (Object.keys(rest).length > 0) {
      const { data, error } = await api.api.v1.me.patch(rest);
      if (!data || !("user" in data)) {
        const status = error?.status ?? 0;
        if (status === 409) {
          setHandleServerError(
            apiErrorMessage(
              t,
              error,
              t("profile.handleTaken", "This handle is already taken."),
            ),
          );
        } else if (status === 422 && rest.handle !== undefined) {
          setHandleServerError(t("profile.handleInvalid", "Invalid handle."));
        } else {
          setFormError(
            apiErrorMessage(
              t,
              error,
              t("profile.saveFailed", "Could not save your profile."),
            ),
          );
        }
        return false;
      }
      saved = data;
      // NOTE: the photo is the photo controls' own: an answer to a handle or timezone save sent
      // before a photo change landed does not bring the old photo back (Codex r2 on #386).
      setMe((current) =>
        current
          ? {
              ...data,
              user: { ...data.user, avatarUrl: current.user.avatarUrl },
            }
          : data,
      );
      // NOTE: the name field keeps what was typed: it is saved next, and stays dirty if that fails.
      setForm((current) =>
        current ? { ...formFrom(data), name: current.name } : current,
      );
      // NOTE: only relevant when the timezone itself actually changed; refreshing MeContext and
      // rereading every view unconditionally on a plain handle save would be needless work.
      if (rest.timezone !== undefined) {
        void refreshMe();
        void invalidateViews();
      }
    }
    if (name !== undefined && saved) {
      const { data, error } = await api.api.auth.me.patch({
        name: name ?? "",
      });
      if (!data || !("user" in data) || !data.user) {
        setFormError(
          apiErrorMessage(
            t,
            error,
            t("profile.saveFailed", "Could not save your profile."),
          ),
        );
        return false;
      }
      const savedName = data.user.name;
      // NOTE: into the profile as it is now, not as it was when Save was pressed: a photo changed or
      // removed while this was in flight stays as it is (Codex r2 on #386).
      setMe((current) =>
        current
          ? { ...current, user: { ...current.user, name: savedName } }
          : current,
      );
      setForm((current) =>
        current
          ? {
              ...current,
              name: nameAfterSave(current.name, name ?? "", savedName ?? ""),
            }
          : current,
      );
      // NOTE: the name in the user menu comes from the session state, not from this page; the
      // response carries the saved value, so it is applied without refetching `/auth/me`.
      updateUser(data.user.id, { name: savedName });
    }
    return true;
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!isDirty || handleFormatError || saving) return;
    setSaving(true);
    setFormError(null);
    try {
      if (await saveProfile()) {
        showToast(t("profile.saved", "Profile saved"), "success");
      }
    } catch {
      // NOTE: Eden rejects instead of resolving `{ error }` for a request that never reached the
      // server or came back with a body it could not parse. Without this branch the rejection
      // escapes the handler unseen: `finally` still re-enables Save, but nothing tells the caller
      // the attempt failed.
      setFormError(t("profile.saveFailed", "Could not save your profile."));
    } finally {
      setSaving(false);
    }
  };

  const isAdmin = me?.user.role === "ADMIN";

  return (
    <DataBoundary
      loading={loading}
      error={loadError !== null}
      errorStatus={loadError?.status}
      errorLabel={t("profile.loadError", "Could not load your profile.")}
      onRetry={load}
      skeleton={
        <div className="flex flex-col gap-5">
          {SKELETON_KEYS.map((key) => (
            <div key={key} className="flex flex-col gap-2">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-8 w-full" />
            </div>
          ))}
        </div>
      }
    >
      {me && form && (
        <>
          <div className="flex items-start gap-4">
            <Avatar
              name={me.user.name}
              email={me.user.email ?? me.user.handle}
              avatarUrl={me.user.avatarUrl}
              size="lg"
            />
            <div className="min-w-0">
              <p className="truncate text-lg font-semibold text-text-primary">
                {me.user.name || me.user.email || `@${me.user.handle}`}
              </p>
              <p className="truncate text-sm text-text-muted">
                {me.user.name && me.user.email
                  ? `${me.user.email} · @${me.user.handle}`
                  : `@${me.user.handle}`}
              </p>
              <div className="mt-2">
                <PhotoControls
                  avatarUrl={me.user.avatarUrl}
                  size="sm"
                  onChange={(avatarUrl) => {
                    setMe((current) =>
                      current
                        ? { ...current, user: { ...current.user, avatarUrl } }
                        : current,
                    );
                    // NOTE: the user menu draws the session's copy.
                    updateUser(me.user.id, { avatarUrl });
                  }}
                />
              </div>
            </div>
          </div>

          <form onSubmit={handleSubmit} noValidate>
            <SettingsSection
              title={t("settings.profile", "Profile")}
              description={t(
                "profile.subtitle",
                "Your handle is how people and agents mention you. Your timezone decides what “today” means in every view and for agents working for you.",
              )}
              footer={
                <>
                  {formError && (
                    <p role="alert" className="mr-auto text-sm text-error">
                      {formError}
                    </p>
                  )}
                  <Button
                    variant="ghost"
                    disabled={!isDirty || saving}
                    onClick={() => {
                      setForm(formFrom(me));
                      setHandleServerError(null);
                      setFormError(null);
                    }}
                  >
                    {t("profile.discard", "Discard changes")}
                  </Button>
                  <Button
                    type="submit"
                    loading={saving}
                    disabled={!isDirty || handleFormatError !== null}
                  >
                    {t("common.save", "Save")}
                  </Button>
                </>
              }
            >
              <div className="px-4 py-3.5">
                <FormField label={t("common.name", "Name")}>
                  <Input
                    value={form.name}
                    onChange={(e) => update({ name: e.target.value })}
                    maxLength={NAME_MAX_LENGTH}
                    autoComplete="name"
                    disabled={saving}
                  />
                </FormField>
              </div>
              <div className="px-4 py-3.5">
                <FormField
                  label={t("profile.handle", "Handle")}
                  error={handleError}
                  helperText={t(
                    "profile.handleHelp",
                    "Mentions use @{{handle}}. Lowercase letters, digits, dots, hyphens and underscores.",
                    { handle: handle || "handle" },
                  )}
                  required
                >
                  <Input
                    value={form.handle}
                    onChange={(e) => update({ handle: e.target.value })}
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    disabled={saving}
                  />
                </FormField>
              </div>
              <div className="px-4 py-3.5">
                <FormField
                  label={t("profile.timezone", "Timezone")}
                  helperText={t(
                    "profile.todayIn",
                    "Today in this timezone: {{date}}",
                    {
                      date: todayLabel(form.timezone, i18n.language),
                    },
                  )}
                >
                  <TimezoneSelect
                    value={form.timezone}
                    onChange={(timezone) => update({ timezone })}
                    disabled={saving}
                  />
                </FormField>
              </div>
            </SettingsSection>
          </form>

          <SettingsSection title={t("settings.account", "Account")}>
            <SettingsRow
              label={t("common.email", "Email")}
              description={t(
                "settings.emailHint",
                "Your email identifies the account and cannot be changed here.",
              )}
            >
              <span className="text-sm break-all text-text-secondary">
                {me.user.email ?? t("common.notAvailable", "N/A")}
              </span>
            </SettingsRow>
            <SettingsRow
              label={t("common.role", "Role")}
              description={t("settings.roleHint", "Set by an administrator.")}
            >
              <Badge variant={isAdmin ? "primary" : "secondary"}>
                {isAdmin
                  ? t("settings.roleAdmin", "Admin")
                  : t("settings.roleUser", "User")}
              </Badge>
            </SettingsRow>
          </SettingsSection>
          <ForgeConnectionsSection />
          <AccountDeletionSection handle={me.user.handle} />
        </>
      )}
    </DataBoundary>
  );
}
