import {
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router";
import { Button, Input, useToast } from "@/client/components";
import { BrandLockup } from "@/client/components/BrandLockup";
import { CodeInput, type CodeInputHandle } from "@/client/components/CodeInput";
import { useAuth } from "@/client/contexts/AuthContext";
import { formatSeconds, useCountdown } from "@/client/hooks/useCountdown";
import { api } from "@/client/lib/api";
import { type AuthNavState, readAuthNavState } from "@/client/lib/authNavState";
import { withRedirect } from "@/client/lib/safeRedirect";
import type { ApiErrorPayload } from "@/client/lib/types";
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
} from "@/shared/password-limits";
import { resolveSafeRedirect } from "@/shared/safe-redirect";
import { EMAIL_MAX_LENGTH } from "@/shared/text-limits";

const CODE_LENGTH = 6;

type Step = "email" | "code" | "password";

function errorText(value: unknown): string | undefined {
  return (value as ApiErrorPayload | undefined)?.error || undefined;
}

function AuthCard({ children, role }: { children: ReactNode; role?: "alert" }) {
  return (
    <div
      role={role}
      className="space-y-4 rounded-2xl border border-border bg-bg-secondary p-8"
    >
      {children}
    </div>
  );
}

// biome-ignore lint/plugin/require-page-container: auth page renders its own centered layout outside <Layout>, so <PageContainer> does not apply
export function ForgotPasswordPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  // NOTE: where the visitor was going when the login screen sent them here (the MCP authorization
  // endpoint, Codex r2 on #642): both ways back to login keep it.
  const loginPath = withRedirect(
    "/login",
    resolveSafeRedirect(searchParams.get("redirect"), window.location.origin) ??
      "/",
  );
  const { showToast } = useToast();
  const { passwordResetEnabled, passwordLoginEnabled, refresh, user, logout } =
    useAuth();
  const codeLabelId = useId();
  const codeMessageId = useId();
  const codeInput = useRef<CodeInputHandle>(null);
  // NOTE: a completed code submits itself, and a click on "confirm" can land
  // in the same tick; this is the synchronous guard the state update is not.
  const verifying = useRef(false);

  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState(
    () => readAuthNavState(location.state).email ?? "",
  );
  const [code, setCode] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitted, setSubmitted] = useState(false);
  // NOTE: fazer-ai/projects#1646. The field says the mismatch from the first character typed; only a
  // submit announces it, since Enter in the confirmation moves the focus nowhere.
  const [mismatchSent, setMismatchSent] = useState(false);
  const [error, setError] = useState("");
  const [codeError, setCodeError] = useState("");
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const countdown = useCountdown();

  const genericError = t(
    "auth.genericError",
    "Something went wrong. Please try again.",
  );

  const requestCode = async (): Promise<boolean> => {
    try {
      const post = (headers?: Record<string, string>) =>
        api.api.auth.password.forgot.post({ email }, { headers });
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

  const handleEmailSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (loading) return;
    setError("");
    setLoading(true);
    const sent = await requestCode();
    setLoading(false);
    if (sent) {
      setCode("");
      setCodeError("");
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
      showToast(t("auth.forgot.resent", "New code sent."), "success");
      codeInput.current?.focus();
    }
  };

  const verifyCode = async (candidate: string) => {
    if (verifying.current || !/^\d{6}$/.test(candidate)) return;
    verifying.current = true;
    setCodeError("");
    setError("");
    setLoading(true);
    try {
      const { data, error: apiError } = await api.api.auth.password.verify.post(
        { email, code: candidate },
      );
      if (apiError) {
        if (apiError.status === 400) {
          setCodeError(
            errorText(apiError.value) ??
              t(
                "auth.forgot.codeInvalid",
                "Invalid or expired code. Check the latest email or request a new code.",
              ),
          );
          setCode("");
        } else {
          setError(errorText(apiError.value) ?? genericError);
        }
        return;
      }
      if (data?.resetToken) {
        setResetToken(data.resetToken);
        setStep("password");
      }
    } catch {
      setError(genericError);
    } finally {
      verifying.current = false;
      setLoading(false);
    }
  };

  // NOTE: back to the first box after a wrong code, so the next attempt (a
  // paste, a retype) needs no click. In an effect rather than right after the
  // request, because the boxes are still disabled until `loading` clears, and
  // a disabled input refuses focus.
  useEffect(() => {
    if (step === "code" && codeError && !loading) codeInput.current?.focus();
  }, [step, codeError, loading]);

  const tooShort = password.length > 0 && password.length < MIN_PASSWORD_LENGTH;
  const mismatch = confirm.length > 0 && confirm !== password;
  const canSave =
    password.length >= MIN_PASSWORD_LENGTH && confirm === password;

  const handlePasswordSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    setMismatchSent(confirm !== password);
    if (!canSave || loading) return;
    setError("");
    setLoading(true);
    try {
      const { error: apiError } = await api.api.auth.password.reset.post({
        token: resetToken,
        password,
      });
      if (apiError) {
        if (apiError.status === 400) {
          // NOTE: the reset session outlived its 15 minutes, or the password
          // changed meanwhile. Only a new code gets out of that.
          setStep("email");
          setResetToken("");
          setPassword("");
          setConfirm("");
          setSubmitted(false);
        }
        setError(errorText(apiError.value) ?? genericError);
        return;
      }
      // NOTE: the reset revoked every session, this browser's included, but
      // nothing on the client heard about it (the response is a 200, not the
      // 401 that clears a session). Someone who opened this page while
      // signed in would still hold a user in AuthContext, and the login page
      // would bounce them to "/" instead of confirming the reset. A person
      // signed in here is signed out on this device, offline copy included,
      // instead of trusting a reread that may fail or answer from that copy
      // (Codex r12 on #642).
      if (user) await logout();
      else await refresh();
      navigate(loginPath, {
        replace: true,
        state: { notice: "passwordReset", email } satisfies AuthNavState,
      });
    } catch {
      setError(genericError);
    } finally {
      setLoading(false);
    }
  };

  const errorBanner = error && (
    <div
      role="alert"
      className="rounded-lg border border-error bg-error-soft px-4 py-2 text-sm text-error"
    >
      {error}
    </div>
  );

  // NOTE: fazer-ai/projects#1032, as the template. With password sign-in off there is no password to
  // reset, and the way in is Google or a passkey on the login screen. The destination it was opened with
  // goes along, as on every other exit.
  if (!passwordLoginEnabled) return <Navigate to={loginPath} replace />;

  let content: ReactNode;
  if (!passwordResetEnabled) {
    content = (
      <AuthCard role="alert">
        <h1 className="text-center text-2xl font-semibold text-text-primary">
          {t("auth.forgot.disabledTitle", "Password reset unavailable")}
        </h1>
        <p className="text-sm text-text-secondary">
          {t(
            "auth.forgot.disabledBody",
            "This system cannot send email, so you cannot reset your password here. Ask the system administrator to reset it.",
          )}
        </p>
      </AuthCard>
    );
  } else if (step === "email") {
    content = (
      <form onSubmit={handleEmailSubmit}>
        <AuthCard>
          <h1 className="text-center text-2xl font-semibold text-text-primary">
            {t("auth.forgot.title", "Forgot your password?")}
          </h1>
          <p className="text-center text-sm text-text-secondary">
            {t(
              "auth.forgot.description",
              "Enter the email you use to log in. We'll email a 6-digit code so you can choose a new password.",
            )}
          </p>
          {errorBanner}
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
              disabled={loading}
              placeholder={t("auth.emailPlaceholder", "you@example.com")}
            />
          </div>
          <Button
            type="submit"
            loading={loading}
            disabled={loading}
            className="w-full"
          >
            {loading
              ? t("auth.forgot.sending", "Sending...")
              : t("auth.forgot.submit", "Send code")}
          </Button>
        </AuthCard>
      </form>
    );
  } else if (step === "code") {
    content = (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void verifyCode(code);
        }}
      >
        <AuthCard>
          <h1
            id={codeLabelId}
            className="text-center text-2xl font-semibold text-text-primary"
          >
            {t("auth.forgot.codeTitle", "Enter the code")}
          </h1>
          {/* NOTE: "if an account exists": the server answers the same for
            every address, and so does this screen. */}
          <p className="text-center text-sm text-text-secondary">
            {t(
              "auth.forgot.codeDescription",
              "If an account exists for {{email}}, we've sent a 6-digit code to that address. It expires in 15 minutes.",
              { email },
            )}{" "}
            <button
              type="button"
              className="font-medium text-accent hover:underline"
              onClick={() => {
                setError("");
                setStep("email");
              }}
            >
              {t("auth.forgot.changeEmail", "Change email")}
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
              onComplete={(complete) => void verifyCode(complete)}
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
                  {t("auth.forgot.resendIn", "Send again in {{time}}", {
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
                    ? t("auth.forgot.sending", "Sending...")
                    : t("auth.forgot.resend", "Send again")}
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
            {t("auth.forgot.verify", "Confirm code")}
          </Button>
        </AuthCard>
      </form>
    );
  } else {
    content = (
      <form onSubmit={handlePasswordSubmit} noValidate>
        <AuthCard>
          <h1 className="text-center text-2xl font-semibold text-text-primary">
            {t("auth.reset.title", "Choose a new password")}
          </h1>
          <p className="text-center text-sm text-text-secondary">
            {t(
              "auth.reset.description",
              "Saving your new password signs out every device on this account.",
            )}
          </p>
          {errorBanner}
          <div>
            <label
              htmlFor="new-password"
              className="mb-1 block text-sm font-medium text-text-primary"
            >
              {t("auth.reset.newPassword", "New password")}
            </label>
            <Input
              id="new-password"
              maxLength={MAX_PASSWORD_LENGTH}
              type="password"
              autoComplete="new-password"
              showPasswordToggle
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                setMismatchSent(false);
              }}
              required
              autoFocus
              disabled={loading}
              errorMessage={
                tooShort || (submitted && password.length === 0)
                  ? t("auth.passwordMinLength", "Must be at least 8 characters")
                  : undefined
              }
            />
          </div>
          <div>
            <label
              htmlFor="confirm-password"
              className="mb-1 block text-sm font-medium text-text-primary"
            >
              {t("auth.confirmPassword", "Confirm Password")}
            </label>
            <Input
              id="confirm-password"
              maxLength={MAX_PASSWORD_LENGTH}
              type="password"
              autoComplete="new-password"
              showPasswordToggle
              value={confirm}
              onChange={(e) => {
                setConfirm(e.target.value);
                setMismatchSent(false);
              }}
              required
              disabled={loading}
              errorMessage={
                mismatch || (submitted && confirm !== password)
                  ? t("auth.passwordsNoMatch", "Passwords do not match")
                  : undefined
              }
            />
            <p role="status" className="sr-only">
              {mismatchSent &&
                t("auth.passwordsNoMatch", "Passwords do not match")}
            </p>
          </div>
          <Button
            type="submit"
            loading={loading}
            disabled={loading}
            className="w-full"
          >
            {loading
              ? t("auth.reset.saving", "Saving...")
              : t("auth.reset.submit", "Save new password")}
          </Button>
        </AuthCard>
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
          <Link
            to={loginPath}
            state={{ email: email.trim() } satisfies AuthNavState}
            className="font-medium text-accent hover:underline"
          >
            {t("auth.backToLogin", "Back to login")}
          </Link>
        </p>
      </div>
    </div>
  );
}
