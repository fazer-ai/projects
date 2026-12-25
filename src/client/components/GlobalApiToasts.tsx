import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "./Toast";

// NOTE: bridges the window-level signals the Eden client dispatches from outside
// React (src/client/lib/api.ts) into toasts. Mount once, inside <ToastProvider>.
// Today that is the 429: a shared toast id collapses a burst of rate-limited
// requests into one notification instead of stacking a dozen identical ones.
export function GlobalApiToasts() {
  const { showToast } = useToast();
  const { t } = useTranslation();

  useEffect(() => {
    const onRateLimited = () => {
      showToast(t("common.rateLimitedToast", "Too many requests."), "warning", {
        id: "api-rate-limited",
        description: t(
          "common.rateLimitedToastHint",
          "Wait a moment and try again.",
        ),
      });
    };
    window.addEventListener("api:rate-limited", onRateLimited);
    return () => window.removeEventListener("api:rate-limited", onRateLimited);
  }, [showToast, t]);

  return null;
}
