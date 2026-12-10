import { Download, ShieldCheck } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  CodeInput,
  type CodeInputHandle,
  CopyButton,
  DataBoundary,
  FormField,
  Input,
  Modal,
  type ModalController,
  useModalController,
  useOnModalOpen,
  useToast,
} from "@/client/components";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import type { ApiErrorPayload } from "@/client/lib/types";
import { formatDate } from "@/client/lib/utils";
import { TWO_FACTOR_CODE_MAX_LENGTH } from "@/shared/text-limits";
import { SettingsRow, SettingsSection } from "./SettingsSection";

type Status = NonNullable<
  Awaited<ReturnType<(typeof api.api.auth)["2fa"]["get"]>>["data"]
>;

function errorText(value: unknown): string | null {
  return (value as ApiErrorPayload | null)?.error || null;
}

// NOTE: shown once, right after they are issued; the server keeps only
// hashes. Copy and a .txt download are the two ways to keep them.
function RecoveryCodes({ codes }: { codes: string[] }) {
  const { t } = useTranslation();
  const text = codes.join("\n");
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([`${text}\n`], { type: "text/plain" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "recovery-codes.txt";
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="space-y-3">
      <ul
        aria-label={t("settings.twoFactorRecoveryCodes", "Recovery codes")}
        className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md border border-border bg-bg-primary p-3 font-mono text-sm text-text-primary"
      >
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <CopyButton
          value={text}
          label={t("settings.twoFactorCopyCodes", "Copy recovery codes")}
        />
        <Button variant="secondary" size="sm" onClick={download}>
          <Download className="size-4" aria-hidden />
          {t("settings.twoFactorDownloadCodes", "Download")}
        </Button>
      </div>
    </div>
  );
}

type EnableStep =
  | { kind: "password" }
  | { kind: "scan"; secret: string; uri: string }
  | { kind: "codes"; codes: string[] };

function EnableTwoFactorModal({
  modal,
  onEnabled,
}: {
  modal: ModalController<void>;
  onEnabled: () => void;
}) {
  const { t } = useTranslation();
  const codeLabelId = useId();
  const codeInput = useRef<CodeInputHandle>(null);
  const [step, setStep] = useState<EnableStep>({ kind: "password" });
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);

  // NOTE: a rejected code clears the boxes while they are disabled; focus
  // goes back to the first one once they are usable again.
  useEffect(() => {
    if (step.kind === "scan" && error && !saving) codeInput.current?.focus();
  }, [step.kind, error, saving]);

  useOnModalOpen(modal, () => {
    submittingRef.current = false;
    setStep({ kind: "password" });
    setPassword("");
    setCode("");
    setError("");
    setSaving(false);
  });

  const run = async (fn: () => Promise<void>) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSaving(true);
    setError("");
    try {
      await fn();
    } catch {
      setError(
        t("settings.twoFactorFailed", "Something went wrong. Try again."),
      );
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  const start = (event: FormEvent) => {
    event.preventDefault();
    if (!password) return;
    void run(async () => {
      const { data, error: apiError } = await api.api.auth["2fa"].enroll.post({
        password,
      });
      if (apiError || !data) {
        setError(
          errorText(apiError?.value) ||
            t("settings.twoFactorFailed", "Something went wrong. Try again."),
        );
        return;
      }
      setPassword("");
      setStep({ kind: "scan", secret: data.secret, uri: data.otpauthUri });
    });
  };

  const confirm = (value: string) => {
    if (!/^\d{6}$/.test(value)) return;
    void run(async () => {
      const { data, error: apiError } = await api.api.auth[
        "2fa"
      ].enroll.confirm.post({ code: value });
      if (apiError || !data) {
        setCode("");
        setError(
          errorText(apiError?.value) ||
            t("settings.twoFactorFailed", "Something went wrong. Try again."),
        );
        return;
      }
      setStep({ kind: "codes", codes: data.recoveryCodes });
      onEnabled();
    });
  };

  const title = t(
    "settings.twoFactorEnableTitle",
    "Turn on two-step verification",
  );

  return (
    <Modal
      modal={modal}
      title={title}
      description={
        step.kind === "password"
          ? t(
              "settings.twoFactorEnablePasswordDescription",
              "Enter your password to confirm it is you.",
            )
          : step.kind === "scan"
            ? t(
                "settings.twoFactorScanDescription",
                "Scan the QR code with an authenticator app (Google Authenticator, 1Password, Authy, Microsoft Authenticator), then type the 6-digit code it shows.",
              )
            : t(
                "settings.twoFactorCodesDescription",
                "Two-step verification is on. Keep these recovery codes somewhere safe: each one signs you in once if you lose your phone, and they will not be shown again. Your other sessions stay signed in; change your password to sign them out.",
              )
      }
      // NOTE: once the recovery codes are on screen, the only way out is "I
      // saved my codes": they are never shown again, and Esc or a stray
      // click would throw away the only copy.
      closeDisabled={saving || step.kind === "codes"}
      // NOTE: also while the codes are up, which is what arms the Back and
      // reload guards: closeDisabled only covers the dialog's own exits.
      unsavedChanges={
        step.kind === "codes" || (step.kind === "password" && password !== "")
      }
      footer={({ requestClose }) =>
        step.kind === "codes" ? (
          <div className="flex justify-end">
            <Button size="sm" onClick={() => modal.close()}>
              {t("settings.twoFactorCodesSaved", "I saved my codes")}
            </Button>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              onClick={requestClose}
              disabled={saving}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            {step.kind === "password" ? (
              <Button
                size="sm"
                type="submit"
                form="two-factor-enable"
                loading={saving}
                disabled={!password}
              >
                {t("common.next", "Next")}
              </Button>
            ) : (
              <Button
                size="sm"
                loading={saving}
                disabled={!/^\d{6}$/.test(code)}
                onClick={() => confirm(code)}
              >
                {t("settings.twoFactorConfirm", "Turn on")}
              </Button>
            )}
          </div>
        )
      }
    >
      {step.kind === "password" && (
        <form id="two-factor-enable" onSubmit={start}>
          <FormField
            label={t("settings.currentPassword", "Current password")}
            error={error || null}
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
        </form>
      )}
      {step.kind === "scan" && (
        <div className="space-y-4">
          {/* NOTE: dark modules on white whatever the theme: scanners read
            inverted codes badly. */}
          <div className="mx-auto w-fit rounded-md bg-white p-3">
            <QRCodeSVG
              value={step.uri}
              size={176}
              role="img"
              aria-label={t(
                "settings.twoFactorQrLabel",
                "QR code for your authenticator app",
              )}
            />
          </div>
          <div className="space-y-1">
            <p className="text-sm text-text-secondary">
              {t(
                "settings.twoFactorManualEntry",
                "Can't scan? Enter this key in the app instead:",
              )}
            </p>
            <div className="flex items-center gap-2">
              <code
                data-testid="two-factor-secret"
                className="min-w-0 flex-1 rounded-md bg-bg-primary px-2 py-1 font-mono text-sm break-words text-text-primary"
              >
                {step.secret.match(/.{1,4}/g)?.join(" ")}
              </code>
              <CopyButton
                value={step.secret}
                label={t("settings.twoFactorCopySecret", "Copy key")}
              />
            </div>
          </div>
          <div className="space-y-1">
            <p
              id={codeLabelId}
              className="text-sm font-medium text-text-primary"
            >
              {t(
                "settings.twoFactorCodeLabel",
                "Code from your authenticator app",
              )}
            </p>
            <CodeInput
              ref={codeInput}
              value={code}
              onChange={(value) => {
                setCode(value);
                setError("");
              }}
              onComplete={confirm}
              disabled={saving}
              error={!!error}
              aria-labelledby={codeLabelId}
            />
            {error && (
              <p role="alert" className="text-sm text-error">
                {error}
              </p>
            )}
          </div>
        </div>
      )}
      {step.kind === "codes" && <RecoveryCodes codes={step.codes} />}
    </Modal>
  );
}

// NOTE: disabling and regenerating ask for the same two things, the password
// and a current code (or an unused recovery code), so they share one dialog.
type ProveAction = "disable" | "regenerate";

function ProveModal({
  modal,
  onDone,
}: {
  modal: ModalController<ProveAction>;
  onDone: (action: ProveAction) => void;
}) {
  const { t } = useTranslation();
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  const submittingRef = useRef(false);
  const action = modal.payload ?? "disable";

  useOnModalOpen(modal, () => {
    submittingRef.current = false;
    setPassword("");
    setCode("");
    setError("");
    setSaving(false);
    setCodes(null);
  });

  const canSubmit = password.length > 0 && code.trim().length > 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSaving(true);
    setError("");
    let closing = false;
    try {
      const body = { password, code: code.trim() };
      if (action === "disable") {
        const { error: apiError } =
          await api.api.auth["2fa"].disable.post(body);
        if (apiError) {
          setError(
            errorText(apiError.value) ||
              t("settings.twoFactorFailed", "Something went wrong. Try again."),
          );
          return;
        }
        closing = true;
        onDone(action);
        modal.close();
        return;
      }
      const { data, error: apiError } =
        await api.api.auth["2fa"]["recovery-codes"].post(body);
      if (apiError || !data) {
        setError(
          errorText(apiError?.value) ||
            t("settings.twoFactorFailed", "Something went wrong. Try again."),
        );
        return;
      }
      setPassword("");
      setCode("");
      setCodes(data.recoveryCodes);
      onDone(action);
    } catch {
      setError(
        t("settings.twoFactorFailed", "Something went wrong. Try again."),
      );
    } finally {
      if (!closing) {
        submittingRef.current = false;
        setSaving(false);
      }
    }
  };

  const disable = action === "disable";
  return (
    <Modal
      modal={modal}
      title={
        disable
          ? t(
              "settings.twoFactorDisableTitle",
              "Turn off two-step verification",
            )
          : t("settings.twoFactorRegenerateTitle", "New recovery codes")
      }
      description={
        codes
          ? t(
              "settings.twoFactorNewCodesDescription",
              "Your old recovery codes no longer work. Keep these somewhere safe: they will not be shown again.",
            )
          : disable
            ? t(
                "settings.twoFactorDisableDescription",
                "Your password will be enough to sign in again. Confirm with your password and a code.",
              )
            : t(
                "settings.twoFactorRegenerateDescription",
                "The codes you have now stop working. Confirm with your password and a code.",
              )
      }
      closeDisabled={saving || codes !== null}
      unsavedChanges={codes !== null || password !== "" || code !== ""}
      footer={({ requestClose }) =>
        codes ? (
          <div className="flex justify-end">
            <Button size="sm" onClick={() => modal.close()}>
              {t("settings.twoFactorCodesSaved", "I saved my codes")}
            </Button>
          </div>
        ) : (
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
              form="two-factor-prove"
              variant={disable ? "danger" : "primary"}
              loading={saving}
              disabled={!canSubmit}
            >
              {disable
                ? t("settings.twoFactorDisable", "Turn off")
                : t("settings.twoFactorRegenerate", "Generate new codes")}
            </Button>
          </div>
        )
      }
    >
      {codes ? (
        <RecoveryCodes codes={codes} />
      ) : (
        <form id="two-factor-prove" onSubmit={submit} className="space-y-4">
          <FormField
            label={t("settings.currentPassword", "Current password")}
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
              maxLength={TWO_FACTOR_CODE_MAX_LENGTH}
              disabled={saving}
              onChange={(e) => {
                setCode(e.target.value);
                setError("");
              }}
            />
          </FormField>
        </form>
      )}
    </Modal>
  );
}

export function SecurityTwoFactorSection() {
  const { t, i18n } = useTranslation();
  const { user, providers, signInMethods, updateSignInMethods } = useAuth();
  const { showToast } = useToast();
  const enableModal = useModalController();
  const proveModal = useModalController<ProveAction>();
  const [status, setStatus] = useState<Status | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);

  // NOTE: the session was loaded before the status read, and 2FA may have
  // been turned on or off since (another tab, another device). The passkey
  // form decides from the session whether to ask for a code, so a FRESH
  // status response is copied into it; the cached status is not, or it would
  // undo a change this tab just made.
  const syncRef = useRef(updateSignInMethods);
  syncRef.current = updateSignInMethods;

  const readRef = useRef(0);
  const load = useCallback(async () => {
    const read = ++readRef.current;
    const latest = () => read === readRef.current;
    setLoading(true);
    try {
      const { data, error } = await api.api.auth["2fa"].get();
      if (!latest()) return;
      if (error || !data) {
        setErrorStatus(error?.status ?? 0);
        return;
      }
      setErrorStatus(null);
      setStatus(data);
      syncRef.current({ twoFactor: data.enabled });
    } catch {
      if (latest()) setErrorStatus(0);
    } finally {
      if (latest()) setLoading(false);
    }
  }, []);

  // NOTE: leaving the screen (a logout, another account) ends every read in flight: a late answer
  // for the last account must not land on the next one's sign-in methods (Codex r4 on
  // fazer-ai/projects#633).
  useEffect(() => {
    void load();
    return () => {
      readRef.current += 1;
    };
  }, [load]);

  if (!user) return null;

  const enabled = status?.enabled ?? false;
  const hasPassword = signInMethods?.password === true;
  const description = providers.google
    ? t(
        "settings.twoFactorDescriptionGoogle",
        "After your password, ask for a code from an authenticator app. Signing in with a passkey or with Google does not ask for it: the passkey is already a second factor, and Google applies its own.",
      )
    : t(
        "settings.twoFactorDescription",
        "After your password, ask for a code from an authenticator app. Signing in with a passkey does not ask for it: the passkey is already a second factor.",
      );

  // NOTE: the change is applied to the cached status too, so a failed
  // follow-up read leaves the screen showing what the server just did.
  const changed = (next: boolean) => {
    updateSignInMethods({ twoFactor: next });
    setStatus((current) =>
      current
        ? {
            ...current,
            enabled: next,
            enabledAt: next ? new Date().toISOString() : null,
            recoveryCodesRemaining: next ? 10 : 0,
          }
        : current,
    );
    void load();
  };

  return (
    <>
      <SettingsSection
        title={t("settings.twoFactor", "Two-step verification")}
        description={description}
        footer={
          hasPassword && status ? (
            enabled ? (
              <Button
                variant="secondary"
                onClick={() => proveModal.open("disable")}
              >
                {t("settings.twoFactorDisable", "Turn off")}
              </Button>
            ) : (
              <Button onClick={() => enableModal.open()}>
                <ShieldCheck className="size-4" aria-hidden />
                {t("settings.twoFactorEnable", "Turn on")}
              </Button>
            )
          ) : undefined
        }
      >
        {hasPassword ? (
          <DataBoundary
            loading={loading && !status}
            error={errorStatus !== null && !status}
            errorStatus={errorStatus}
            errorLabel={t(
              "settings.twoFactorLoadError",
              "Could not load two-step verification.",
            )}
            onRetry={() => void load()}
          >
            <SettingsRow
              label={t("settings.twoFactorStatus", "Status")}
              description={
                status?.enabledAt
                  ? t("settings.twoFactorOnSince", "On since {{date}}", {
                      date: formatDate(status.enabledAt, i18n.language),
                    })
                  : undefined
              }
            >
              <Badge variant={enabled ? "success" : "secondary"}>
                {enabled
                  ? t("settings.twoFactorOn", "On")
                  : t("settings.twoFactorOff", "Off")}
              </Badge>
            </SettingsRow>
            {enabled && status && (
              <SettingsRow
                label={t("settings.twoFactorRecoveryCodes", "Recovery codes")}
                description={t(
                  "settings.twoFactorCodesRemaining",
                  "{{count}} unused",
                  { count: status.recoveryCodesRemaining },
                )}
              >
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => proveModal.open("regenerate")}
                >
                  {t("settings.twoFactorRegenerate", "Generate new codes")}
                </Button>
              </SettingsRow>
            )}
          </DataBoundary>
        ) : (
          <SettingsRow
            label={t("settings.twoFactorOff", "Off")}
            description={t(
              "settings.twoFactorNeedsPassword",
              "It protects the password sign-in, and this account signs in without one.",
            )}
          />
        )}
      </SettingsSection>
      <EnableTwoFactorModal
        modal={enableModal}
        onEnabled={() => changed(true)}
      />
      <ProveModal
        modal={proveModal}
        onDone={(action) => {
          if (action === "disable") {
            changed(false);
            showToast(
              t("settings.twoFactorDisabled", "Two-step verification is off."),
              "success",
            );
            return;
          }
          void load();
        }}
      />
    </>
  );
}
