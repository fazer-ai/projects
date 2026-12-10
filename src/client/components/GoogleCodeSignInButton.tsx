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

// NOTE: fazer-ai/projects#239. The sign-in button when the server holds a client secret: GIS's code
// client in popup mode, which has no button of its own, so this is the app's. The client is built
// before the click, because `requestCode` has to run inside the click's user activation or the
// browser blocks the popup.
export function GoogleCodeSignInButton({
  clientId,
  onCode,
  onError,
  disabled = false,
}: GoogleCodeSignInButtonProps) {
  const { t } = useTranslation();
  const [client, setClient] = useState<GoogleCodeClient | null>(null);
  const onCodeRef = useRef(onCode);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    onCodeRef.current = onCode;
    onErrorRef.current = onError;
  }, [onCode, onError]);

  useEffect(() => {
    let cancelled = false;
    setClient(null);
    loadGsiCodeClient({
      client_id: clientId,
      scope: GOOGLE_CODE_SCOPE,
      ux_mode: "popup",
      callback: (response) => {
        if (response.code) {
          onCodeRef.current(response.code);
        } else {
          onErrorRef.current?.(new Error(response.error ?? "no code"));
        }
      },
      error_callback: (error) => {
        // NOTE: closing the popup is the person changing their mind, not a failure to report.
        if (error.type !== "popup_closed") onErrorRef.current?.(error);
      },
    }).then(
      (built) => {
        if (!cancelled) setClient(built);
      },
      (error: unknown) => {
        if (!cancelled) onErrorRef.current?.(error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [clientId]);

  return (
    <Button
      variant="secondary"
      size="lg"
      className="w-full"
      disabled={disabled || !client}
      onClick={() => client?.requestCode()}
    >
      <GoogleIcon />
      {t("auth.continueWithGoogle", "Continue with Google")}
    </Button>
  );
}
