import { RefreshCw, WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { BrandLockup } from "@/client/components/BrandLockup";
import { Button } from "@/client/components/Button";
import { useOffline } from "@/client/lib/connectivity";

// NOTE: What the app shows when it booted and never reached the server: no connection (the
// installed app opens from the service worker's cache with no network) or the server answering
// with an error. Which one comes from how the requests failed, not from `navigator.onLine`, see
// src/client/lib/connectivity.ts. Sending the user to /login instead, which the boot used to do,
// offered a form that could not work and threw away the route they were on.
export function ConnectionErrorScreen({
  onRetry,
  retrying,
}: {
  onRetry: () => void;
  retrying: boolean;
}) {
  const { t } = useTranslation();
  const offline = useOffline();

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-bg-primary p-6 text-center">
      <BrandLockup size="lg" />
      <div className="flex max-w-sm flex-col items-center gap-2" role="alert">
        <WifiOff className="h-6 w-6 text-text-secondary" aria-hidden="true" />
        <h1 className="font-medium text-text-primary">
          {!offline
            ? t("pwa.unreachable.title", "Can't reach the server")
            : t("pwa.offline.title", "No connection")}
        </h1>
        <p className="text-sm text-text-secondary">
          {!offline
            ? t(
                "pwa.unreachable.description",
                "The server isn't answering right now. Try again in a moment.",
              )
            : t(
                "pwa.offline.description",
                "Check your internet connection. This page keeps trying and opens as soon as it gets through.",
              )}
        </p>
      </div>
      <Button variant="secondary" onClick={onRetry} loading={retrying}>
        {!retrying && <RefreshCw aria-hidden="true" />}
        {t("pwa.retry", "Try again")}
      </Button>
    </main>
  );
}
