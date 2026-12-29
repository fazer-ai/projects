import type { Dispatch, SetStateAction } from "react";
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
  onError: Dispatch<SetStateAction<string>>;
}) {
  const { t } = useTranslation();
  const failed = t("auth.googleSignInFailed", "Google sign-in failed");
  return (
    <div className={cn({ "opacity-50": busy })} aria-busy={busy}>
      {provider.flow === "code" ? (
        <GoogleCodeSignInButton
          clientId={provider.clientId}
          onCode={onCode}
          disabled={pending}
          onError={() => onError(failed)}
        />
      ) : (
        <GoogleSignInButton
          clientId={provider.clientId}
          onCredential={onCredential}
          disabled={pending}
          // NOTE: fazer-ai/projects#1630. It fails on its own when its script is blocked, each time it is
          // drawn, so the reason a sign-in was refused stays.
          onError={() => onError((last) => last || failed)}
        />
      )}
    </div>
  );
}
