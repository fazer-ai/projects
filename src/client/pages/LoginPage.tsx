import { KeyRound } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router";
import { Button, GoogleAuthButton, Input } from "@/client/components";
import { EmailCodeStep } from "@/client/components/auth/EmailCodeStep";
import { InviteSignInNote } from "@/client/components/auth/InviteSignInNote";
import { BrandLockup } from "@/client/components/BrandLockup";
import { FramedSignInPanel } from "@/client/components/FramedSignInPanel";
import { LegalLinks, SignupConsent } from "@/client/components/LegalLinks";
import { ServerRedirect } from "@/client/components/ServerRedirect";
import { signInExclusive, useAuth } from "@/client/contexts/AuthContext";
import { useCountdown } from "@/client/hooks/useCountdown";
import { isFramed, useFramedSignIn } from "@/client/hooks/useFramedSignIn";
import { useGoogleSignIn } from "@/client/hooks/useGoogleSignIn";
import { api } from "@/client/lib/api";
import { type AuthNavState, readAuthNavState } from "@/client/lib/authNavState";
import { codeAcknowledged } from "@/client/lib/emailCode";
import { signupOptions } from "@/client/lib/inviteSignup";
import {
  cancelPasskeyCeremony,
  PasskeyCancelled,
  PasskeyFailed,
  passkeyAutofill,
  passkeyAutofillSupported,
  passkeysSupported,
  signInWithPasskey,
} from "@/client/lib/passkey";
import { isServerRedirect, withRedirect } from "@/client/lib/safeRedirect";
import type { ApiErrorPayload } from "@/client/lib/types";
import { apiErrorMessage } from "@/client/lib/utils";
import { MAX_PASSWORD_LENGTH } from "@/shared/password-limits";
import { resolveSafeRedirect } from "@/shared/safe-redirect";
import { EMAIL_MAX_LENGTH } from "@/shared/text-limits";
import { TwoFactorStep } from "./login/TwoFactorStep";

// NOTE: email and password, and Google when GOOGLE_CLIENT_ID is set (fazer-ai/projects#632 brought
// the password back from bunfire). Inside a frame the Google button gives way to a new tab, and the
// password form stays. fazer-ai/projects#633 adds the code step of two-step verification and the
// passkey sign-in, by button and by the email field's autofill. fazer-ai/projects#1032 brings back the
// code by email of #1028 behind EMAIL_CODE_LOGIN_ENABLED: next to the password, one click away, or alone
// with PASSWORD_LOGIN_ENABLED=false.
// biome-ignore lint/plugin/require-page-container: auth page renders its own centered layout outside <Layout>, so <PageContainer> does not apply
export function LoginPage() {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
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
    codeSignInEnabled,
    codeSignupEnabled,
    setupRequired,
    legal,
  } = useAuth();
  const navState = readAuthNavState(location.state);
  const passwordWasReset = navState.notice === "passwordReset";
  const [email, setEmail] = useState(navState.email ?? "");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // NOTE: set when the password checked out on an account with two-step verification: the page
  // swaps the form for the code step.
  const [twoFactorToken, setTwoFactorToken] = useState<string | null>(null);
  // NOTE: fazer-ai/projects#1032. Which form is up when both are on: the password, the house model's
  // way in, unless the person asked for the code. With passwords off the code is the form.
  const [codeChosen, setCodeChosen] = useState(false);
  const usingCode = codeSignInEnabled && (!passwordLoginEnabled || codeChosen);
  const usingPassword = passwordLoginEnabled && !usingCode;
  // NOTE: the address a code was mailed to: the page swaps the form for the code step.
  const [codeEmail, setCodeEmail] = useState<string | null>(null);
  const [codePending, setCodePending] = useState(false);
  const resendCountdown = useCountdown();
  // NOTE: Codex r6 on fazer-ai/projects#633. While the code step is up, the password already
  // checked out for one account: a Google popup that answers late is dropped, or it would sign in
  // a second account next to the code step. Read through a ref so a callback captured earlier sees
  // it too.
  const codeStepRef = useRef(false);
  codeStepRef.current = twoFactorToken !== null || codeEmail !== null;
  const [passkeyPending, setPasskeyPending] = useState(false);
  // NOTE: Codex r1 on fazer-ai/projects#633. Inside a frame of another origin a passkey ceremony
  // needs the page around it to delegate WebAuthn and the server to accept its top origin, so the
  // framed page leaves the passkey to the new tab, as it leaves Google (`FramedSignInPanel`).
  const [passkeyCapable] = useState(passkeysSupported);
  const [showPasskey] = useState(() => passkeyCapable && !isFramed());
  const redirectTo =
    resolveSafeRedirect(searchParams.get("redirect"), window.location.origin) ??
    "/";
  // NOTE: fazer-ai/projects#650. On the way back to an invite, the sign-up link shows with sign-up
  // closed, and a Google account created here is admitted by the invite.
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
  // NOTE: whether the code may create the account: sign-up open, or an invite on the way back.
  const codeMayCreate =
    usingCode && (codeSignupEnabled || !!signup.inviteToken);
  const {
    pending: googlePending,
    signIn: signInWithGoogle,
    signInWithCode: signInWithGoogleCode,
  } = useGoogleSignIn({
    onError: setError,
    redirectTo,
    inviteToken: signup.inviteToken,
  });
  const framedSignIn = useFramedSignIn({ redirectTo, refresh });
  // NOTE: Synchronous lock so two ways in (a Google callback, the passkey, the form) cannot both pass
  // the guard before React commits the pending state update.
  const authInFlightRef = useRef(false);
  // NOTE: a Google credential or code that arrives while a password login is in flight (the button
  // stays live, since disabling it would tear the GIS widget down and rebuild it). It is used if the
  // password attempt fails, instead of being dropped and leaving the person signed in at Google but
  // not here. Only a password login queues one: a second callback during a Google sign-in is the
  // same person clicking twice.
  const queuedGoogleRef = useRef<(() => void) | null>(null);
  const passwordInFlightRef = useRef(false);
  // NOTE: a passkey sign-in queues a Google one the same way a password login does.
  const passkeyInFlightRef = useRef(false);
  // NOTE: the button's ceremony is running (the autofill one is stopped through its own handle).
  const passkeyButtonRef = useRef(false);
  // NOTE: leaving the page (the "Forgot password?" and signup links stay live during a password
  // login) cancels a queued Google sign-in that has not started yet.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queuedGoogleRef.current = null;
      // NOTE: Codex r7 on fazer-ai/projects#633. A passkey dialog the button opened goes with the
      // page; the autofill request has its own stop.
      if (passkeyButtonRef.current) cancelPasskeyCeremony();
    };
  }, []);
  const authPending = loading || googlePending || passkeyPending || codePending;
  const otherWayIn = [
    // NOTE: a way in besides the form, which the "or" divider stands before.
    providers.google,
    passkeyCapable,
  ].some(Boolean);
  // NOTE: the passkey offered in the email field's autofill, a request that waits in the
  // background while the form is on screen. Every other way in stops it first (one WebAuthn
  // request at a time) and starts it again when that attempt fails; the code step has no email
  // field, so it stays stopped there. Read through a ref so the effect and the handlers always
  // start the current render's version.
  const autofillRef = useRef<ReturnType<typeof passkeyAutofill> | null>(null);
  const stopAutofill = () => {
    autofillRef.current?.stop();
    autofillRef.current = null;
  };
  const startAutofillRef = useRef<() => void>(() => {});
  // NOTE: #692. The passkeys picked in the autofill whose sign-in failed on this page.
  const failedPasskeysRef = useRef(new Set<string>());
  // NOTE: #692. What the autofill last put on the screen. A passkey that had already failed here
  // replaces only that: a wrong password arms the autofill again, and its message stays for the person
  // to read when an authenticator answers on its own. Any other passkey says why it failed.
  const autofillErrorRef = useRef("");
  // NOTE: set once the browser says it has conditional mediation; until then, and in a browser
  // without it, nothing starts the request.
  const autofillSupportedRef = useRef(false);
  useEffect(() => {
    if (twoFactorToken || codeEmail || !showPasskey) return;
    let cancelled = false;
    void passkeyAutofillSupported().then((supported) => {
      autofillSupportedRef.current = supported;
      if (supported && !cancelled) startAutofillRef.current();
    });
    return () => {
      cancelled = true;
      autofillRef.current?.stop();
      autofillRef.current = null;
    };
  }, [twoFactorToken, codeEmail, showPasskey]);

  if (user) {
    return isServerRedirect(redirectTo) ? (
      <ServerRedirect to={redirectTo} />
    ) : (
      <Navigate to={redirectTo} replace />
    );
  }

  const handleGoogleCredential = (credential: string) => {
    if (codeStepRef.current) return;
    if (authInFlightRef.current) {
      if (passwordInFlightRef.current || passkeyInFlightRef.current) {
        queuedGoogleRef.current = () => handleGoogleCredential(credential);
      }
      return;
    }
    authInFlightRef.current = true;
    setError("");
    stopAutofill();
    void signInWithGoogle(credential).finally(() => {
      authInFlightRef.current = false;
      // NOTE: a Google sign-in that failed gives the email field its passkey suggestions back. A
      // request already pending makes this a no-op.
      startAutofillRef.current();
    });
  };

  const handleGoogleCode = (code: string) => {
    if (codeStepRef.current) return;
    if (authInFlightRef.current) {
      if (passwordInFlightRef.current || passkeyInFlightRef.current) {
        queuedGoogleRef.current = () => handleGoogleCode(code);
      }
      return;
    }
    authInFlightRef.current = true;
    setError("");
    stopAutofill();
    void signInWithGoogleCode(code).finally(() => {
      authInFlightRef.current = false;
      startAutofillRef.current();
    });
  };

  // NOTE: after `login` (which the passkey verify and the code step run under the session lock): a
  // server destination is followed by the `user` branch above on the re-render `login` causes.
  // NOTE: only while the page is still there: a sign-in that lands after the person followed a
  // link away is committed (the cookie is set) but does not pull them back.
  const signedIn = () => {
    queuedGoogleRef.current = null;
    if (!mountedRef.current) return;
    if (!isServerRedirect(redirectTo)) navigate(redirectTo, { replace: true });
  };

  const passkeyError = (e: unknown) =>
    (e instanceof PasskeyFailed && e.serverMessage) ||
    t(
      "auth.passkeySignInFailed",
      "Could not sign in with a passkey. Try again or use another way in.",
    );

  const handlePasskey = async () => {
    if (authInFlightRef.current) return;
    authInFlightRef.current = true;
    passkeyInFlightRef.current = true;
    setError("");
    setPasskeyPending(true);
    stopAutofill();
    passkeyButtonRef.current = true;
    let succeeded = false;
    try {
      await signInWithPasskey(login, () => mountedRef.current);
      succeeded = true;
      signedIn();
    } catch (e) {
      // NOTE: closing the browser's dialog is not an error.
      if (e instanceof PasskeyCancelled) return;
      setError(passkeyError(e));
    } finally {
      authInFlightRef.current = false;
      passkeyInFlightRef.current = false;
      passkeyButtonRef.current = false;
      if (mountedRef.current) setPasskeyPending(false);
      // NOTE: a cancelled or refused passkey hands over to a Google sign-in that completed
      // meanwhile, as a failed password login does.
      const queued = queuedGoogleRef.current;
      queuedGoogleRef.current = null;
      if (queued && !succeeded && mountedRef.current) queued();
      else if (!succeeded) startAutofillRef.current();
    }
  };

  startAutofillRef.current = () => {
    // NOTE: never while another way in is running (the button's request is the page's one WebAuthn
    // request then); whoever holds the lock starts it again when that attempt settles.
    if (
      !mountedRef.current ||
      !autofillSupportedRef.current ||
      authInFlightRef.current ||
      autofillRef.current
    ) {
      return;
    }
    const autofill = passkeyAutofill();
    autofillRef.current = autofill;
    let picked: string | null = null;
    let succeeded = false;
    void autofill
      .run((credentialId) => {
        if (authInFlightRef.current) return false;
        picked = credentialId;
        authInFlightRef.current = true;
        passkeyInFlightRef.current = true;
        const own = autofillErrorRef.current;
        const failedBefore = failedPasskeysRef.current.has(credentialId);
        setError((shown) => (failedBefore && shown !== own ? shown : ""));
        setPasskeyPending(true);
        return true;
      }, login)
      .then(() => {
        succeeded = true;
        signedIn();
      })
      .catch((e) => {
        // NOTE: stopped by another way in, or the browser declined: silent. So is anything that
        // failed before the person picked a passkey (fazer-ai/projects#875): the request runs on
        // load with nothing on screen, and on a host the passkeys are not for (an alias of
        // PUBLIC_URL) the browser refuses it at once, which showed a sign-in error nobody asked for.
        if (
          e instanceof PasskeyCancelled ||
          picked === null ||
          !mountedRef.current
        ) {
          return;
        }
        const message = passkeyError(e);
        const failedBefore = failedPasskeysRef.current.has(picked);
        autofillErrorRef.current = message;
        setError((shown) => (failedBefore && shown ? shown : message));
      })
      .finally(() => {
        if (autofillRef.current === autofill) autofillRef.current = null;
        if (picked === null) return;
        const failedBefore = failedPasskeysRef.current.has(picked);
        if (!succeeded) failedPasskeysRef.current.add(picked);
        authInFlightRef.current = false;
        passkeyInFlightRef.current = false;
        if (mountedRef.current) setPasskeyPending(false);
        const queued = queuedGoogleRef.current;
        queuedGoogleRef.current = null;
        if (queued && !succeeded && mountedRef.current) queued();
        // NOTE: a passkey the server refused leaves the suggestions armed for the next try. Only
        // after a pick: a request the browser ended on its own is not restarted, or it could loop.
        // Nor is one whose passkey had already failed here (#692): an authenticator that answers on
        // its own would hand it over until the server answers 429. The button stays.
        else if (!succeeded && !failedBefore) startAutofillRef.current();
      });
  };

  // NOTE: asking for a code signs nobody in, so it takes no lock: the passkey autofill stays armed
  // until the code step replaces the email field. The answer is the same whether or not the address
  // has an account (the server's rule), so the step says "if".
  const requestCode = async (address: string) => {
    const post = (headers?: Record<string, string>) =>
      api.api.auth.code.post(
        { email: address, inviteToken: signup.inviteToken ?? undefined },
        { headers },
      );
    let answer: Awaited<ReturnType<typeof post>> | null = null;
    answer ??= await post();
    const { data, error: apiError } = answer;
    // NOTE: Codex r1 on #1029. Through the status-aware formatter, never a cast: a proxy's JSON object
    // as `error` would reach React as a child.
    // NOTE: Codex r4 on #1029. Only the API's acknowledgment moves on to the code step.
    if (apiError || !data || !codeAcknowledged(data)) {
      return apiErrorMessage(
        t,
        apiError,
        t("auth.genericError", "Something went wrong. Please try again."),
      );
    }
    resendCountdown.start(data.resendAfterSeconds);
    return null;
  };

  const handleCodeRequest = async (event: FormEvent) => {
    event.preventDefault();
    if (authInFlightRef.current) return;
    const address = email.trim();
    setError("");
    setLoading(true);
    try {
      const message = await requestCode(address);
      if (!mountedRef.current) return;
      if (message !== null) {
        setError(message);
        return;
      }
      stopAutofill();
      setCodeEmail(address);
    } catch {
      if (mountedRef.current) {
        setError(
          t("auth.genericError", "Something went wrong. Please try again."),
        );
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  const handleCodeResend = async () => {
    if (!codeEmail) return;
    setError("");
    try {
      const message = await requestCode(codeEmail);
      if (message && mountedRef.current) setError(message);
    } catch {
      if (mountedRef.current) {
        setError(
          t("auth.genericError", "Something went wrong. Please try again."),
        );
      }
    }
  };

  // NOTE: the code is spent under the lock every logout takes, with `login` inside it, as the
  // password sign-in does. An account with two-step verification goes on to its code step.
  const handleCodeVerify = async (code: string): Promise<string | null> => {
    if (!codeEmail || authInFlightRef.current) return null;
    authInFlightRef.current = true;
    setCodePending(true);
    setError("");
    try {
      const { data, error: apiError } = await signInExclusive(
        async (signal) => {
          const answer = await api.api.auth.code.verify.post(
            {
              email: codeEmail,
              code,
              inviteToken: signup.inviteToken ?? undefined,
            },
            { fetch: { signal } },
          );
          if (!answer.error && answer.data?.user) login(answer.data.user);
          return answer;
        },
      );
      if (apiError || !data) {
        return apiErrorMessage(
          t,
          apiError,
          t("auth.genericError", "Something went wrong. Please try again."),
        );
      }
      queuedGoogleRef.current = null;
      if ("twoFactorToken" in data && data.twoFactorToken) {
        setCodeEmail(null);
        setTwoFactorToken(data.twoFactorToken);
        return null;
      }
      // NOTE: Codex r3 on #1029. A 2xx with no user (a proxy's page) signed nobody in: inconclusive.
      if (!("user" in data) || !data.user) {
        return t(
          "auth.genericError",
          "Something went wrong. Please try again.",
        );
      }
      signedIn();
      return null;
    } catch {
      return t("auth.genericError", "Something went wrong. Please try again.");
    } finally {
      authInFlightRef.current = false;
      if (mountedRef.current) setCodePending(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (authInFlightRef.current) return;
    setError("");
    authInFlightRef.current = true;
    passwordInFlightRef.current = true;
    setLoading(true);
    stopAutofill();
    let accepted = false;
    try {
      // NOTE: under the lock every logout takes, like a Google sign-in, so a logout still on its way
      // from another tab cannot clear the cookie this sets (Codex r1 on #642).
      const post = (headers?: Record<string, string>) =>
        signInExclusive(async (signal) => {
          const answer = await api.api.auth.login.post(
            { email, password },
            { fetch: { signal }, headers },
          );
          if (!answer.error && answer.data?.user) login(answer.data.user);
          return answer;
        });
      let answer: Awaited<ReturnType<typeof post>> | null = null;
      answer ??= await post();
      const { data, error: apiError } = answer;
      if (apiError) {
        setError(
          (apiError.value as ApiErrorPayload)?.error ||
            t("auth.loginFailed", "Login failed"),
        );
        return;
      }
      if (data && "twoFactorToken" in data && data.twoFactorToken) {
        // NOTE: the password checked out, so a Google sign-in queued meanwhile is dropped, as on a
        // plain success: running it next to the code step could sign in two accounts.
        accepted = true;
        queuedGoogleRef.current = null;
        setPassword("");
        codeStepRef.current = true;
        setTwoFactorToken(data.twoFactorToken);
        return;
      }
      if (data && "user" in data && data.user) {
        accepted = true;
        queuedGoogleRef.current = null;
        // NOTE: a server destination is followed by the `user` branch above on the re-render
        // `login` causes.
        if (!isServerRedirect(redirectTo))
          navigate(redirectTo, { replace: true });
      }
    } catch {
      setError(
        t("auth.genericError", "Something went wrong. Please try again."),
      );
    } finally {
      authInFlightRef.current = false;
      passwordInFlightRef.current = false;
      if (mountedRef.current) setLoading(false);
      const queued = queuedGoogleRef.current;
      queuedGoogleRef.current = null;
      if (queued && !accepted && mountedRef.current) queued();
      else if (!accepted) startAutofillRef.current();
    }
  };

  return (
    // NOTE: exactly the viewport tall, scrolling inside when the card does not fit (a short
    // window, a phone with the keyboard up), so the document never scrolls and the sign-in stays
    // reachable (#108). `my-auto` centers the card while it fits and gives way when it does not,
    // where `justify-center` would push its top out of reach.
    <div className="flex h-dvh flex-col items-center overflow-y-auto bg-bg-primary p-4">
      <div className="my-auto w-full max-w-md">
        <div className="mb-12 text-center">
          <BrandLockup size="lg" className="justify-center" />
        </div>

        {codeEmail ? (
          <div className="space-y-4 rounded-2xl border border-border bg-bg-secondary p-8">
            {error && (
              <div
                role="alert"
                className="rounded-lg border border-error bg-error-soft px-4 py-2 text-sm text-error"
              >
                {error}
              </div>
            )}
            <EmailCodeStep
              email={codeEmail}
              title={t("auth.emailCode.signInTitle", "Check your email")}
              submitLabel={t("auth.login", "Login")}
              submittingLabel={t("auth.loggingIn", "Logging in...")}
              pending={codePending}
              resendRemaining={resendCountdown.remaining}
              onSubmit={handleCodeVerify}
              onResend={handleCodeResend}
              onChangeEmail={() => {
                setCodeEmail(null);
                setError("");
              }}
            />
            {codeMayCreate && <SignupConsent legal={legal} />}
          </div>
        ) : twoFactorToken ? (
          <TwoFactorStep
            token={twoFactorToken}
            onSignedIn={signedIn}
            onRestart={(message) => {
              setTwoFactorToken(null);
              setError(message ?? "");
            }}
          />
        ) : (
          <div className="space-y-4 rounded-2xl border border-border bg-bg-secondary p-8">
            <h1 className="mb-2 text-center text-2xl font-semibold text-text-primary">
              {t("auth.login", "Login")}
            </h1>

            {signup.inviteToken && (
              <InviteSignInNote token={signup.inviteToken} />
            )}

            {passwordWasReset && !error && (
              <div
                role="status"
                className="rounded-lg border border-success bg-success-soft px-4 py-2 text-sm text-success"
              >
                {t(
                  "auth.passwordResetDone",
                  "Your password has changed, so log in with your new password.",
                )}
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="rounded-lg border border-error bg-error-soft px-4 py-2 text-sm text-error"
              >
                {error}
              </div>
            )}

            {/* NOTE: fazer-ai/projects#1032. With PASSWORD_LOGIN_ENABLED=false and EMAIL_CODE_LOGIN_ENABLED off the
            page offers only Google and the passkey: the server answers every password route with a 403. */}
            {(usingCode || usingPassword) && (
              <form
                onSubmit={usingCode ? handleCodeRequest : handleSubmit}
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
                    autoComplete="username webauthn"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    maxLength={EMAIL_MAX_LENGTH}
                    disabled={authPending}
                    placeholder={t("auth.emailPlaceholder", "you@example.com")}
                    helperText={
                      codeMayCreate
                        ? t(
                            "auth.emailCode.signupHint",
                            "No account yet? The code creates one.",
                          )
                        : undefined
                    }
                  />
                </div>

                {usingPassword && (
                  <div>
                    <div className="mb-1 flex items-baseline justify-between gap-2">
                      <label
                        htmlFor="password"
                        className="block text-sm font-medium text-text-primary"
                      >
                        {t("auth.password", "Password")}
                      </label>
                      {/* NOTE: shown even without a mail provider: the page then tells the person to
                contact the administrator, which beats a missing link they would go looking for. */}
                      <Link
                        to={withRedirect("/forgot-password", redirectTo)}
                        state={{ email: email.trim() } satisfies AuthNavState}
                        className="text-sm text-accent hover:underline"
                      >
                        {t("auth.forgotPassword", "Forgot password?")}
                      </Link>
                    </div>
                    <Input
                      id="password"
                      type="password"
                      showPasswordToggle
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      maxLength={MAX_PASSWORD_LENGTH}
                      disabled={authPending}
                      placeholder="••••••••"
                    />
                  </div>
                )}

                <Button
                  type="submit"
                  loading={loading}
                  disabled={authPending}
                  className="w-full"
                >
                  {usingCode
                    ? loading
                      ? t("auth.emailCode.sending", "Sending...")
                      : t("auth.emailCode.send", "Email me a code")
                    : loading
                      ? t("auth.loggingIn", "Logging in...")
                      : t("auth.login", "Login")}
                </Button>

                {/* NOTE: Codex r1 on #1029. The sixth digit can create the account, so the terms are
                said before the code is asked for, and again on the code step. */}
                {codeMayCreate && <SignupConsent legal={legal} />}

                {/* NOTE: the hub's pattern: the other way in with the same address, one click away. */}
                {codeSignInEnabled && passwordLoginEnabled && (
                  <button
                    type="button"
                    className="block w-full text-center text-sm font-medium text-accent hover:underline disabled:opacity-60"
                    disabled={authPending}
                    onClick={() => {
                      setError("");
                      setPassword("");
                      setCodeChosen(!usingCode);
                    }}
                  >
                    {usingCode
                      ? t("auth.continueWithPassword", "Continue with password")
                      : t("auth.useEmailCode", "Sign in with a code by email")}
                  </button>
                )}
              </form>
            )}

            {(usingCode || usingPassword) && otherWayIn && (
              <div className="flex items-center gap-3">
                <div className="h-px flex-1 bg-border" />
                <span className="text-xs text-text-secondary uppercase">
                  {t("auth.or", "or")}
                </span>
                <div className="h-px flex-1 bg-border" />
              </div>
            )}

            {(providers.google || passkeyCapable) && framedSignIn.framed ? (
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

            {showPasskey && (
              <Button
                type="button"
                variant="secondary"
                size="lg"
                className="w-full"
                loading={passkeyPending}
                disabled={authPending}
                onClick={() => void handlePasskey()}
              >
                {!passkeyPending && <KeyRound className="size-4" aria-hidden />}
                {t("auth.signInWithPasskey", "Sign in with a passkey")}
              </Button>
            )}
          </div>
        )}

        {/* NOTE: Codex r3 on #1029. Where the code creates the account the form above is the sign-up,
        so the link to the password sign-up page is not offered next to it. */}
        {signup.available && !codeMayCreate && (
          <p className="mt-4 text-center text-text-secondary">
            {t("auth.noAccount", "Don't have an account?")}{" "}
            <Link
              to={withRedirect("/signup", redirectTo)}
              className="font-medium text-accent hover:underline"
            >
              {t("auth.signup", "Sign Up")}
            </Link>
          </p>
        )}

        <footer className="mt-12 flex flex-col items-center gap-2 text-center">
          <LegalLinks legal={legal} className="justify-center text-xs" />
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
