import { KeyRound } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { Button, buttonClasses } from "@/client/components/Button";
import { DataBoundary } from "@/client/components/DataBoundary";
import { FormField } from "@/client/components/FormField";
import { GoogleSignInButton } from "@/client/components/GoogleSignInButton";
import { Input } from "@/client/components/Input";
import {
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import { useAuth } from "@/client/contexts/AuthContext";
import { isFramed } from "@/client/hooks/useFramedSignIn";
import { api } from "@/client/lib/api";
import { appHref } from "@/client/lib/pageOrganization";
import {
  PasskeyCancelled,
  PasskeyFailed,
  passkeyProof,
  passkeysSupported,
} from "@/client/lib/passkey";
import { apiErrorMessage, cn } from "@/client/lib/utils";
import { TWO_FACTOR_CODE_MAX_LENGTH } from "@/shared/text-limits";

type Options = NonNullable<
  Awaited<ReturnType<(typeof api.api.auth)["identity-proof"]["get"]>>["data"]
>;
type Confirmed =
  | { by: "google"; googleCredential: string }
  | { by: "passkey"; passkey: Awaited<ReturnType<typeof passkeyProof>> };
type Failure = { field: "password" | "code" | "other"; message: string };

// NOTE: fazer-ai/projects#1216 (docs/deletion.md). What a dialog asks to know that who is there is the
// person: only the ways the account has, and nothing at all right after a sign-in. The dialog renders
// `IdentityProofFields` inside its form, sends `body()` with the write, and hands every refusal to
// `refused`, which answers whether it was about the proof.
export function useIdentityProof(modal: ModalController) {
  const { t } = useTranslation();
  const [options, setOptions] = useState<Options | null>(null);
  const [loadError, setLoadError] = useState<number | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [confirmed, setConfirmed] = useState<Confirmed | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [asking, setAsking] = useState(false);
  // NOTE: an answer of a previous opening (a read, the browser's passkey dialog) changes nothing.
  const opening = useRef(0);

  const load = useCallback(async () => {
    const mine = opening.current;
    setOptions(null);
    setLoadError(null);
    const { data, error } = await api.api.auth["identity-proof"]
      .get()
      .catch(() => ({ data: null, error: { status: 0 } }));
    if (mine !== opening.current) return;
    if (error || !data) setLoadError(Number(error?.status ?? 0));
    else setOptions(data);
  }, []);

  useOnModalOpen(modal, () => {
    opening.current += 1;
    setPassword("");
    setCode("");
    setConfirmed(null);
    setFailure(null);
    setAsking(false);
    void load();
  });

  const confirmWithPasskey = async () => {
    const mine = opening.current;
    setAsking(true);
    setFailure(null);
    try {
      const passkey = await passkeyProof();
      if (mine === opening.current) setConfirmed({ by: "passkey", passkey });
    } catch (error) {
      if (mine !== opening.current || error instanceof PasskeyCancelled) return;
      setFailure({
        field: "other",
        message:
          (error instanceof PasskeyFailed && error.serverMessage) ||
          t(
            "identityProof.passkeyFailed",
            "The browser could not use the passkey. Try again, or confirm another way.",
          ),
      });
    } finally {
      if (mine === opening.current) setAsking(false);
    }
  };

  const ready =
    !!options &&
    !asking &&
    (options.recentSignIn ||
      !!confirmed ||
      (options.password &&
        password !== "" &&
        (!options.twoFactor || code.trim() !== "")));

  return {
    ready,
    asking,
    dirty: password !== "" || code !== "" || !!confirmed,
    body: () => {
      if (options?.recentSignIn) return undefined;
      if (confirmed?.by === "google")
        return { googleCredential: confirmed.googleCredential };
      if (confirmed?.by === "passkey") return { passkey: confirmed.passkey };
      return {
        password,
        ...(options?.twoFactor ? { code: code.trim() } : {}),
      };
    },
    refused: (error: { status?: unknown; value?: unknown } | null): boolean => {
      const refusal = (error?.value as { code?: unknown } | null)?.code;
      if (typeof refusal !== "string" || !refusal.startsWith("identity_"))
        return false;
      const why = refusal.slice("identity_".length);
      setFailure({
        field:
          why.startsWith("password") || why === "wrong_password"
            ? "password"
            : why === "wrong_code" || why === "code_locked"
              ? "code"
              : "other",
        message: apiErrorMessage(
          t,
          error,
          t("identityProof.failed", "Could not confirm it is you."),
        ),
      });
      // NOTE: a Google credential or a passkey answer that was refused is used again from its button.
      setConfirmed(null);
      // NOTE: the account asks for something else now: the 5 minutes since the sign-in ran out with the
      // dialog open, or the sign-in methods changed in another tab.
      if (
        why === "required" ||
        why === "password_off" ||
        (why === "wrong_code" && !options?.twoFactor)
      )
        void load();
      return true;
    },
    clearFailure: () => setFailure(null),
    view: {
      options,
      loadError,
      load,
      password,
      setPassword,
      code,
      setCode,
      confirmed,
      setConfirmed,
      failure,
      setFailure,
      asking,
      confirmWithPasskey,
    },
  };
}

export function IdentityProofFields({
  identity,
  disabled,
}: {
  identity: ReturnType<typeof useIdentityProof>;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const { providers } = useAuth();
  const {
    options,
    loadError,
    load,
    password,
    setPassword,
    code,
    setCode,
    confirmed,
    setConfirmed,
    failure,
    setFailure,
    asking,
    confirmWithPasskey,
  } = identity.view;
  const busy = disabled || asking;
  const { pathname } = useLocation();
  const [framed] = useState(isFramed);
  const googleHere = options?.google ? providers.google?.clientId : undefined;
  const passkeyHere = !!options?.passkey && passkeysSupported();
  // NOTE: inside the collab's frame neither works, as on the login page (`useFramedSignIn`): the
  // same page in a tab of its own is offered in their place.
  const google = framed ? undefined : googleHere;
  const passkey = !framed && passkeyHere;
  const elsewhere = framed && (!!googleHere || passkeyHere);
  const another = !!google || passkey || elsewhere;
  // NOTE: an account whose second factor went off meanwhile has no code field to say it in.
  const inField =
    !!options?.password &&
    !confirmed &&
    (failure?.field === "password" ||
      (failure?.field === "code" && options.twoFactor));
  const errorOf = (field: Failure["field"]) =>
    failure?.field === field ? failure.message : null;

  if (options?.recentSignIn) return null;
  return (
    <DataBoundary
      loading={!options && loadError === null}
      error={loadError !== null}
      errorStatus={loadError}
      onRetry={() => void load()}
      bare
      skeleton={
        <div className="space-y-2">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-10 w-full" />
        </div>
      }
    >
      <section
        className="space-y-4"
        aria-label={t("identityProof.title", "Confirm it is you")}
      >
        {confirmed ? (
          <p role="status" className="text-sm text-success">
            {t(
              "identityProof.confirmed",
              "Almost there. Schedule the deletion to finish.",
            )}
          </p>
        ) : (
          <>
            {options?.password && (
              <>
                {/* NOTE: not marked as required next to another way to confirm. */}
                <FormField
                  label={t("settings.currentPassword", "Current password")}
                  error={errorOf("password")}
                  required={!another}
                >
                  <Input
                    type="password"
                    showPasswordToggle
                    autoComplete="current-password"
                    value={password}
                    disabled={busy}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      setFailure(null);
                    }}
                  />
                </FormField>
                {options.twoFactor && (
                  <FormField
                    label={t(
                      "settings.twoFactorCodeLabel",
                      "Code from your authenticator app",
                    )}
                    helperText={t(
                      "settings.twoFactorCodeHint",
                      "Or one of your unused recovery codes.",
                    )}
                    error={errorOf("code")}
                    required={!another}
                  >
                    <Input
                      value={code}
                      autoComplete="one-time-code"
                      maxLength={TWO_FACTOR_CODE_MAX_LENGTH}
                      disabled={busy}
                      onChange={(e) => {
                        setCode(e.target.value);
                        setFailure(null);
                      }}
                    />
                  </FormField>
                )}
              </>
            )}
            {another &&
              (options?.password ? (
                <div className="flex items-center gap-3">
                  <div className="h-px flex-1 bg-border" />
                  <span className="text-xs text-text-secondary uppercase">
                    {t("auth.or", "or")}
                  </span>
                  <div className="h-px flex-1 bg-border" />
                </div>
              ) : (
                <p className="text-sm text-text-secondary">
                  {t(
                    "identityProof.ask",
                    "Confirm it is you to schedule the deletion.",
                  )}
                </p>
              ))}
            {elsewhere && (
              <a
                href={appHref(pathname)}
                target="_blank"
                rel="noopener"
                className={cn(buttonClasses("secondary"), "w-full")}
              >
                {t("identityProof.newTab", "Confirm in a new tab")}
              </a>
            )}
            {passkey && (
              <Button
                type="button"
                variant="secondary"
                className="w-full"
                disabled={disabled}
                loading={asking}
                onClick={() => void confirmWithPasskey()}
              >
                <KeyRound className="size-4" aria-hidden />
                {t("identityProof.withPasskey", "Confirm with a passkey")}
              </Button>
            )}
            {google && (
              <GoogleSignInButton
                clientId={google}
                disabled={busy}
                onCredential={(googleCredential) => {
                  setFailure(null);
                  setConfirmed({ by: "google", googleCredential });
                }}
                // NOTE: fazer-ai/projects#1624. The button fails on its own when its script is blocked,
                // each time it is drawn, so what the person's last try was answered stays.
                onError={() =>
                  setFailure(
                    (last) =>
                      last ?? {
                        field: "other",
                        message: t(
                          "auth.googleSignInFailed",
                          "Google sign-in failed",
                        ),
                      },
                  )
                }
              />
            )}
            {options && !options.password && !another && (
              <p className="text-sm text-text-secondary">
                {t(
                  "identityProof.none",
                  "To schedule the deletion, sign out, sign in again and come back here within 5 minutes. This account has no password, Google or passkey to confirm it is you.",
                )}
              </p>
            )}
          </>
        )}
        {failure && !inField && (
          <p role="alert" className="text-sm text-error">
            {failure.message}
          </p>
        )}
      </section>
    </DataBoundary>
  );
}
