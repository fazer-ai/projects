import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { Badge, Button, Skeleton } from "@/client/components";
import { buttonClasses } from "@/client/components/Button";
import { useAuth } from "@/client/contexts/AuthContext";
import type { AuthNavState } from "@/client/lib/authNavState";
import { SecurityPasskeysSection } from "./SecurityPasskeysSection";
import { SecurityTwoFactorSection } from "./SecurityTwoFactorSection";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: the ways into this account (fazer-ai/projects#632: a password next to Google; #633: two-step
// verification and passkeys), and the session. A password is set or changed through the reset by emailed code, which proves the address
// the same way for an account that never had one; the page links to it with the address filled.
export function SettingsSecurityPage() {
  const { t } = useTranslation();
  const {
    user,
    logout,
    signInMethods,
    loadSignInMethods,
    passwordResetEnabled,
    passwordLoginEnabled,
    codeSignInEnabled,
    providers,
  } = useAuth();
  const navigate = useNavigate();
  // NOTE: the methods arrive with the /auth/me read after a sign-in; one that failed (offline, a
  // 503, a 429) would leave them unknown for good, so the page reads them itself while they are
  // unknown and offers a retry when that fails (Codex r2 on #642).
  const [loadFailed, setLoadFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const unknown = user !== null && signInMethods === null;
  useEffect(() => {
    if (!unknown) return;
    let cancelled = false;
    void loadSignInMethods().then((ok) => {
      if (!cancelled) setLoadFailed(!ok);
    });
    return () => {
      cancelled = true;
    };
  }, [unknown, loadSignInMethods]);

  // NOTE: the passkey section reports how many there are, for the row in the methods list.
  const [passkeyCount, setPasskeyCount] = useState<number | null>(null);
  const onPasskeyCount = useCallback(
    (count: number | null) => setPasskeyCount(count),
    [],
  );

  if (!user) return null;

  const retry = async () => {
    setRetrying(true);
    const ok = await loadSignInMethods();
    setRetrying(false);
    setLoadFailed(!ok);
  };

  const handleLogout = async () => {
    try {
      await logout();
    } catch (error) {
      console.warn("Logout request failed; signing out locally", error);
    }
    // NOTE: the local session is cleared regardless of the server response.
    navigate("/login");
  };

  // NOTE: fazer-ai/projects#1032, as the template's #331. With password sign-in off a stored password signs
  // in nowhere, so the page treats the account as having none: no password row, no two-step section
  // (whose routes are off with it), and a passkey confirmed with Google.
  const hasPassword = passwordLoginEnabled && signInMethods?.password === true;
  const googleLinked = signInMethods?.google === true;
  const proveByRecentCode = [
    // NOTE: a recent sign-in that proves a new passkey where no usable Google does.
    codeSignInEnabled && !(googleLinked && !!providers.google),
  ].some(Boolean);

  return (
    <>
      {signInMethods === null && loadFailed ? (
        <div role="alert" className="flex items-center justify-between gap-3">
          <p className="text-sm text-text-secondary">
            {t(
              "settings.signInMethodsFailed",
              "Could not load your sign-in methods.",
            )}
          </p>
          <Button
            variant="secondary"
            loading={retrying}
            onClick={() => void retry()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      ) : signInMethods === null ? (
        // NOTE: until the methods are known the rows would say "no password" and "not linked" for any
        // account.
        <div role="status" className="flex flex-col gap-2">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : (
        <SettingsSection
          title={t("settings.signInMethods", "Sign-in methods")}
          description={t(
            "settings.signInMethodsDescription",
            "The ways you can get into this account.",
          )}
        >
          {passwordLoginEnabled && (
            <SettingsRow
              label={t("settings.password", "Password")}
              description={
                hasPassword
                  ? t(
                      "settings.passwordSetHint",
                      "You can sign in with {{email}} and your password. To change it, we email you a code.",
                      { email: user.email },
                    )
                  : t(
                      "settings.passwordNotSetHint",
                      "This account has no password yet. To set one, we email a code to {{email}}.",
                      { email: user.email },
                    )
              }
            >
              <div className="flex items-center gap-2">
                {hasPassword && (
                  <Badge variant="success">
                    {t("settings.methodSet", "Set")}
                  </Badge>
                )}
                {passwordResetEnabled && (
                  <Link
                    to="/forgot-password"
                    state={{ email: user.email ?? "" } satisfies AuthNavState}
                    className={buttonClasses("secondary")}
                  >
                    {hasPassword
                      ? t("settings.changePassword", "Change password")
                      : t("settings.setPassword", "Set a password")}
                  </Link>
                )}
              </div>
            </SettingsRow>
          )}
          <SettingsRow
            label="Google"
            description={
              googleLinked
                ? t(
                    "settings.googleLinkedHint",
                    "You sign in with the Google account {{email}}.",
                    { email: user.email },
                  )
                : t(
                    "settings.googleNotLinkedHint",
                    "Signing in with Google as {{email}} links it to this account.",
                    { email: user.email },
                  )
            }
          >
            {googleLinked && (
              <Badge variant="success">
                {t("settings.methodLinked", "Linked")}
              </Badge>
            )}
          </SettingsRow>
          {passkeyCount !== null && (
            <SettingsRow label={t("settings.methodPasskeys", "Passkeys")}>
              <Badge variant={passkeyCount > 0 ? "success" : "secondary"}>
                {passkeyCount > 0
                  ? t("settings.methodPasskeyCount", "{{count}} active", {
                      count: passkeyCount,
                    })
                  : t("settings.methodNotSet", "Not set")}
              </Badge>
            </SettingsRow>
          )}
        </SettingsSection>
      )}

      {signInMethods !== null && (
        <>
          {passwordLoginEnabled && <SecurityTwoFactorSection />}
          <SecurityPasskeysSection
            hasPassword={hasPassword}
            twoFactorEnabled={signInMethods.twoFactor}
            googleClientId={providers.google?.clientId ?? null}
            proveByRecentCode={proveByRecentCode}
            otherWayIn={
              hasPassword ||
              (googleLinked && !!providers.google) ||
              codeSignInEnabled
            }
            onCountChange={onPasskeyCount}
          />
        </>
      )}

      <SettingsSection title={t("settings.session", "Session")}>
        <SettingsRow
          label={t("settings.signOut", "Sign out")}
          description={t(
            "settings.signOutHint",
            "Ends the session in this browser.",
          )}
        >
          <Button variant="secondary" onClick={() => void handleLogout()}>
            {t("settings.signOut", "Sign out")}
          </Button>
        </SettingsRow>
      </SettingsSection>
    </>
  );
}
