import { Bot, KeyRound, Pencil, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  EmptyState,
  Skeleton,
  useModalController,
  useToast,
} from "@/client/components";
import { PersonAvatar } from "@/client/components/Avatar";
import { CreateAgentModal } from "@/client/components/agents/CreateAgentModal";
import { McpClientPicker } from "@/client/components/agents/McpClientPicker";
import { McpConnectionsCard } from "@/client/components/agents/McpConnectionsCard";
import {
  RenameAgentModal,
  type RenameAgentTarget,
} from "@/client/components/agents/RenameAgentModal";
import { ResumeTemplatesCard } from "@/client/components/agents/ResumeTemplatesCard";
import {
  type ApiKeyCreateInput,
  ApiKeyCreateModal,
  type ApiKeyCreateResult,
} from "@/client/components/api-keys/ApiKeyCreateModal";
import {
  type ApiKeyRow,
  ApiKeysTable,
} from "@/client/components/api-keys/ApiKeysTable";
import { PhotoControls } from "@/client/components/people/PhotoControls";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import {
  mcpServerUrl,
  resolveMcpOrigin,
  submitApiKeyCreate,
} from "@/client/lib/api-keys";
import { apiErrorMessage } from "@/client/lib/utils";
import type { ApiKeyScope } from "@/shared/api-key-token";

type AgentsResponse = Awaited<ReturnType<typeof api.api.v1.agents.get>>["data"];
type Agent = Extract<
  NonNullable<AgentsResponse>,
  { data: unknown }
>["data"][number];

// NOTE: `admin` only for an ADMIN: the server refuses it for anyone else (403), and a person who is
// not an admin never sees the option at all (fazer-ai/projects#80).
const MEMBER_SCOPES: readonly ApiKeyScope[] = ["read", "write"];
const ADMIN_SCOPES: readonly ApiKeyScope[] = ["read", "write", "admin"];

const AGENT_SKELETON_KEYS = ["agent-card-0", "agent-card-1"];

// Settings, Agents (fazer-ai/projects#80): the person's own agents, the default one first, each with
// its keys. Every API or MCP access happens through one of these; a person has no key of their own.
export function SettingsAgentsPage() {
  const { t } = useTranslation();
  const {
    user,
    publicUrl,
    mcpClientRegistration,
    pluginSlug,
    organizationRole,
    organization,
    organizations = [],
  } = useAuth();
  // NOTE: fazer-ai/projects#651 (docs/organizations.md, section 9). A key opens one organization, the
  // one this page is in: the keys listed are this organization's, and a new one is minted for it.
  const organizationName =
    organizations.find((item) => item.id === organization?.id)?.name ??
    organization?.slug ??
    "";
  const { showToast } = useToast();
  const [agents, setAgents] = useState<Agent[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  // NOTE: bumped after anything that changes an agent's keys, so its list refetches.
  const [keysVersion, setKeysVersion] = useState(0);
  // NOTE: bumped after an agent is deactivated or reactivated, which cuts its MCP connections.
  const [connectionsVersion, setConnectionsVersion] = useState(0);
  const [keyTarget, setKeyTarget] = useState<Agent | null>(null);
  const [renameTarget, setRenameTarget] = useState<RenameAgentTarget | null>(
    null,
  );
  const createAgentModal = useModalController();
  const newKeyModal = useModalController();
  const renameModal = useModalController();
  const confirm = useModalController<ConfirmPayload>();
  const requestIdRef = useRef(0);

  const origin = resolveMcpOrigin(publicUrl);
  // NOTE: `admin` on a key is the organization's (fazer-ai/projects#646): offered to its owners and
  // admins, whatever `users.role` says.
  const scopes =
    organizationRole === "owner" || organizationRole === "admin"
      ? ADMIN_SCOPES
      : MEMBER_SCOPES;

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data, error } = await api.api.v1.agents.get();
      if (requestId !== requestIdRef.current) return;
      if (error || !data || !("data" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setAgents(data.data);
    } catch {
      // NOTE: Eden rejects instead of resolving `{ error }` for a request that never reached the
      // server or came back with a body it could not parse; without this the list would read as
      // empty instead of failed.
      if (requestId === requestIdRef.current) setLoadError({ status: null });
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const keysChanged = () => {
    setKeysVersion((v) => v + 1);
    void load();
  };

  const openNewKey = (agent: Agent) => {
    setKeyTarget(agent);
    newKeyModal.open();
  };

  const openRename = (agent: Agent) => {
    setRenameTarget(agent);
    renameModal.open();
  };

  const createKey = (
    input: ApiKeyCreateInput,
    idempotencyKey: string,
  ): Promise<ApiKeyCreateResult> => {
    if (!keyTarget) {
      return Promise.resolve({ ok: false, message: "", retryable: false });
    }
    const agentId = keyTarget.id;
    return submitApiKeyCreate(
      (i, o) => api.api.v1.agents({ id: agentId })["api-keys"].post(i, o),
      input,
      idempotencyKey,
      t,
      t("apiKeys.createFailed", "Could not create the key."),
    );
  };

  const requestToggleActive = (agent: Agent) => {
    const deactivating = agent.deactivatedAt === null;
    confirm.open({
      title: deactivating
        ? t("agents.deactivateTitle", "Deactivate @{{handle}}?", {
            handle: agent.handle,
          })
        : t("agents.reactivateTitle", "Reactivate @{{handle}}?", {
            handle: agent.handle,
          }),
      message: deactivating
        ? t(
            "agents.deactivateMessageMcp",
            "Every key of this agent stops working until it is reactivated. The keys are kept, not revoked. Apps signed in as this agent are disconnected for good.",
          )
        : t(
            "agents.reactivateMessage",
            "Its keys that are not revoked or expired start working again.",
          ),
      confirmLabel: deactivating
        ? t("agents.deactivate", "Deactivate")
        : t("agents.reactivate", "Reactivate"),
      danger: deactivating,
      onConfirm: async () => {
        let failed = false;
        let error: { value?: unknown } | null = null;
        try {
          ({ error } = await api.api.v1
            .agents({ id: agent.id })
            .patch({ deactivated: deactivating }));
          failed = error !== null;
        } catch {
          failed = true;
        }
        if (failed) {
          showToast(
            apiErrorMessage(
              t,
              error,
              t("agents.updateFailed", "Could not update the agent."),
            ),
            "error",
          );
          throw new Error("agent update failed");
        }
        showToast(
          deactivating
            ? t("agents.deactivated", "Agent deactivated")
            : t("agents.reactivated", "Agent reactivated"),
          "success",
        );
        setConnectionsVersion((v) => v + 1);
        await load();
      },
    });
  };

  const requestRevoke = (agent: Agent, key: ApiKeyRow) => {
    confirm.open({
      title: t("apiKeys.revokeTitle", "Revoke this key?"),
      message: t(
        "apiKeys.revokeMessage",
        "Anything using {{prefix}} stops working immediately. This cannot be undone.",
        { prefix: key.prefix },
      ),
      confirmLabel: t("apiKeys.revoke", "Revoke"),
      danger: true,
      onConfirm: async () => {
        let failed = false;
        let error: { value?: unknown } | null = null;
        try {
          ({ error } = await api.api.v1
            .agents({ id: agent.id })
            ["api-keys"]({ keyId: key.id })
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
              t("apiKeys.revokeFailed", "Could not revoke the key."),
            ),
            "error",
          );
          throw new Error("revoke failed");
        }
        showToast(t("apiKeys.revokedToast", "Key revoked"), "success");
        keysChanged();
      },
    });
  };

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-64">
            <h2 className="font-semibold text-text-primary">
              {t("settings.agents", "Agents")}
            </h2>
            <p className="mt-1 text-sm text-text-muted">
              {t(
                "agents.settingsSubtitle",
                "Your agents act for you over the API and MCP: each one sees exactly what you see, and what it does is recorded under its own name. The token of a key is shown once, when it is created.",
              )}
            </p>
            {organizationName && (
              <p className="mt-1 text-sm text-text-muted">
                {t(
                  "agents.keysOrganization",
                  "The keys here open {{name}}: they are listed and created for this organization only. An agent acting in another organization needs a key made there.",
                  { name: organizationName },
                )}
              </p>
            )}
          </div>
          <Button size="sm" onClick={() => createAgentModal.open()}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t("agents.new", "New agent")}
          </Button>
        </div>

        <DataBoundary
          loading={loading}
          error={loadError !== null}
          errorStatus={loadError?.status}
          errorLabel={t("agents.loadError", "Could not load the agents.")}
          onRetry={() => {
            setLoading(true);
            void load();
          }}
          isEmpty={agents.length === 0}
          skeleton={
            <div className="flex flex-col gap-3 py-2">
              {AGENT_SKELETON_KEYS.map((key) => (
                <Skeleton key={key} className="h-24 w-full" />
              ))}
            </div>
          }
          empty={
            <EmptyState
              icon={Bot}
              title={t("agents.empty", "No agents yet")}
              description={t(
                "agents.emptyHint",
                "Create one, then give it a key to act through the API or MCP.",
              )}
            />
          }
        >
          <ul className="flex flex-col gap-5">
            {agents.map((agent) => (
              <AgentSection
                key={agent.id}
                agent={agent}
                version={keysVersion}
                onNewKey={() => openNewKey(agent)}
                onRename={() => openRename(agent)}
                onToggleActive={() => requestToggleActive(agent)}
                onRevoke={(key) => requestRevoke(agent, key)}
                onPhotoChanged={() => void load()}
              />
            ))}
          </ul>
        </DataBoundary>
      </Card>

      {/* NOTE: fazer-ai/projects#821: connecting comes right after the agents it connects, for any
          MCP client (the template's screen), then how to reopen their sessions, then the apps
          connected. */}
      <Card>
        <h2 className="font-semibold text-text-primary">
          {t("mcp.connect.title", "Connect an agent")}
        </h2>
        <p className="mt-1 mb-4 text-sm text-text-muted">
          {t(
            "mcp.connect.description",
            "Pick the agent you use and copy the instructions: it connects to this app by itself, and you choose which of your agents it acts as.",
          )}
        </p>
        <McpClientPicker
          url={mcpServerUrl(origin)}
          clientRegistration={mcpClientRegistration}
          pluginSlug={pluginSlug}
        />
      </Card>

      <ResumeTemplatesCard />

      <McpConnectionsCard version={connectionsVersion} />

      {/* NOTE: every modal rendered unconditionally, see docs/modals.md (enforced by lint). */}
      <CreateAgentModal
        modal={createAgentModal}
        onCreated={() => void load()}
      />
      <RenameAgentModal
        modal={renameModal}
        agent={renameTarget}
        onRenamed={() => void load()}
      />
      <ApiKeyCreateModal
        modal={newKeyModal}
        title={t("agents.newKeyTitle", "New key for @{{handle}}", {
          handle: keyTarget?.handle ?? "",
        })}
        description={
          organizationName
            ? t(
                "agents.newKeyDescriptionOrganization",
                "The key acts as this agent, not as you, in {{name}} only: it sees what you see there, and what it writes is authored by the agent.",
                { name: organizationName },
              )
            : t(
                "agents.newKeyDescription",
                "The key acts as this agent, not as you: it sees what you see, and what it writes is authored by the agent.",
              )
        }
        scopes={scopes}
        onCreate={createKey}
        onCreated={keysChanged}
        mcpOrigin={origin}
        operator={user?.role === "ADMIN"}
      />
      <ConfirmDialog modal={confirm} />
    </div>
  );
}

function AgentSection({
  agent,
  version,
  onNewKey,
  onRename,
  onToggleActive,
  onRevoke,
  onPhotoChanged,
}: {
  agent: Agent;
  version: number;
  onNewKey: () => void;
  onRename: () => void;
  onToggleActive: () => void;
  onRevoke: (key: ApiKeyRow) => void;
  onPhotoChanged: () => void;
}) {
  const { t } = useTranslation();
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const requestIdRef = useRef(0);
  const active = agent.deactivatedAt === null;
  const headingId = `agent-${agent.id}-name`;

  const load = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const { data, error } = await api.api.v1
        .agents({ id: agent.id })
        ["api-keys"].get();
      if (requestId !== requestIdRef.current) return;
      if (error || !data || !("data" in data)) {
        setLoadError({ status: error?.status ?? null });
        return;
      }
      setLoadError(null);
      setKeys(data.data);
    } catch {
      if (requestId === requestIdRef.current) setLoadError({ status: null });
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  }, [agent.id]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is the refetch signal itself.
  useEffect(() => {
    void load();
  }, [load, version]);

  return (
    <li
      aria-labelledby={headingId}
      // NOTE: sections divided by a rule, not boxed: a border and padding around each agent took
      // the width the key table needs beside the settings nav, and its actions went off-screen.
      className="flex flex-col gap-3 border-t border-border pt-4 first:border-t-0 first:pt-0"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PersonAvatar
          name={agent.name}
          handle={agent.handle}
          kind="AGENT"
          avatarUrl={agent.avatarUrl}
          size="lg"
        />
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex flex-wrap items-center gap-2">
            <h3
              id={headingId}
              className="min-w-0 truncate font-medium text-text-primary"
            >
              {agent.name || `@${agent.handle}`}
            </h3>
            {agent.isDefault && (
              <Badge variant="primary">{t("agents.default", "Default")}</Badge>
            )}
            {!active && (
              <Badge variant="secondary">
                {t("agents.inactive", "Deactivated")}
              </Badge>
            )}
          </div>
          <code className="font-mono text-xs text-text-muted">
            {`@${agent.handle}`}
          </code>
          {/* NOTE: fazer-ai/projects#208, part 2: an agent is a bot glyph until its owner gives it a
              photo. */}
          <div className="mt-2">
            <PhotoControls
              avatarUrl={agent.avatarUrl}
              agentId={agent.id}
              size="sm"
              onChange={onPhotoChanged}
            />
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={onRename}>
            <Pencil className="h-3 w-3" aria-hidden="true" />
            {t("agents.rename", "Rename")}
          </Button>
          <Button
            variant={active ? "danger" : "secondary"}
            size="sm"
            onClick={onToggleActive}
          >
            {active
              ? t("agents.deactivate", "Deactivate")
              : t("agents.reactivate", "Reactivate")}
          </Button>
          <Button size="sm" onClick={onNewKey}>
            <KeyRound className="h-3 w-3" aria-hidden="true" />
            {t("apiKeys.new", "New key")}
          </Button>
        </div>
      </div>
      <DataBoundary
        loading={loading}
        error={loadError !== null}
        errorStatus={loadError?.status}
        errorLabel={t("agents.keysLoadError", "Could not load the keys.")}
        onRetry={() => {
          setLoading(true);
          void load();
        }}
        isEmpty={keys.length === 0}
        skeleton={<Skeleton className="h-16 w-full" />}
        empty={
          <EmptyState
            compact
            icon={KeyRound}
            title={t("agents.noKeysTitle", "No keys yet")}
            // NOTE: the API refuses a deactivated agent's keys, so the hint says it needs reactivating.
            description={
              active
                ? t(
                    "agents.noKeysDescription",
                    "Create one with New key to let this agent act through the API or MCP.",
                  )
                : t(
                    "agents.noKeysInactiveDescription",
                    "Reactivate this agent before creating a key: a deactivated agent's keys are refused.",
                  )
            }
          />
        }
      >
        <ApiKeysTable keys={keys} onRevoke={onRevoke} />
      </DataBoundary>
    </li>
  );
}
