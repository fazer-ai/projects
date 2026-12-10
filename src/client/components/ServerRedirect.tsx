import { useEffect } from "react";
import { useTranslation } from "react-i18next";

// NOTE: A full navigation (see `isServerRedirect`), replacing the sign-in screen in the history so
// Back from the MCP client's callback does not land on a sign-in screen for a session that already
// exists. Shared by the login and signup screens (fazer-ai/projects#632).
export function ServerRedirect({ to }: { to: string }) {
  const { t } = useTranslation();
  useEffect(() => {
    window.location.replace(to);
  }, [to]);
  return (
    <div
      role="status"
      className="flex min-h-dvh items-center justify-center bg-bg-primary text-sm text-text-secondary"
    >
      {t("auth.redirecting", "Redirecting...")}
    </div>
  );
}
