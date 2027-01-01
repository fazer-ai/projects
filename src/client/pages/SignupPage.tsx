import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { Button, GoogleAuthButton, Input, useToast } from "@/client/components";
import { BrandLockup } from "@/client/components/BrandLockup";
import { CodeInput, type CodeInputHandle } from "@/client/components/CodeInput";
import { FramedSignInPanel } from "@/client/components/FramedSignInPanel";
import { SignupConsent } from "@/client/components/LegalLinks";
import { ServerRedirect } from "@/client/components/ServerRedirect";
import { signInExclusive, useAuth } from "@/client/contexts/AuthContext";
import { formatSeconds, useCountdown } from "@/client/hooks/useCountdown";
import { useFramedSignIn } from "@/client/hooks/useFramedSignIn";
import { useGoogleSignIn } from "@/client/hooks/useGoogleSignIn";
import { api } from "@/client/lib/api";
import type { AuthNavState } from "@/client/lib/authNavState";
import { signupOptions } from "@/client/lib/inviteSignup";
import { isServerRedirect, withRedirect } from "@/client/lib/safeRedirect";
import type { ApiErrorPayload } from "@/client/lib/types";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
} from "@/shared/password-limits";
import { resolveSafeRedirect } from "@/shared/safe-redirect";
import { EMAIL_MAX_LENGTH } from "@/shared/text-limits";

const CODE_LENGTH = 6;

// NOTE: fazer-ai/projects#1032. "pending": a sign-up with ACCOUNT_VERIFICATION=admin created the account,
// which waits for an administrator before it signs in anywhere.
type Step = "form" | "code" | "pending";

function errorText(value: unknown): string | undefined {
  return (value as ApiErrorPayload | undefined)?.error || undefined;
}

// biome-ignore lint/plugin/require-page-container: auth page renders its own centered layout outside <Layout>, so <PageContainer> does not apply
export function SignupPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { showToast } = useToast();
  const {
    user,
    login,
    providers,
    refresh,
    signupEnabled,
    passwordSignupEnabled,
    passwordResetEnabled,
    passwordLoginEnabled,
    accountVerification,
    setupRequired,
    legal,
  } = useAuth();
  const codeLabelId = useId();
  const codeMessageId = useId();
  const codeInput = useRef<CodeInputHandle>(null);
  const [step, setStep] = useState<Step>("form");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [codeError, setCodeError] = useState("");
  const [accountExists, setAccountExists] = useState(false);
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const countdown = useCountdown();
  // NOTE: where the visitor was going when the login screen sent them here (the MCP authorization
  // endpoint, Codex r1 on #642), validated like the login screen's.
  const redirectTo =
    resolveSafeRedirect(searchParams.get("redirect"), window.location.origin) ??
    "/";
  // NOTE: fazer-ai/projects#650. On the way back to an invite, the sign-up is the invite's: offered
  // with sign-up closed, and the token goes with every request that creates the account.
  const signup = signupOptions(
    {
      signupEnabled,
      passwordSignupEnabled,
      passwordResetEnabled,
      passwordLoginEnabled,
      accountVerification,
      setupRequired,
      providers,
    },
    redirectTo,
  );
  const inviteToken = signup.inviteToken ?? undefined;
  const passwordForm = signup.password;
  const {
    pending: googlePending,
    signIn: signInWithGoogle,
    signInWithCode: signInWithGoogleCode,
  } = useGoogleSignIn({
    onError: setError,
    redirectTo,
    inviteToken,
  });
  const framedSignIn = useFramedSignIn({ redirectTo, refresh });
  const authPending = loading || googlePending;
  const providerButton = [
    // NOTE: a provider's button, which the "or" divider separates from the form.
    providers.google,
  ].some(Boolean);
  // NOTE: Synchronous cross-method lock so a Google credential callback, a
  // form submit and a completed code (which submits itself) cannot both pass
  // their guards before React commits the pending state update.
  const authInFlightRef = useRef(false);
  // NOTE: asking for a code signs nobody in, so it does not hold the lock a Google callback checks:
  // a credential that lands while the code request is out is used, not dropped (Codex r4 on #642).
  const codeRequestRef = useRef(false);

  const genericError = t(
    "auth.genericError",
    "Something went wrong. Please try again.",
  );

  // NOTE: back to the first box after a wrong code, once the boxes are enabled
  // again (a disabled input refuses focus).
  useEffect(() => {
    if (step === "code" && codeError && !loading) codeInput.current?.focus();
  }, [step, codeError, loading]);

  if (user) {
    return isServerRedirect(redirectTo) ? (
      <ServerRedirect to={redirectTo} />
    ) : (
      <Navigate to={redirectTo} replace />
    );
  }
  // NOTE: Public signup is opt-in (SIGNUP_ENABLED), and the password form also
  // needs a mail provider. With neither form nor Google there is nothing to
  // show; SetupGate already covers the first-run case.
  if (!signup.available) {
    return <Navigate to={withRedirect("/login", redirectTo)} replace />;
  }

  const handleGoogleCredential = (credential: string) => {
    if (authInFlightRef.current) return;
    authInFlightRef.current = true;
    setError("");
    void signInWithGoogle(credential).finally(() => {
      authInFlightRef.current = false;
    });
  };

  const handleGoogleCode = (googleCode: string) => {
    if (authInFlightRef.current) return;
    authInFlightRef.current = true;
    setError("");
    void signInWithGoogleCode(googleCode).finally(() => {
      authInFlightRef.current = false;
    });
  };

  const requestCode = async (): Promise<boolean> => {
    try {
      const post = (headers?: Record<string, string>) =>
        api.api.auth.signup.start.post({ email, inviteToken }, { headers });
      let answer: Awaited<ReturnType<typeof post>> | null = null;
      answer ??= await post();
      const { data, error: apiError } = answer;
      if (apiError) {
        setError(errorText(apiError.value) ?? genericError);
        return false;
      }
      countdown.start(data?.resendAfterSeconds ?? 60);
      return true;
    } catch {
      setError(genericError);
      return false;
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (authInFlightRef.current || codeRequestRef.current) return;
    setError("");

    if (password !== confirmPassword) {
      setError(t("auth.passwordsNoMatch", "Passwords do not match"));
      return;
    }
    // NOTE: checked here and not only by the input's maxLength, which a browser
    // does not enforce on autofilled or scripted values: past this point the
    // limit would only surface as a 422 after a code was already mailed.
    if (password.length > MAX_PASSWORD_LENGTH) {
      setError(
        t("auth.passwordMaxLength", "Must be at most {{max}} characters", {
          max: MAX_PASSWORD_LENGTH,
        }),
      );
      return;
    }

    // NOTE: fazer-ai/projects#1032. With ACCOUNT_VERIFICATION=admin no code is mailed: the account is
    // created from the email and the password at once, pending unless an invite brought the person.
    if (accountVerification === "admin") {
      await finishSignup(null);
      return;
    }

    codeRequestRef.current = true;
    setLoading(true);
    const sent = await requestCode();
    codeRequestRef.current = false;
    setLoading(false);
    if (sent) {
      setCode("");
      setCodeError("");
      setAccountExists(false);
      setStep("code");
    }
  };

  const handleResend = async () => {
    if (resending || countdown.remaining > 0) return;
    setError("");
    setCodeError("");
    setResending(true);
    const sent = await requestCode();
    setResending(false);
    if (sent) {
      // NOTE: the earlier code still works (a code only dies by expiring or
      // being used), so whatever the user already typed is left alone.
      showToast(t("auth.signupCode.resent", "New code sent."), "success");
      codeInput.current?.focus();
    }
  };

  // NOTE: `candidate` is the mailed code, or null for the sign-up with no code (fazer-ai/projects#1032).
  const finishSignup = async (candidate: string | null) => {
    if (
      authInFlightRef.current ||
      (candidate !== null && !/^\d{6}$/.test(candidate))
    )
      return;
    authInFlightRef.current = true;
    setCodeError("");
    setError("");
    setLoading(true);
    try {
      // NOTE: under the lock every logout takes, like the login screen's sign-ins (Codex r1 on #642).
      const post = (headers?: Record<string, string>) =>
        signInExclusive(async (signal) => {
          const answer = await api.api.auth.signup.post(
            {
              email,
              ...(candidate === null ? {} : { code: candidate }),
              password,
              inviteToken,
            },
            { fetch: { signal }, headers },
          );
          if (!answer.error && answer.data && "user" in answer.data) {
            const created = answer.data.user;
            if (created) login(created);
          }
          return answer;
        });
      let answer: Awaited<ReturnType<typeof post>> | null = null;
      answer ??= await post();
      const { data, error: apiError } = answer;
      if (apiError) {
        if (apiError.status === 400 && candidate !== null) {
          setCodeError(
            errorText(apiError.value) ??
              t(
                "auth.signupCode.invalid",
                "Invalid or expired code. Check the latest email or request a new code.",
              ),
          );
          setCode("");
        } else if (apiError.status === 409) {
          setAccountExists(true);
          setError(
            errorText(apiError.value) ??
              t(
                "auth.signupCode.accountExists",
                "This email already has an account. Log in instead.",
              ),
          );
        } else {
          setError(errorText(apiError.value) ?? genericError);
        }
        return;
      }
      if (data && "pending" in data && data.pending) {
        setStep("pending");
        return;
      }
      // NOTE: a server destination is followed by the `user` branch above on the re-render `login`
      // causes.
      if (
        data &&
        "user" in data &&
        data.user &&
        !isServerRedirect(redirectTo)
      ) {
        navigate(redirectTo, { replace: true });
      }
    } catch {
      setError(genericError);
    } finally {
      authInFlightRef.current = false;
      setLoading(false);
    }
  };

  const errorBanner = error ? (
    <div
      role="alert"
      className="rounded-lg border border-error bg-error-soft px-4 py-2 text-sm text-error"
    >
      {error}
      {accountExists && (
        <>
          {" "}
          <Link
            to={withRedirect("/login", redirectTo)}
            state={{ email: email.trim() } satisfies AuthNavState}
            className="font-medium underline"
          >
            {t("auth.login", "Login")}
          </Link>
        </>
      )}
    </div>
  ) : null;

  let content: ReactNode;
  if (step === "pending") {
    content = (
      <div
        role="status"
        className="space-y-4 rounded-2xl border border-border bg-bg-secondary p-8"
      >
        <h1 className="text-xl font-semibold text-text-primary">
          {t("auth.signupPending.title", "Request received")}
        </h1>
        <p className="text-sm text-text-secondary">
          {/* NOTE: Codex r2 on #1077. The reset is promised only where the login screen offers it (an
              install with no mail has none). */}
          {passwordResetEnabled
            ? t(
                "auth.signupPending.body",
                "If this address has no account yet, an administrator reviews the request before you can sign in with your email and password. If you already have an account, sign in or reset your password from the login screen.",
              )
            : t(
                "auth.signupPending.bodyNoReset",
                "If this address has no account yet, an administrator reviews the request before you can sign in with your email and password. If you already have an account, sign in from the login screen.",
              )}
        </p>
        <Link
          to={withRedirect("/login", redirectTo)}
          state={{ email: email.trim() } satisfies AuthNavState}
          className="text-sm font-medium text-accent underline"
        >
          {t("auth.signupPending.toLogin", "Back to login")}
        </Link>
      </div>
    );
  } else if (step === "code") {
    content = (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void finishSignup(code);
        }}
        className="space-y-4 rounded-2xl border border-border bg-bg-secondary p-8"
      >
        <h1
          id={codeLabelId}
          className="text-center text-2xl font-semibold text-text-primary"
        >
          {t("auth.signupCode.title", "Confirm your email")}
        </h1>
        {/* NOTE: the server answers the same for an address that already has
          an account (it gets a note instead of a code), and so does this
          screen. */}
        <p className="text-center text-sm text-text-secondary">
          {t(
            "auth.signupCode.description",
            "We've sent a 6-digit code to {{email}}. It expires in 15 minutes.",
            { email },
          )}{" "}
          <button
            type="button"
            className="font-medium text-accent hover:underline"
            onClick={() => {
              setError("");
              setCodeError("");
              setStep("form");
            }}
          >
            {t("auth.signupCode.changeEmail", "Change email")}
          </button>
        </p>
        {errorBanner}
        <div>
          <CodeInput
            ref={codeInput}
            value={code}
            onChange={(next) => {
              setCode(next);
              if (codeError) setCodeError("");
            }}
            onComplete={(complete) => void finishSignup(complete)}
            length={CODE_LENGTH}
            disabled={loading}
            error={!!codeError}
            autoFocus
            aria-labelledby={codeLabelId}
            aria-describedby={codeError ? codeMessageId : undefined}
          />
          {codeError && (
            <p
              id={codeMessageId}
              role="alert"
              className="mt-2 text-center text-sm text-error"
            >
              {codeError}
            </p>
          )}
          <div className="mt-3 text-center text-sm">
            {countdown.remaining > 0 ? (
              <span className="text-text-muted">
                {t("auth.signupCode.resendIn", "Send again in {{time}}", {
                  time: formatSeconds(countdown.remaining),
                })}
              </span>
            ) : (
              <button
                type="button"
                onClick={handleResend}
                disabled={resending}
                className="font-medium text-accent hover:underline disabled:opacity-60"
              >
                {resending
                  ? t("auth.signupCode.sending", "Sending...")
                  : t("auth.signupCode.resend", "Send again")}
              </button>
            )}
          </div>
        </div>
        <Button
          type="submit"
          loading={loading}
          disabled={loading || !/^\d{6}$/.test(code)}
          className="w-full"
        >
          {loading
            ? t("auth.creatingAccount", "Creating account...")
            : t("auth.signupCode.submit", "Create account")}
        </Button>

        <SignupConsent legal={legal} />
      </form>
    );
  } else {
    content = (
      <form
        onSubmit={handleSubmit}
        className="space-y-4 rounded-2xl border border-border bg-bg-secondary p-8"
      >
        <h1 className="mb-2 text-center text-2xl font-semibold text-text-primary">
          {t("auth.createAccount", "Create Account")}
        </h1>

        {errorBanner}

        {providers.google && framedSignIn.framed ? (
          <FramedSignInPanel
            waiting={framedSignIn.waiting}
            onOpen={framedSignIn.open}
          />
        ) : providers.google ? (
          <GoogleAuthButton
            provider={providers.google}
            pending={googlePending}
            busy={authPending}
            onCredential={handleGoogleCredential}
            onCode={handleGoogleCode}
            onError={setError}
          />
        ) : null}

        {providerButton && passwordForm && (
          <div className="flex items-center gap-3">
            <div className="h-px flex-1 bg-border" />
            <span className="text-xs text-text-secondary uppercase">
              {t("auth.or", "or")}
            </span>
            <div className="h-px flex-1 bg-border" />
          </div>
        )}

        {passwordForm && (
          <>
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
                maxLength={EMAIL_MAX_LENGTH}
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                disabled={authPending}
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
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={MIN_PASSWORD_LENGTH}
                disabled={authPending}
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
                id="confirmPassword"
                maxLength={MAX_PASSWORD_LENGTH}
                type="password"
                autoComplete="new-password"
                showPasswordToggle
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
                minLength={MIN_PASSWORD_LENGTH}
                disabled={authPending}
                placeholder="••••••••"
              />
            </div>

            <Button
              type="submit"
              loading={loading}
              disabled={authPending}
              className="w-full"
            >
              {accountVerification === "email"
                ? loading
                  ? t("auth.signupCode.sending", "Sending...")
                  : t("auth.signupCode.sendCode", "Continue")
                : loading
                  ? t("auth.creatingAccount", "Creating account...")
                  : t("auth.signupCode.submit", "Create account")}
            </Button>
          </>
        )}

        <SignupConsent legal={legal} />
      </form>
    );
  }

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-bg-primary p-4">
      <div className="w-full max-w-md">
        <div className="mb-12 text-center">
          <BrandLockup size="lg" className="justify-center" />
        </div>

        {content}

        <p className="mt-4 text-center text-text-secondary">
          {t("auth.hasAccount", "Already have an account?")}{" "}
          <Link
            to={withRedirect("/login", redirectTo)}
            className="font-medium text-accent hover:underline"
          >
            {t("auth.login", "Login")}
          </Link>
        </p>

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
