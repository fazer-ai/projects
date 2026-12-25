import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { useToast } from "@/client/components";
import { refreshForgeConnections } from "@/client/lib/forgeConnections";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). The forge's callback returns to the page the
// connection started from (a task, Profile) with `?forge=<outcome>`: whichever page that is, the
// person hears how it went once, and the parameter leaves the address.
export function ForgeConnectOutcome() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const outcome = new URLSearchParams(location.search).get("forge");

  useEffect(() => {
    if (!outcome) return;
    if (outcome === "connected") {
      showToast(
        t("forgeConnections.connected", "Account connected."),
        "success",
      );
      void refreshForgeConnections();
    } else {
      showToast(
        t("forgeConnections.failed", "The account was not connected."),
        "error",
        { description: t("forgeConnections.failedHint", "Try again.") },
      );
    }
    const next = new URLSearchParams(location.search);
    next.delete("forge");
    const search = next.toString();
    // NOTE: the fragment stays: it is the comment the person connected from.
    navigate(
      {
        pathname: location.pathname,
        search: search ? `?${search}` : "",
        hash: location.hash,
      },
      { replace: true },
    );
  }, [outcome, location, navigate, t, showToast]);

  return null;
}
