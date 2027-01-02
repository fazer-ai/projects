import { KeyRound, Pencil, Trash2 } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  FormField,
  GoogleSignInButton,
  Input,
  Modal,
  type ModalController,
  useModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import { buttonClasses } from "@/client/components/Button";
import { isFramed } from "@/client/hooks/useFramedSignIn";
import { api } from "@/client/lib/api";
import { appHref } from "@/client/lib/pageOrganization";
import {
  PasskeyAlreadyRegistered,
  PasskeyCancelled,
  PasskeyFailed,
  passkeysSupported,
  registerPasskey,
} from "@/client/lib/passkey";
import { PASSKEYS_CHANGED_EVENT } from "@/client/lib/passkeyOffer";
import type { ApiErrorPayload } from "@/client/lib/types";
import { formatDate } from "@/client/lib/utils";
import {
  PASSKEY_NAME_MAX_LENGTH,
  TWO_FACTOR_CODE_MAX_LENGTH,
} from "@/shared/text-limits";
import { SettingsRow, SettingsSection } from "./SettingsSection";

type Passkey = NonNullable<
  Awaited<ReturnType<typeof api.api.auth.passkeys.get>>["data"]
>["passkeys"][number];

type RenamePayload = { id: string; name: string | null; label: string };

// NOTE: adding a passkey asks for the credential the account already has, so
// a stolen session cannot plant one that outlives a password change: the
// current password, or, for an account without one, a fresh Google sign-in.
// NOTE: with two-step verification on, the password also needs a code: a
// passkey signs in without one, so a password alone would be a way around it.
// NOTE: fazer-ai/projects#1032 (Codex r10 on #1036). An account with neither a password nor a usable
// Google sign-in signs in by a code by email (EMAIL_CODE_LOGIN_ENABLED): its proof is that sign-in, within
// the recent window the server accepts with no proof in the body (`recentSignInProves`).
// NOTE: fazer-ai/projects#1701. While `recentUntil` is ahead the server takes the sign-in itself as the proof
// (docs/passkeys.md), whatever the account has, so nothing is asked.
function AddPasskeyModal({
  modal,
  hasPassword,
  twoFactorEnabled,
  googleClientId,
  proveByRecentCode,
  recentUntil,
  onRefused,
  onAdded,
}: {
  modal: ModalController<void>;
  hasPassword: boolean;
  twoFactorEnabled: boolean;
  googleClientId: string | null;
  proveByRecentCode: boolean;
  recentUntil: number | null;
  onRefused: () => void;
  onAdded: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [googleCredential, setGoogleCredential] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // NOTE: `saving` stays set after a success, through the exit animation
  // (docs/modals.md); the ref closes the gap before React commits it.
  const submittingRef = useRef(false);

  useOnModalOpen(modal, () => {
    submittingRef.current = false;
    setName("");
    setPassword("");
    setCode("");
    setGoogleCredential(null);
    setError("");
    setSaving(false);
  });

  // NOTE: the `recentUntil` whose time ran out, so a new one counts from its first render.
  const [endedUntil, setEndedUntil] = useState<number | null>(null);
  useEffect(() => {
    if (recentUntil === null) return;
    const timer = setTimeout(
      () => setEndedUntil(recentUntil),
      Math.max(0, recentUntil - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [recentUntil]);

  // NOTE: a try under way was let through by the sign-in already: it ends before the dialog asks for anything.
  const sentRecentRef = useRef(false);
  const useRecentSignIn =
    (recentUntil !== null && recentUntil !== endedUntil) ||
    (saving && sentRecentRef.current);
  const useRecentCode = !hasPassword && proveByRecentCode;
  const useGoogle = !hasPassword && !useRecentCode;
  const needsCode = !useGoogle && !useRecentCode && twoFactorEnabled;
  const canSubmit =
    useRecentSignIn || useRecentCode
      ? true
      : useGoogle
        ? !!googleCredential
        : password.length > 0 && (!needsCode || code.trim().length > 0);
  const description = (() => {
    if (useRecentSignIn)
      return t(
        "settings.passkeyAddRecentSignInDescription",
        "Your recent sign-in confirms it is you. Your browser asks for your fingerprint, face or device PIN.",
      );
    return useRecentCode
      ? t(
          "settings.passkeyAddRecentCodeDescription",
          "Your recent sign-in with a code by email confirms it is you, then your browser asks for your fingerprint, face or device PIN. If you signed in more than 5 minutes ago, sign out and sign in again with a code first.",
        )
      : useGoogle
        ? t(
            "settings.passkeyAddGoogleDescription",
            "Sign in with Google again to confirm it is you, then your browser asks for your fingerprint, face or device PIN.",
          )
        : t(
            "settings.passkeyAddPasswordDescription",
            "Enter your password to confirm it is you, then your browser asks for your fingerprint, face or device PIN.",
          );
  })();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    sentRecentRef.current = useRecentSignIn;
    setSaving(true);
    setError("");
    let done = false;
    try {
      await registerPasskey(
        useRecentSignIn || useRecentCode
          ? {}
          : useGoogle
            ? { googleCredential: googleCredential ?? undefined }
            : { password, ...(needsCode ? { code: code.trim() } : {}) },
        name.trim() || undefined,
      );
      done = true;
      onAdded();
      modal.close();
    } catch (e) {
      // NOTE: closing the browser's dialog is not an error; the modal stays
      // open for another try.
      if (e instanceof PasskeyCancelled) return;
      if (e instanceof PasskeyAlreadyRegistered) {
        setError(
          t(
            "settings.passkeyAlreadyRegistered",
            "This device already has a passkey for this account. To add another, use another device or password manager.",
          ),
        );
        return;
      }
      // NOTE: a Google credential is spent by the failed proof; the button
      // has to be used again.
      if (useGoogle) setGoogleCredential(null);
      // NOTE: the sign-in may prove it no longer (two-step verification turned on in another tab).
      // NOTE: fazer-ai/projects#1710. A password sent without a code is refused when two-step verification was turned
      // on in another tab: what the server asks for now is read again, and the code field appears.
      const passwordAlone = !useRecentCode && !useGoogle && !needsCode;
      if (useRecentSignIn || passwordAlone) onRefused();
      setError(
        (e instanceof PasskeyFailed && e.serverMessage) ||
          t(
            "settings.passkeyAddFailed",
            "The browser could not create the passkey. Try again; if it keeps failing, try another browser.",
          ),
      );
    } finally {
      if (!done) {
        submittingRef.current = false;
        setSaving(false);
      }
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("settings.passkeyAddTitle", "Add a passkey")}
      description={description}
      closeDisabled={saving}
      unsavedChanges={
        name !== "" || password !== "" || code !== "" || !!googleCredential
      }
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={requestClose}
            disabled={saving}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            size="sm"
            type="submit"
            form="passkey-add"
            loading={saving}
            disabled={!canSubmit}
          >
            {t("settings.passkeyCreate", "Create passkey")}
          </Button>
        </div>
      )}
    >
      <form id="passkey-add" onSubmit={submit} className="space-y-4">
        <FormField label={t("settings.passkeyName", "Passkey name")}>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={PASSKEY_NAME_MAX_LENGTH}
            disabled={saving}
            placeholder={t(
              "settings.passkeyNamePlaceholder",
              "Name (optional)",
            )}
          />
        </FormField>
        {useRecentSignIn || useRecentCode ? (
          error && (
            <p role="alert" className="text-sm text-error">
              {error}
            </p>
          )
        ) : useGoogle ? (
          googleClientId ? (
            <div className="space-y-2">
              {googleCredential ? (
                <p role="status" className="text-sm text-success">
                  {t(
                    "settings.passkeyGoogleConfirmed",
                    "Google confirmed it is you. Create the passkey to continue.",
                  )}
                </p>
              ) : (
                <GoogleSignInButton
                  clientId={googleClientId}
                  onCredential={(credential) => {
                    setError("");
                    setGoogleCredential(credential);
                  }}
                  disabled={saving}
                  // NOTE: fazer-ai/projects#1624. It fails on its own when its script is blocked, each time
                  // it is drawn, so the reason the passkey was refused stays.
                  onError={() =>
                    setError(
                      (last) =>
                        last ||
                        t("auth.googleSignInFailed", "Google sign-in failed"),
                    )
                  }
                />
              )}
              {error && (
                <p role="alert" className="text-sm text-error">
                  {error}
                </p>
              )}
            </div>
          ) : (
            <p className="text-sm text-text-muted">
              {t(
                "settings.passkeyGoogleUnavailable",
                "Google sign-in is not available here, so there is no way to confirm it is you. Ask the administrator.",
              )}
            </p>
          )
        ) : (
          <>
            <FormField
              label={t("settings.currentPassword", "Current password")}
              error={needsCode ? null : error || null}
              required
            >
              <Input
                type="password"
                showPasswordToggle
                autoComplete="current-password"
                value={password}
                disabled={saving}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError("");
                }}
              />
            </FormField>
            {needsCode && (
              <FormField
                label={t(
                  "settings.twoFactorCodeLabel",
                  "Code from your authenticator app",
                )}
                helperText={t(
                  "settings.twoFactorCodeHint",
                  "Or one of your unused recovery codes.",
                )}
                error={error || null}
                required
              >
                <Input
                  value={code}
                  autoComplete="one-time-code"
                  inputMode="text"
                  maxLength={TWO_FACTOR_CODE_MAX_LENGTH}
                  disabled={saving}
                  onChange={(e) => {
                    setCode(e.target.value);
                    setError("");
                  }}
                />
              </FormField>
            )}
          </>
        )}
      </form>
    </Modal>
  );
}

function RenamePasskeyModal({
  modal,
  onRenamed,
}: {
  modal: ModalController<RenamePayload>;
  onRenamed: (id: string, name: string | null) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // NOTE: `saving` stays set after a success, through the exit animation,
  // so a second Save cannot run (docs/modals.md); the ref closes the gap
  // before React commits the state.
  const submittingRef = useRef(false);

  useOnModalOpen(modal, () => {
    submittingRef.current = false;
    setName(modal.payload?.name ?? "");
    setError("");
    setSaving(false);
  });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const target = modal.payload;
    if (!target || submittingRef.current) return;
    submittingRef.current = true;
    setSaving(true);
    setError("");
    const next = name.trim() || null;
    let done = false;
    try {
      const { error: apiError } = await api.api.auth
        .passkeys({ id: target.id })
        .patch({ name: next });
      if (apiError) {
        setError(
          (apiError.value as ApiErrorPayload | null)?.error ||
            t("settings.passkeyRenameFailed", "Could not rename the passkey."),
        );
        return;
      }
      done = true;
      onRenamed(target.id, next);
      modal.close();
    } catch {
      setError(
        t("settings.passkeyRenameFailed", "Could not rename the passkey."),
      );
    } finally {
      if (!done) {
        submittingRef.current = false;
        setSaving(false);
      }
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("settings.passkeyRenameTitle", "Rename passkey")}
      description={t(
        "settings.passkeyRenameDescription",
        "A name you will recognize in this list. Leave it empty to show where the passkey is kept.",
      )}
      closeDisabled={saving}
      unsavedChanges={name !== (modal.payload?.name ?? "")}
      footer={({ requestClose }) => (
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            onClick={requestClose}
            disabled={saving}
          >
            {t("common.cancel", "Cancel")}
          </Button>
          <Button
            size="sm"
            type="submit"
            form="passkey-rename"
            loading={saving}
          >
            {t("common.save", "Save")}
          </Button>
        </div>
      )}
    >
      <form id="passkey-rename" onSubmit={submit}>
        <FormField
          label={t("settings.passkeyName", "Passkey name")}
          error={error || null}
        >
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={PASSKEY_NAME_MAX_LENGTH}
            // NOTE: locked while the save runs; its success closes the
            // dialog, which would drop anything typed meanwhile.
            disabled={saving}
            placeholder={modal.payload?.label}
          />
        </FormField>
      </form>
    </Modal>
  );
}

export function SecurityPasskeysSection({
  hasPassword,
  twoFactorEnabled,
  googleClientId,
  proveByRecentCode = false,
  otherWayIn,
  onCountChange,
}: {
  hasPassword: boolean;
  twoFactorEnabled: boolean;
  googleClientId: string | null;
  // NOTE: fazer-ai/projects#1032. No password and no usable Google: the recent sign-in by code is the proof.
  proveByRecentCode?: boolean;
  // NOTE: a password, a Google identity this deployment still signs in, or the code by email.
  otherWayIn: boolean;
  onCountChange: (count: number | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const confirm = useModalController<ConfirmPayload>();
  const rename = useModalController<RenamePayload>();
  const addModal = useModalController();
  // NOTE: read before the dialog opens, so it opens already asking for what it needs. With no answer it
  // asks as if the sign-in were not recent.
  const [proof, setProof] = useState<{
    recentUntil: number | null;
    twoFactor: boolean;
  } | null>(null);
  const [openingAdd, setOpeningAdd] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const readRecentSignIn = async () => {
    const askedAt = Date.now();
    const { data } = await api.api.auth["identity-proof"]
      .get()
      .catch(() => ({ data: null }));
    setProof(
      data && {
        recentUntil: data.recentSignIn
          ? askedAt + data.recentSignInSeconds * 1000
          : null,
        twoFactor: data.twoFactor,
      },
    );
  };
  const openAdd = async () => {
    setOpeningAdd(true);
    await readRecentSignIn();
    flushSync(() => setOpeningAdd(false));
    // NOTE: the button loses the focus while it is disabled, and the dialog gives it back to what had it.
    if (document.activeElement === document.body) addButtonRef.current?.focus();
    addModal.open();
  };
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [supported] = useState(passkeysSupported);
  // NOTE: Codex r5 on fazer-ai/projects#633. Inside a frame of another origin (the collab panel)
  // the ceremony needs the page around it to delegate WebAuthn, so the frame opens this page in a
  // tab of its own instead, as the login does.
  const [framed] = useState(isFramed);

  // NOTE: only the latest read writes the state: a slow initial read must
  // not land after an add and drop the new passkey from the list.
  const readRef = useRef(0);
  const load = useCallback(async () => {
    const read = ++readRef.current;
    const latest = () => read === readRef.current;
    setLoading(true);
    try {
      const { data, error } = await api.api.auth.passkeys.get();
      if (!latest()) return;
      if (error || !data) {
        setErrorStatus(error?.status ?? 0);
        return;
      }
      setErrorStatus(null);
      setPasskeys(data.passkeys);
    } catch {
      if (latest()) setErrorStatus(0);
    } finally {
      if (latest()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // NOTE: a passkey made by the offer after sign-in, or by the browser's
  // silent upgrade, while this list is on screen (#298).
  useEffect(() => {
    const reload = () => void load();
    window.addEventListener(PASSKEYS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(PASSKEYS_CHANGED_EVENT, reload);
  }, [load]);

  useEffect(() => {
    onCountChange(loading || errorStatus !== null ? null : passkeys.length);
  }, [onCountChange, loading, errorStatus, passkeys.length]);

  // NOTE: the server refuses to remove the last way in; the button says so
  // before anyone tries.
  const isLastWayIn = !otherWayIn && passkeys.length <= 1;

  const unnamed = t("settings.passkeyUnnamed", "Passkey");
  const labelOf = (p: Passkey) =>
    p.name ??
    t("settings.passkeyDefaultLabel", "{{provider}}, {{date}}", {
      provider: p.provider ?? unnamed,
      date: formatDate(p.createdAt, i18n.language),
    });

  const added = () => {
    showToast(t("settings.passkeyAdded", "Passkey added."), "success");
    // NOTE: the passkey is saved; a failure to reload the list shows in the
    // DataBoundary, not as a failed add. registerPasskey announced it too,
    // which reloads the list again and closes an open offer card.
    void load();
  };

  const remove = (p: Passkey) => {
    const label = labelOf(p);
    confirm.open({
      title: t("settings.passkeyRemoveTitle", "Remove passkey?"),
      message: t(
        "settings.passkeyRemoveMessage",
        "{{name}} will no longer sign in to this account.",
        { name: label },
      ),
      confirmLabel: t("settings.passkeyRemove", "Remove"),
      danger: true,
      onConfirm: async () => {
        const { error } = await api.api.auth
          .passkeys({ id: p.id })
          .delete()
          .catch(() => ({ error: { status: 0, value: null } }));
        // NOTE: a 404 is a passkey already removed (in another tab): the list
        // catches up instead of reporting a failure.
        if (error && error.status !== 404) {
          const message =
            (error.status === 409 &&
              (error.value as ApiErrorPayload | null)?.error) ||
            t("settings.passkeyRemoveFailed", "Could not remove the passkey.");
          // NOTE: the dialog stays open on a throw; the toast says why.
          showToast(message, "error");
          throw new Error(message);
        }
        setPasskeys((current) => current.filter((x) => x.id !== p.id));
        showToast(
          t("settings.passkeyRemoved", "{{name}} removed.", { name: label }),
          "success",
        );
        // NOTE: a pending read (an add's reload) would bring the removed
        // passkey back; a new read supersedes it.
        void load();
      },
    });
  };

  return (
    <>
      {/* NOTE: no <form> around the section: the modals' forms are portaled
        out of the DOM but not out of React's tree, so their submit would
        bubble into an outer form's onSubmit. */}
      <SettingsSection
        title={t("settings.passkeys", "Passkeys")}
        description={t(
          "settings.passkeysDescription",
          "Sign in with your fingerprint, face or device PIN instead of a password.",
        )}
        footer={
          supported && framed ? (
            <a
              href={appHref("/settings/security")}
              target="_blank"
              rel="noopener"
              className={buttonClasses("primary")}
            >
              <KeyRound className="size-4" aria-hidden />
              {t("settings.passkeyAddInNewTab", "Add passkey in a new tab")}
            </a>
          ) : supported ? (
            <Button
              ref={addButtonRef}
              loading={openingAdd}
              onClick={() => void openAdd()}
            >
              <KeyRound className="size-4" aria-hidden />
              {t("settings.passkeyAdd", "Add passkey")}
            </Button>
          ) : undefined
        }
      >
        <DataBoundary
          loading={loading}
          error={errorStatus !== null}
          errorStatus={errorStatus}
          errorLabel={t(
            "settings.passkeysLoadError",
            "Could not load your passkeys.",
          )}
          onRetry={() => void load()}
          isEmpty={passkeys.length === 0}
          bare
          empty={
            supported ? null : (
              <p className="px-4 py-3.5 text-sm text-text-muted">
                {t(
                  "settings.passkeysUnsupported",
                  "This browser does not support passkeys.",
                )}
              </p>
            )
          }
        >
          {passkeys.map((p) => {
            const label = labelOf(p);
            const created = formatDate(p.createdAt, i18n.language);
            return (
              <SettingsRow
                key={p.id}
                label={label}
                description={
                  <>
                    {p.lastUsedAt
                      ? t(
                          "settings.passkeyMetaUsed",
                          "Added {{created}}, last used {{used}}",
                          {
                            created,
                            used: formatDate(p.lastUsedAt, i18n.language),
                          },
                        )
                      : t(
                          "settings.passkeyMeta",
                          "Added {{created}}, never used",
                          { created },
                        )}
                    {isLastWayIn && (
                      <span className="block">
                        {t(
                          "settings.passkeyLastWayIn",
                          "This is the only way into your account right now, so it cannot be removed until you add another.",
                        )}
                      </span>
                    )}
                  </>
                }
              >
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    aria-label={t(
                      "settings.passkeyRenameNamed",
                      "Rename {{name}}",
                      { name: label },
                    )}
                    onClick={() =>
                      rename.open({ id: p.id, name: p.name, label })
                    }
                  >
                    <Pencil className="size-4" aria-hidden />
                    {t("settings.passkeyRename", "Rename")}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={isLastWayIn}
                    aria-label={t(
                      "settings.passkeyRemoveNamed",
                      "Remove {{name}}",
                      { name: label },
                    )}
                    onClick={() => remove(p)}
                  >
                    <Trash2 className="size-4" aria-hidden />
                    {t("settings.passkeyRemove", "Remove")}
                  </Button>
                </div>
              </SettingsRow>
            );
          })}
        </DataBoundary>
      </SettingsSection>
      <ConfirmDialog modal={confirm} />
      <AddPasskeyModal
        modal={addModal}
        hasPassword={hasPassword}
        // NOTE: two-step verification may have been turned on or off in another tab since the page loaded.
        twoFactorEnabled={proof?.twoFactor ?? twoFactorEnabled}
        googleClientId={googleClientId}
        proveByRecentCode={proveByRecentCode}
        recentUntil={proof?.recentUntil ?? null}
        onRefused={() => void readRecentSignIn()}
        onAdded={added}
      />
      <RenamePasskeyModal
        modal={rename}
        onRenamed={(id, next) =>
          setPasskeys((current) =>
            current.map((p) => (p.id === id ? { ...p, name: next } : p)),
          )
        }
      />
    </>
  );
}
