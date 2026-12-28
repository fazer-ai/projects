import { inviteTokenOfPath } from "@/shared/invites";

// NOTE: fazer-ai/projects#650 (docs/organizations.md, section 8.3). What the sign-in and sign-up
// screens offer when they are on their way back to an invite (`?redirect=/convite/<token>`): an invite
// admits a new account for its address even with SIGNUP_ENABLED=false, so the screens offer the
// sign-up, send the token with it, and let the server judge the address. The password form needs
// password sign-in on, and mail only when the sign-up proves the address by a mailed code
// (ACCOUNT_VERIFICATION=email, fazer-ai/projects#1032); Google needs nothing more.
export function signupOptions(
  auth: {
    signupEnabled: boolean;
    passwordSignupEnabled: boolean;
    passwordResetEnabled: boolean;
    passwordLoginEnabled: boolean;
    accountVerification: "email" | "admin";
    setupRequired: boolean;
    providers: {
      google?: unknown;
    };
  },
  redirectTo: string,
) {
  const inviteToken = inviteTokenOfPath(redirectTo);
  // NOTE: `passwordResetEnabled` is password sign-in on with mail.
  const passwordFormWorks =
    auth.accountVerification === "email"
      ? auth.passwordResetEnabled
      : auth.passwordLoginEnabled;
  const password =
    auth.passwordSignupEnabled ||
    (inviteToken !== null && passwordFormWorks && !auth.setupRequired);
  const open = auth.signupEnabled || inviteToken !== null;
  const providerSignup = [
    // NOTE: a provider whose first sign-in creates the account.
    auth.providers.google,
  ].some(Boolean);
  return {
    inviteToken,
    password,
    available: open && (password || providerSignup),
  };
}
