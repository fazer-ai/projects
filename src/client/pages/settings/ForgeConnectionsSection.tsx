import { Link2, Unlink } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge, Button, Skeleton, useToast } from "@/client/components";
import { buttonClasses } from "@/client/components/Button";
import { useForgeDirectory } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import {
  connectHref,
  refreshForgeConnections,
  useForgeConnections,
} from "@/client/lib/forgeConnections";
import { appHref } from "@/client/lib/pageOrganization";
import { apiErrorMessage } from "@/client/lib/utils";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#1235 (docs/forge-files.md). One row per forge this server configured: connect
// your own account on it, so a link to a file there opens inside the task, read with your access;
// or disconnect it. Not drawn at all when no forge is configured.
export function ForgeConnectionsSection() {
  const directory = useForgeDirectory();
  if (directory.github === null && directory.forgejo.length === 0) return null;
  return <ForgeConnectionsRows />;
}

function ForgeConnectionsRows() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const connections = useForgeConnections(true);
  const [busy, setBusy] = useState<string | null>(null);

  const disconnect = async (forge: string) => {
    setBusy(forge);
    try {
      const { error } = await api.api.forges({ forge }).delete();
      if (error) {
        showToast(
          apiErrorMessage(
            t,
            error,
            t("forgeConnections.disconnectFailed", "Could not disconnect."),
          ),
          "error",
        );
        return;
      }
      await refreshForgeConnections();
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsSection
      title={t("forgeConnections.title", "Code repositories")}
      description={t(
        "forgeConnections.description",
        "Connect your own account so a link to a file in a task opens right there, read with your access. Nobody else reads with it.",
      )}
    >
      {connections.status !== "ready" ? (
        <SettingsRow label={<Skeleton className="h-4 w-32" />}>
          <Skeleton className="h-8 w-28" />
        </SettingsRow>
      ) : (
        connections.forges.map((forge) => (
          <SettingsRow
            key={forge.forge}
            label={forge.label}
            description={
              forge.connected
                ? forge.needsReconnect
                  ? t(
                      "forgeConnections.needsReconnect",
                      "{{forge}} no longer accepts this connection. Connect again.",
                      { forge: forge.label },
                    )
                  : t(
                      "forgeConnections.connectedAs",
                      "Connected as {{login}}",
                      {
                        login: forge.login,
                      },
                    )
                : t("forgeConnections.notConnected", "Not connected")
            }
          >
            <div className="flex items-center gap-2">
              {forge.connected && forge.needsReconnect && (
                <Badge variant="warning">
                  {t("forgeConnections.expired", "Expired")}
                </Badge>
              )}
              {(!forge.connected || forge.needsReconnect) && (
                <a
                  href={connectHref(forge.forge, appHref("/settings/profile"))}
                  className={buttonClasses("primary", "md")}
                >
                  <Link2 aria-hidden="true" />
                  {t("forgeConnections.connect", "Connect")}
                </a>
              )}
              {forge.connected && (
                <Button
                  variant="secondary"
                  loading={busy === forge.forge}
                  onClick={() => void disconnect(forge.forge)}
                >
                  <Unlink aria-hidden="true" />
                  {t("forgeConnections.disconnect", "Disconnect")}
                </Button>
              )}
            </div>
          </SettingsRow>
        ))
      )}
    </SettingsSection>
  );
}
