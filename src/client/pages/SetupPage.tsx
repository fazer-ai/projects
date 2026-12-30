import { type FormEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, useNavigate, useSearchParams } from "react-router";
import {
  Button,
  GoogleCodeSignInButton,
  GoogleSignInButton,
  Input,
} from "@/client/components";
import { BrandLockup } from "@/client/components/BrandLockup";
import { SignupConsent } from "@/client/components/LegalLinks";
import {
  NewOrganizationFields,
  useNewOrganizationForm,
} from "@/client/components/NewOrganizationFields";
import { signInExclusive, useAuth } from "@/client/contexts/AuthContext";
import { useGoogleSignIn } from "@/client/hooks/useGoogleSignIn";
import { api } from "@/client/lib/api";
import type { ApiErrorPayload } from "@/client/lib/types";
import { apiErrorMessage, cn } from "@/client/lib/utils";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
} from "@/shared/password-limits";
import { EMAIL_MAX_LENGTH } from "@/shared/text-limits";

// NOTE: First-run setup: the setup token from the boot log, the organization's name and address, both
// optional (fazer-ai/projects#851: organization 1 takes them, or in `multi` the operator's own; empty,
// organization 1 stays "Organização" at `org`), then the initial ADMIN by email and password
// (fazer-ai/projects#1021, which needs neither Google nor mail) or, when GOOGLE_CLIENT_ID is set, by
// the Google button. The organization sits outside the password form and the token at its end, right
// before the button, as in the template (fazer-ai/projects#1105). With PASSWORD_LOGIN_ENABLED=false (fazer-ai/projects#1032, the internal
// instance) the password form is not drawn and Google is the only way, which the boot then requires.
// biome-ignore lint/plugin/require-page-container: auth page renders its own centered layout outside <Layout>, so <PageContainer> does not apply
export function SetupPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const {
    user,
    providers,
    setupTokenRequired,
    refresh,
    legal,
    login,
    passwordLoginEnabled,
  } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const [token, setToken] = useState(() => searchParams.get("token") ?? "");
  const tokenInputRef = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const [tokenError, setTokenError] = useState("");
  const tokenFieldRef = useRef<HTMLDivElement>(null);
  const confirmInputRef = useRef<HTMLInputElement>(null);
  const [passwordPending, setPasswordPending] = useState(false);
  const [error, setError] = useState("");
  const errorRef = useRef<HTMLDivElement>(null);
  // NOTE: the error line sits above the organization fields, out of view on a short screen
  // after a submit from the bottom of the form; it is brought into view and, as an alert, announced.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);
  // NOTE: fazer-ai/projects#1110. A refused token (the server restarted after the link was opened, say) is
  // told under its field, like an empty one; every other refusal goes to the line above.
  const showRefusal = (message: string, code: unknown) => {
    if (code === "invalid_setup_token" && tokenInputRef.current)
      setTokenError(message);
    else setError(message);
  };
  const clearRefusals = () => {
    setError("");
    setTokenError("");
  };
  const inFlightRef = useRef(false);
  const organization = useNewOrganizationForm();
  // NOTE: the Google popup has already run when its answer lands, so an address out of format is
  // said here and the sign-in is not sent; the person fixes it and presses the button again.
  const organizationReady = () => {
    if (organization.valid) return true;
    setError(t("setup.organizationInvalid", "Fix the organization's address."));
    return false;
  };
  const {
    pending: googlePending,
    signIn: signInWithGoogle,
    signInWithCode: signInWithGoogleCode,
  } = useGoogleSignIn({
    // NOTE: Re-read /auth/me on any failure. The interesting case is setup
    // having been completed elsewhere (another replica, a racing operator, or
    // the advisory-lock race lost inside upsertGoogleUser): the server then
    // answers 403 "sign-ups are disabled", which is accurate and useless here,
    // because this client still believes `setupRequired` and would strand the
    // operator on /setup until a manual reload. Refreshing flips the flag and
    // SetupGate moves them on. On an ordinary bad-token error nothing changes
    // but one request.
    onError: (message, code) => {
      showRefusal(message, code);
      void refresh();
    },
  });

  const handleGoogleCredential = (credential: string) => {
    if (inFlightRef.current) return;
    clearRefusals();
    if (!organizationReady()) return;
    inFlightRef.current = true;
    void signInWithGoogle(
      credential,
      token || undefined,
      organization.body(),
    ).finally(() => {
      inFlightRef.current = false;
    });
  };

  const handleGoogleCode = (code: string) => {
    if (inFlightRef.current) return;
    clearRefusals();
    if (!organizationReady()) return;
    inFlightRef.current = true;
    void signInWithGoogleCode(
      code,
      token || undefined,
      organization.body(),
    ).finally(() => {
      inFlightRef.current = false;
    });
  };

  const pending = googlePending || passwordPending;
  const dividerBeforeGoogle = [
    // NOTE: what sits above the Google button, which the "or" divider separates it from.
    passwordLoginEnabled,
  ].some(Boolean);
  // NOTE: the field is disabled while the request is out, which drops its focus, so a refusal waits for
  // it to be enabled again. The scroll brings the message under the field too, not only the input.
  useEffect(() => {
    if (!tokenError || pending) return;
    tokenInputRef.current?.focus();
    tokenFieldRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [tokenError, pending]);

  // NOTE: fazer-ai/projects#1021. Under the lock every logout takes, like the password login, so a
  // logout still on its way from another tab cannot clear the cookie this sets. A failure re-reads
  // /auth/me for the same reason the Google path does: setup completed elsewhere answers 403.
  const handlePasswordSetup = async (event: FormEvent) => {
    event.preventDefault();
    if (inFlightRef.current) return;
    clearRefusals();
    // NOTE: the form takes no part in the browser's own check (noValidate), so every refusal comes from
    // here, in this order, in any browser and in the tests alike. First the token, told under its field,
    // which takes focus, so the message and the field are in view together on a short screen: empty or
    // blank, it would post a request bound to answer 401 and spend a strict
    // credential attempt. A server that does not require the token sets no field, and setup runs
    // without one.
    if (setupTokenRequired && !token.trim()) {
      setTokenError(
        t("setup.tokenMissing", "Enter the setup token from the server log."),
      );
      tokenInputRef.current?.focus();
      return;
    }
    // NOTE: then the other fields. Enter in the token field, the last one, submits the form like a click
    // on its button, with the email or the password perhaps still empty: the form's validity is read
    // here and the browser points at the first field to fix, so nothing is posted.
    const form = event.currentTarget;
    if (form instanceof HTMLFormElement && !form.checkValidity()) {
      form.reportValidity();
      return;
    }
    // NOTE: the mismatch is told at the confirmation field, which takes focus, so it is in view on a
    // short screen; the page's error line sits above the organization fields.
    if (password !== confirmPassword) {
      setMismatch(true);
      confirmInputRef.current?.focus();
      return;
    }
    if (!organizationReady()) return;
    inFlightRef.current = true;
    setPasswordPending(true);
    try {
      const { data, error: apiError } = await signInExclusive(
        async (signal) => {
          const answer = await api.api.auth.setup.post(
            {
              email,
              password,
              ...(token ? { setupToken: token } : {}),
              organization: organization.body(),
            },
            { fetch: { signal } },
          );
          if (!answer.error && answer.data?.user) login(answer.data.user);
          return answer;
        },
      );
      if (apiError) {
        // NOTE: through the status-aware formatter, not a cast: a proxy's JSON object or a 5xx's raw
        // text never reaches the alert, while a 4xx refusal (a wrong token) keeps its reason.
        showRefusal(
          apiErrorMessage(
            t,
            apiError,
            t("setup.passwordFailed", "Could not create the account."),
          ),
          (apiError.value as ApiErrorPayload | null)?.code,
        );
        void refresh();
        return;
      }
      if (data?.user) {
        navigate("/", { replace: true });
        return;
      }
      // NOTE: a 200 with no user is not the API's answer (a proxy's HTML page, say): inconclusive, so
      // say so and let /auth/me tell whether the account was created.
      setError(t("setup.passwordFailed", "Could not create the account."));
      void refresh();
    } catch {
      setError(
        t("auth.genericError", "Something went wrong. Please try again."),
      );
      // NOTE: the account may have been created and only the answer lost; /auth/me tells.
      void refresh();
    } finally {
      inFlightRef.current = false;
      setPasswordPending(false);
    }
  };

  // NOTE: Drop the token from the URL once captured so it does not linger in
  // history or leak via the Referer header. The field keeps the captured value.
  useEffect(() => {
    const leftInUrl = [
      // NOTE: what the page reads from its address once.
      "token",
    ].some((name) => searchParams.has(name));
    if (leftInUrl) {
      setSearchParams({}, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  // NOTE: the setup token sits at the end of the form, right before its button, as in the template. It
  // gates the Google button and the organization fields too, so with password sign-in off it sits
  // right before the Google button instead. Inside the form, Enter in it is an ordinary submit, which
  // the handler refuses while any other field is invalid, and an empty token is caught before the call.
  const tokenField = setupTokenRequired ? (
    <div ref={tokenFieldRef}>
      <label
        htmlFor="token"
        className="mb-1 block text-sm font-medium text-text-primary"
      >
        {t("setup.tokenLabel", "Setup token")}
      </label>
      <Input
        ref={tokenInputRef}
        id="token"
        type="password"
        showPasswordToggle
        secret
        value={token}
        onChange={(e) => {
          setToken(e.target.value);
          setTokenError("");
        }}
        errorMessage={tokenError || undefined}
        required
        disabled={pending}
        helperText={t(
          "setup.tokenHint",
          "Printed in the server log on first start.",
        )}
      />
      {/* NOTE: Enter in the empty token field leaves the focus where it is, so moving it there says
      nothing, and the message under the field is not a live region: this one announces it. */}
      <p role="status" className="sr-only">
        {tokenError}
      </p>
    </div>
  ) : null;

  // NOTE: The `!setupRequired` bounce is owned by SetupGate so this page can
  // stay focused on the bootstrap. Keep the signed-in guard for the brief
  // window between the auto-login state flip and the hook's navigate("/").
  if (user) return <Navigate to="/" replace />;

  return (
    // NOTE: sized and scrolled like the login screen, see there (#108).
    <div className="flex h-dvh flex-col items-center overflow-y-auto bg-bg-primary p-4">
      <div className="my-auto w-full max-w-md">
        <div className="mb-12 text-center">
          <BrandLockup size="lg" className="justify-center" />
        </div>

        <div className="space-y-4 rounded-2xl border border-border bg-bg-secondary p-8">
          <div className="mb-2 text-center">
            <h1 className="text-2xl font-semibold text-text-primary">
              {t("setup.title", "Create the admin account")}
            </h1>
            <p className="mt-1 text-sm text-text-secondary">
              {t(
                "setup.subtitle",
                "This is the first run. Create the initial administrator account to finish setup.",
              )}
            </p>
          </div>

          {error && (
            <div
              ref={errorRef}
              role="alert"
              className="rounded-lg border border-error bg-error-soft px-4 py-2 text-sm text-error"
            >
              {error}
            </div>
          )}

          <NewOrganizationFields
            form={organization}
            disabled={pending}
            nameLabel={t("setup.organizationName", "Organization name")}
            onEdit={() => setError("")}
          />

          {/* NOTE: fazer-ai/projects#1032. With PASSWORD_LOGIN_ENABLED=false the first administrator comes
          from Google alone, which the boot then requires: POST /auth/setup answers 403. */}
          {passwordLoginEnabled && (
            <form
              onSubmit={handlePasswordSetup}
              noValidate
              className="space-y-4"
            >
              <div>
                <label
                  htmlFor="email"
                  className="mb-1 block text-sm font-medium text-text-primary"
                >
                  {t("auth.email", "Email")}
                </label>
                <Input
                  id="email"
                  type="email"
                  autoComplete="email"
                  maxLength={EMAIL_MAX_LENGTH}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  disabled={pending}
                  placeholder={t("auth.emailPlaceholder", "you@example.com")}
                />
              </div>

              <div>
                <label
                  htmlFor="password"
                  className="mb-1 block text-sm font-medium text-text-primary"
                >
                  {t("auth.password", "Password")}
                </label>
                <Input
                  id="password"
                  maxLength={MAX_PASSWORD_LENGTH}
                  type="password"
                  autoComplete="new-password"
                  showPasswordToggle
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setMismatch(false);
                  }}
                  required
                  minLength={MIN_PASSWORD_LENGTH}
                  disabled={pending}
                  placeholder="••••••••"
                  helperText={t(
                    "auth.passwordMinLength",
                    "Must be at least 8 characters",
                  )}
                />
              </div>

              <div>
                <label
                  htmlFor="confirmPassword"
                  className="mb-1 block text-sm font-medium text-text-primary"
                >
                  {t("auth.confirmPassword", "Confirm Password")}
                </label>
                <Input
                  ref={confirmInputRef}
                  id="confirmPassword"
                  maxLength={MAX_PASSWORD_LENGTH}
                  type="password"
                  autoComplete="new-password"
                  showPasswordToggle
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    setMismatch(false);
                  }}
                  errorMessage={
                    mismatch
                      ? t("auth.passwordsNoMatch", "Passwords do not match")
                      : undefined
                  }
                  required
                  minLength={MIN_PASSWORD_LENGTH}
                  disabled={pending}
                  placeholder="••••••••"
                />
                {/* NOTE: as for the token: Enter in this field leaves the focus where it is, and the
                message under it is not a live region. */}
                <p role="status" className="sr-only">
                  {mismatch &&
                    t("auth.passwordsNoMatch", "Passwords do not match")}
                </p>
              </div>

              {tokenField}

              <Button
                type="submit"
                loading={passwordPending}
                disabled={pending}
                className="w-full"
              >
                {t("setup.createWithPassword", "Create admin account")}
              </Button>
            </form>
          )}

          {!passwordLoginEnabled && tokenField}

          {providers.google && (
            <>
              {dividerBeforeGoogle && (
                <div className="flex items-center gap-3">
                  <div className="h-px flex-1 bg-border" />
                  <span className="text-xs text-text-secondary uppercase">
                    {t("auth.or", "or")}
                  </span>
                  <div className="h-px flex-1 bg-border" />
                </div>
              )}
              <div
                className={cn({ "opacity-50": googlePending })}
                aria-busy={googlePending}
              >
                {providers.google.flow === "code" ? (
                  <GoogleCodeSignInButton
                    clientId={providers.google.clientId}
                    onCode={handleGoogleCode}
                    disabled={pending}
                    onError={() =>
                      setError(
                        t("auth.googleSignInFailed", "Google sign-in failed"),
                      )
                    }
                  />
                ) : (
                  <GoogleSignInButton
                    clientId={providers.google.clientId}
                    onCredential={handleGoogleCredential}
                    disabled={pending}
                    // NOTE: fazer-ai/projects#1630. It fails on its own when its script is blocked, each time it
                    // is drawn, so what the person's last try was answered stays.
                    onError={() => {
                      if (tokenError) return;
                      setError(
                        (last) =>
                          last ||
                          t("auth.googleSignInFailed", "Google sign-in failed"),
                      );
                    }}
                  />
                )}
              </div>
            </>
          )}

          <SignupConsent legal={legal} className="mt-4" />
        </div>

        <footer className="mt-12 text-center">
          <p className="text-xs text-text-muted">
            {"© "}
            {new Date().getFullYear()}{" "}
            <a
              href="https://fazer.ai"
              className="text-text-secondary hover:text-text-primary hover:underline"
              target="_blank"
              rel="noopener noreferrer"
            >
              {/* biome-ignore lint/style/noJsxLiterals: brand name displayed verbatim */}
              fazer.ai
            </a>
          </p>
        </footer>
      </div>
    </div>
  );
}
