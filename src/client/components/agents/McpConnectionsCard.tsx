import { Plug, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import { Button } from "@/client/components/Button";
import { Card } from "@/client/components/Card";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { DataBoundary } from "@/client/components/DataBoundary";
import { EmptyState } from "@/client/components/EmptyState";
import { useModalController } from "@/client/components/Modal";
import { Skeleton } from "@/client/components/Skeleton";
import { TimeCell } from "@/client/components/TimeCell";
import { useToast } from "@/client/components/Toast";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/utils";

type ConnectionsResponse = Awaited<
  ReturnType<typeof api.api.mcp.me.connections.get>
>["data"];
type Connection = Extract<
  NonNullable<ConnectionsResponse>,
  { connections: unknown }
>["connections"][number];

const ROW_SKELETON_KEYS = ["connection-0", "connection-1"];

// The apps the person's agents are signed in to through the MCP server's OAuth
// (fazer-ai/projects#190): which client, as which agent, with what, since when, and a disconnect
// that revokes the pair's tokens at once. Refetched when `version` changes (an agent deactivated
// cuts its connections too).
export function McpConnectionsCard({ version = 0 }: { version?: number }) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const confirm = useModalController<ConfirmPayload>();
  const requestIdRef = useRef(0);

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data, error } = await api.api.mcp.me.connections.get();
      if (requestId !== requestIdRef.current) return;
      if (error || !data || !("connections" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setConnections(data.connections);
    } catch {
      if (requestId === requestIdRef.current) setLoadError({ status: null });
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the refetch signal, read only to re-run
  useEffect(() => {
    void load();
  }, [load, version]);

  const requestDisconnect = (connection: Connection) => {
    confirm.open({
      title: t("mcp.connections.disconnectTitle", "Disconnect {{client}}?", {
        client: connection.clientName,
      }),
      message: t(
        "mcp.connections.disconnectMessage",
        "It stops acting as @{{handle}} immediately. To use it again, connect it from the app, which asks you to approve it again.",
        { handle: connection.agent.handle },
      ),
      confirmLabel: t("mcp.connections.disconnect", "Disconnect"),
      danger: true,
      onConfirm: async () => {
        let error: { value?: unknown } | null = null;
        let failed = false;
        try {
          ({ error } = await api.api.mcp.me
            .connections({ agentId: connection.agent.id })({
              clientId: connection.clientId,
            })
            .delete());
          failed = error !== null;
        } catch {
          failed = true;
        }
        if (failed) {
          showToast(
            apiErrorMessage(
              t,
              error,
              t(
                "mcp.connections.disconnectFailed",
                "Could not disconnect the app.",
              ),
            ),
            "error",
          );
          throw new Error("disconnect failed");
        }
        showToast(
          t("mcp.connections.disconnected", "App disconnected"),
          "success",
        );
        await load();
      },
    });
  };

  return (
    <Card>
      <h2 className="font-semibold text-text-primary">
        {t("mcp.connections.title", "Connected apps")}
      </h2>
      <p className="mt-1 mb-4 text-sm text-text-muted">
        {t(
          "mcp.connections.hint",
          "Apps you signed in to, through MCP or the REST API, each acting as one of your agents.",
        )}
      </p>
      <DataBoundary
        loading={loading}
        error={loadError !== null}
        errorStatus={loadError?.status ?? null}
        onRetry={() => void load()}
        isEmpty={connections.length === 0}
        skeleton={
          <div className="flex flex-col gap-2">
            {ROW_SKELETON_KEYS.map((key) => (
              <Skeleton key={key} className="h-12 w-full" />
            ))}
          </div>
        }
        empty={
          <EmptyState
            icon={Plug}
            title={t("mcp.connections.empty", "No app connected yet")}
            description={t(
              "mcp.connections.emptyHint",
              "To connect one, use “Connect an agent”, above. Only apps that sign in through the browser show up here.",
            )}
          />
        }
      >
        <ul className="flex flex-col divide-y divide-border">
          {connections.map((connection) => (
            <li
              key={`${connection.agent.id}:${connection.clientId}`}
              className="flex flex-wrap items-center gap-3 py-3"
            >
              <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium wrap-anywhere text-text-primary">
                    {connection.clientName}
                  </span>
                  {connection.unverified && (
                    <Badge variant="warning">
                      <ShieldAlert className="h-3.5 w-3.5" aria-hidden />
                      {t("mcp.consent.unverified", "Unverified")}
                    </Badge>
                  )}
                  {connection.instanceOperator && (
                    <Badge variant="warning">
                      {t("apiKeys.instanceOperatorBadge", "operator")}
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-muted">
                  <span>
                    {t("mcp.connections.as", "as @{{handle}}", {
                      handle: connection.agent.handle,
                    })}
                  </span>
                  <span>{connection.scopes.join(", ")}</span>
                  <span>
                    {t("mcp.connections.since", "since")}{" "}
                    <TimeCell value={connection.lastApprovedAt} />
                  </span>
                </div>
              </div>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => requestDisconnect(connection)}
              >
                {t("mcp.connections.disconnect", "Disconnect")}
              </Button>
            </li>
          ))}
        </ul>
      </DataBoundary>
      {/* NOTE: rendered unconditionally, see docs/modals.md (enforced by lint). */}
      <ConfirmDialog modal={confirm} />
    </Card>
  );
}
