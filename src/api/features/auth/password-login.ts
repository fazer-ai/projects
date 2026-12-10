import { translate } from "@/api/lib/i18n";
import config from "@/config";

// NOTE: fazer-ai/projects#1032, ported from the template (fullstack-master #331, docs/auth.md). What every
// route that takes a password, or only serves the password sign-in, answers with a 403 while
// PASSWORD_LOGIN_ENABLED=false. Off, Google is configured (the boot refuses otherwise), so that is the
// way the message points to.
export function passwordLoginDisabledMessage(): string {
  return translate(
    "errors.passwordLoginDisabled",
    "Password sign-in is turned off. Sign in with Google or a passkey.",
  );
}

// NOTE: the guard each password route opens with: the 403 body when passwords are off, null otherwise.
export function passwordLoginRefusal(): { error: string } | null {
  if (config.passwordLoginEnabled) return null;
  return { error: passwordLoginDisabledMessage() };
}
