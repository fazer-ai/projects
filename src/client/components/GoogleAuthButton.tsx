import { useTranslation } from "react-i18next";
import type { GoogleAuthProvider } from "@/client/contexts/AuthContext";
import { cn } from "@/client/lib/utils";
import { GoogleCodeSignInButton } from "./GoogleCodeSignInButton";
import { GoogleSignInButton } from "./GoogleSignInButton";

// NOTE: the Google button of the sign-in screens (login and signup, fazer-ai/projects#632): the code
// client when the server holds a client secret, the ID-token button otherwise (#239). The page owns
// the lock that keeps two ways in from running at once, so it hands both callbacks in.
export function GoogleAuthButton({
  provider,
  pending,
  busy,
  onCredential,
  onCode,
  onError,
}: {
  provider: GoogleAuthProvider;
  // NOTE: a Google sign-in in flight disables the button; another way in running only dims it,
  // since disabling tears the GIS widget down and rebuilds it.
  pending: boolean;
  busy: boolean;
  onCredential: (credential: string) => void;
  onCode: (code: string) => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const failed = () =>
    onError(t("auth.googleSignInFailed", "Google sign-in failed"));
  return (
    <div className={cn({ "opacity-50": busy })} aria-busy={busy}>
      {provider.flow === "code" ? (
        <GoogleCodeSignInButton
          clientId={provider.clientId}
          onCode={onCode}
          disabled={pending}
          onError={failed}
        />
      ) : (
        <GoogleSignInButton
          clientId={provider.clientId}
          onCredential={onCredential}
          disabled={pending}
          onError={failed}
        />
      )}
    </div>
  );
}
