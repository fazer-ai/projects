import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { GoogleIcon } from "@/client/components/icons/GoogleIcon";
import {
  GOOGLE_CODE_SCOPE,
  type GoogleCodeClient,
  loadGsiCodeClient,
} from "@/client/lib/google";

interface GoogleCodeSignInButtonProps {
  clientId: string;
  onCode: (code: string) => void;
  onError?: (error: unknown) => void;
  disabled?: boolean;
}

// NOTE: fazer-ai/projects#239, with what the template (fullstack#732) and collab#1468 added back
// (#1063). The sign-in button when the server holds a client
// secret: GIS's code client in popup mode, which has no button of its own, so this is the app's. It
// is drawn at its final size from the first frame, with no iframe, so nothing shifts when GSI loads
// and it follows the theme. The client is built before the click, because `requestCode` has to run
// inside the click's user activation or the browser blocks the popup.
export function GoogleCodeSignInButton({
  clientId,
  onCode,
  onError,
  disabled = false,
}: GoogleCodeSignInButtonProps) {
  const { t } = useTranslation();
  const [client, setClient] = useState<GoogleCodeClient | null>(null);
  // NOTE: collab#1468. A script that failed or timed out leaves the button usable as a retry,
  // so /setup without passwords is not stuck behind a reload that would lose its setup token.
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const onCodeRef = useRef(onCode);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    onCodeRef.current = onCode;
    onErrorRef.current = onError;
  }, [onCode, onError]);

  useEffect(() => {
    let cancelled = false;
    setClient(null);
    setFailed(false);
    void attempt;
    // NOTE: the popup can outlive this button (the person followed a link or signed in another way
    // meanwhile), so a result that arrives after the unmount is dropped, never posted.
    loadGsiCodeClient({
      client_id: clientId,
      scope: GOOGLE_CODE_SCOPE,
      ux_mode: "popup",
      // NOTE: the sign-in's access token carries only the sign-in's scopes, never another permission the
      // person granted the same OAuth project before (GIS defaults this to true).
      include_granted_scopes: false,
      // NOTE: collab#1468. Always offer the account chooser: with one consented account GIS
      // would return its code silently, and an invite made for another address could never be used.
      select_account: true,
      callback: (response) => {
        if (cancelled) return;
        if (response.code) {
          onCodeRef.current(response.code);
        } else {
          onErrorRef.current?.(new Error(response.error ?? "no code"));
        }
      },
      error_callback: (error) => {
        if (cancelled) return;
        // NOTE: closing the popup is the person changing their mind, not a failure to report.
        if (error.type !== "popup_closed") onErrorRef.current?.(error);
      },
    }).then(
      (built) => {
        if (!cancelled) setClient(built);
      },
      (error: unknown) => {
        if (cancelled) return;
        setFailed(true);
        onErrorRef.current?.(error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [clientId, attempt]);

  return (
    <Button
      variant="secondary"
      size="lg"
      className="w-full"
      disabled={disabled || (!client && !failed)}
      onClick={() => {
        if (client) client.requestCode();
        else setAttempt((n) => n + 1);
      }}
    >
      <GoogleIcon />
      {t("auth.continueWithGoogle", "Continue with Google")}
    </Button>
  );
}
