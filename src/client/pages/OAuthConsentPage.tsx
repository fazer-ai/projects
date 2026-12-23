import { Bot, Plus, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, useLocation, useSearchParams } from "react-router";
import {
  Badge,
  Button,
  DataBoundary,
  FormField,
  Select,
  Skeleton,
  SwitchField,
  useModalController,
} from "@/client/components";
import { CreateAgentModal } from "@/client/components/agents/CreateAgentModal";
import { BrandLockup } from "@/client/components/BrandLockup";
import { EmptyState } from "@/client/components/EmptyState";
import { useAuth } from "@/client/contexts/AuthContext";
import { api } from "@/client/lib/api";
import { apiErrorMessage, cn } from "@/client/lib/utils";
import type { ApiKeyScope } from "@/shared/api-key-token";

type ConsentResponse = Awaited<
  ReturnType<ReturnType<typeof api.api.mcp.oauth.consent>["get"]>
>["data"];
type ConsentDetails = Extract<
  NonNullable<ConsentResponse>,
  { csrfToken: string }
>;

// NOTE: exhaustive over the scopes a grant can carry (fazer-ai/projects#278). The server only parks
// a request whose scopes it knows, so the last branch is for a server newer than this screen, and it
// says so rather than showing the scope's name.
function scopeLabel(t: ReturnType<typeof useTranslation>["t"], scope: string) {
  const known = scope as ApiKeyScope;
  switch (known) {
    case "read":
      return t(
        "mcp.scopes.read",
        "Read everything you can see: projects, tasks, comments and your notifications",
      );
    case "write":
      return t(
        "mcp.scopes.write",
        "Create and change projects, tasks and comments, as the agent",
      );
    case "admin":
      return t(
        "mcp.scopes.admin",
        "Administer: see every agent and key (for seven days at most)",
      );
    default:
      known satisfies never;
      return t(
        "mcp.scopes.other",
        "A permission this version of the app does not describe yet",
      );
  }
}

// The consent screen of the MCP server's OAuth (fazer-ai/projects#190). An MCP client (Claude Code,
// Codex) opened /api/mcp/oauth/authorize in this browser; the server parked the request and sent
// the person here, to approve or deny it and to choose which of their agents the client acts as.
// The client never acts as the person: what it writes is authored by the agent, like a key.
// biome-ignore lint/plugin/require-page-container: like the sign-in screen, it renders its own centered layout outside <Layout>, since the person arrives from another app
export function OAuthConsentPage() {
  const { t } = useTranslation();
  const { user, loading: authLoading } = useAuth();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const req = searchParams.get("req") ?? "";
  // NOTE: fazer-ai/projects#651. The organization the request was parked in, which /authorize put in
  // this address; the server answers the request only there.
  const org = searchParams.get("org") ?? "";
  const orgQuery = org ? { org } : {};
  const [switching, setSwitching] = useState(false);
  const [details, setDetails] = useState<ConsentDetails | null>(null);
  // NOTE: the request `details` were read for. After the organization picker the address names a new
  // request while the old one's details (its CSRF token, its scopes) are still drawn, so the screen
  // answers nothing until the new ones are in (Codex r2 on #797).
  const [detailsReq, setDetailsReq] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status: number | null } | null>(
    null,
  );
  const [agentId, setAgentId] = useState<string | null>(null);
  // NOTE: Opt-in scopes (`admin`) start unticked, so approving without looking grants the least the
  // request allows (fazer-ai/projects#192).
  const [optedIn, setOptedIn] = useState<string[]>([]);
  // NOTE: fazer-ai/projects#1372. The instance operator's tools, on top of `admin`: turning them on
  // turns admin on, and turning admin off turns them off, so the screen never shows what the server
  // would not grant.
  const [operatorTools, setOperatorTools] = useState(false);
  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  // NOTE: kept true once the browser is on its way to the client's callback, so the buttons stay
  // disabled through the navigation instead of offering a second answer to a request already used.
  const [leaving, setLeaving] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const createAgent = useModalController();
  const legendId = useId();
  const requestIdRef = useRef(0);

  const load = useCallback(
    async (preselect?: string) => {
      if (!req) {
        setLoadError({ status: 404 });
        setLoading(false);
        return;
      }
      const requestId = ++requestIdRef.current;
      setLoading(true);
      try {
        const { data, error } = await api.api.mcp.oauth
          .consent({ req })
          .get({ query: org ? { org } : {} });
        if (requestId !== requestIdRef.current) return;
        if (error || !data || !("csrfToken" in data)) {
          setLoadError({ status: error?.status ?? null });
          return;
        }
        setLoadError(null);
        setDetails(data);
        setDetailsReq(req);
        setOptedIn([]);
        setOperatorTools(false);
        setAgentId(preselect ?? data.preselectedAgentId);
      } catch {
        if (requestId === requestIdRef.current) setLoadError({ status: null });
      } finally {
        if (requestId === requestIdRef.current) setLoading(false);
      }
    },
    [req, org],
  );

  useEffect(() => {
    if (user) void load();
  }, [user, load]);

  if (!authLoading && !user) {
    const here = location.pathname + location.search;
    return (
      <Navigate to={`/login?redirect=${encodeURIComponent(here)}`} replace />
    );
  }

  const answer = async (decision: "approve" | "deny") => {
    if (!details || detailsReq !== req || submitting || leaving) return;
    setSubmitting(decision);
    setSubmitError("");
    let error: { status: number; value?: unknown } | null = null;
    let redirect: string | null = null;
    try {
      const result = await api.api.mcp.oauth.consent({ req }).post(
        {
          decision,
          csrfToken: details.csrfToken,
          ...(decision === "approve" && agentId
            ? {
                agentId,
                optInScopes: optedIn,
                ...(operatorTools ? { instanceOperator: true } : {}),
              }
            : {}),
        },
        { query: orgQuery },
      );
      error = result.error as typeof error;
      redirect =
        result.data && "redirect" in result.data ? result.data.redirect : null;
    } catch {
      error = { status: 0 };
    }
    if (redirect) {
      setLeaving(true);
      window.location.assign(redirect);
      return;
    }
    setSubmitting(null);
    if (error?.status === 404) {
      setLoadError({ status: 404 });
      return;
    }
    setSubmitError(
      apiErrorMessage(
        t,
        error,
        t("mcp.consent.failed", "Could not answer the request. Try again."),
      ),
    );
  };

  // NOTE: another organization is another request, parked there by the server; this screen then
  // reads that one, and the agents, the scopes and what is already connected are that organization's.
  const switchOrganization = async (slug: string) => {
    if (!details || detailsReq !== req || slug === details.organization.slug)
      return;
    setSwitching(true);
    setSubmitError("");
    try {
      const { data, error } = await api.api.mcp.oauth
        .consent({ req })
        .organization.post(
          { csrfToken: details.csrfToken, organization: slug },
          { query: orgQuery },
        );
      if (!data || !("requestId" in data)) {
        if (error?.status === 404) setLoadError({ status: 404 });
        else
          setSubmitError(
            apiErrorMessage(
              t,
              error,
              t(
                "mcp.consent.organizationFailed",
                "Could not change the organization. Try again.",
              ),
            ),
          );
        return;
      }
      setSearchParams(
        { req: data.requestId, org: data.organization },
        { replace: true },
      );
    } catch {
      setSubmitError(
        t(
          "mcp.consent.organizationFailed",
          "Could not change the organization. Try again.",
        ),
      );
    } finally {
      setSwitching(false);
    }
  };

  const busy =
    submitting !== null || leaving || switching || detailsReq !== req;

  return (
    <div className="flex h-dvh flex-col items-center overflow-y-auto bg-bg-primary p-4">
      <div className="my-auto w-full max-w-md">
        <div className="mb-8 text-center">
          <BrandLockup size="lg" className="justify-center" />
        </div>
        <div className="rounded-2xl border border-border bg-bg-secondary p-6">
          <DataBoundary
            loading={authLoading || (loading && !details)}
            error={loadError !== null}
            errorStatus={loadError?.status ?? null}
            errorLabel={
              loadError?.status === 404
                ? t(
                    "mcp.consent.notFound",
                    "This authorization request expired or was already answered. Start the connection again from the app that asked for it.",
                  )
                : undefined
            }
            onRetry={loadError?.status === 404 ? undefined : () => void load()}
            skeleton={
              <div className="flex flex-col gap-3">
                <Skeleton className="h-6 w-3/4" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-10 w-full" />
              </div>
            }
          >
            {details && (
              <div className="flex flex-col gap-5">
                <div className="flex flex-col gap-2">
                  <h1 className="text-xl font-semibold text-text-primary">
                    {t("mcp.consent.title", "Connect {{client}}?", {
                      client: details.clientName,
                    })}
                  </h1>
                  <p className="text-sm text-text-secondary">
                    {details.resource === "REST"
                      ? t(
                          "mcp.consent.leadRest",
                          "It will reach your projects through the REST API as the agent you choose below, never as you. What it writes is authored by that agent.",
                        )
                      : t(
                          "mcp.consent.lead",
                          "It will reach your projects through MCP as the agent you choose below, never as you. What it writes is authored by that agent.",
                        )}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 text-sm text-text-muted">
                    <span>
                      {t("mcp.consent.redirectHost", "Returns to {{host}}", {
                        host: details.redirectHost,
                      })}
                    </span>
                    {details.unverified && (
                      <Badge variant="warning">
                        <ShieldAlert className="h-3.5 w-3.5" aria-hidden />
                        {t("mcp.consent.unverified", "Unverified")}
                      </Badge>
                    )}
                  </div>
                  {details.unverified && (
                    <p className="text-sm text-text-muted">
                      {t(
                        "mcp.consent.unverifiedHint",
                        "This app registered itself and chose its own name. Approve only if you started this connection just now.",
                      )}
                    </p>
                  )}
                </div>

                <div className="flex flex-col gap-2">
                  <h2 className="text-sm font-medium text-text-primary">
                    {t("mcp.consent.scopesTitle", "It will be able to")}
                  </h2>
                  <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-text-secondary">
                    {details.scopes
                      .filter((scope) => !details.optInScopes.includes(scope))
                      .map((scope) => (
                        <li key={scope}>{scopeLabel(t, scope)}</li>
                      ))}
                  </ul>
                </div>

                {details.optInScopes.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <h2 className="text-sm font-medium text-text-primary">
                      {t("mcp.consent.optInTitle", "Only if you allow it")}
                    </h2>
                    <ul className="flex flex-col gap-2">
                      {details.optInScopes.map((scope) => (
                        <li key={scope}>
                          <SwitchField
                            checked={optedIn.includes(scope)}
                            disabled={submitting !== null || leaving}
                            onCheckedChange={(checked) => {
                              setOptedIn((prev) =>
                                checked
                                  ? [...prev, scope]
                                  : prev.filter((s) => s !== scope),
                              );
                              if (scope === "admin" && !checked)
                                setOperatorTools(false);
                            }}
                            label={scopeLabel(t, scope)}
                          />
                        </li>
                      ))}
                      {details.operatorOption && (
                        <li>
                          <SwitchField
                            checked={operatorTools}
                            disabled={submitting !== null || leaving}
                            onCheckedChange={(checked) => {
                              setOperatorTools(checked);
                              if (checked)
                                setOptedIn((prev) =>
                                  prev.includes("admin")
                                    ? prev
                                    : [...prev, "admin"],
                                );
                            }}
                            label={t(
                              "mcp.consent.operatorLabel",
                              "Instance operator tools (turns admin on too)",
                            )}
                          />
                          <p className="mt-1 pl-11 text-xs text-text-muted">
                            {t(
                              "mcp.consent.operatorReach",
                              "Reaches every organization of the instance, not only this one: see, suspend and reactivate organizations, verify or refuse pending accounts, and read and answer everyone's problem reports.",
                            )}
                          </p>
                        </li>
                      )}
                    </ul>
                    <p className="text-xs text-text-muted">
                      {t(
                        "mcp.consent.optInHint",
                        "Off unless you turn it on. Leave it off for everyday use: a connection with admin ends after 7 days.",
                      )}
                    </p>
                  </div>
                )}

                {details.organizations.length > 1 ? (
                  <FormField
                    label={t("mcp.consent.organizationTitle", "Organization")}
                    helperText={
                      operatorTools
                        ? t(
                            "mcp.consent.organizationHintOperator",
                            "The connection acts in this organization only, except for the instance operator tools, which reach them all.",
                          )
                        : t(
                            "mcp.consent.organizationHint",
                            "The connection acts in this organization only. To use it in another, connect again there.",
                          )
                    }
                  >
                    <Select
                      value={details.organization.slug}
                      disabled={busy}
                      onChange={(e) => void switchOrganization(e.target.value)}
                    >
                      {details.organizations.map((item) => (
                        <option key={item.slug} value={item.slug}>
                          {item.name}
                        </option>
                      ))}
                    </Select>
                  </FormField>
                ) : (
                  <p className="text-sm text-text-secondary">
                    {operatorTools
                      ? t(
                          "mcp.consent.organizationOnlyOperator",
                          "In {{name}}: the connection acts in this organization only, except for the instance operator tools, which reach them all.",
                          { name: details.organization.name },
                        )
                      : t(
                          "mcp.consent.organizationOnly",
                          "In {{name}}: the connection acts in this organization only.",
                          { name: details.organization.name },
                        )}
                  </p>
                )}

                <fieldset
                  className="flex flex-col gap-2"
                  aria-labelledby={legendId}
                  disabled={busy}
                >
                  <legend
                    id={legendId}
                    className="mb-1 text-sm font-medium text-text-primary"
                  >
                    {t("mcp.consent.agentTitle", "Act as")}
                  </legend>
                  {details.agents.length === 0 && (
                    <EmptyState
                      inline
                      icon={Bot}
                      title={t(
                        "mcp.consent.noAgentsTitle",
                        "You have no active agent",
                      )}
                      description={t(
                        "mcp.consent.noAgentsDescription",
                        "Create one to connect this app.",
                      )}
                    />
                  )}
                  {details.agents.map((agent) => (
                    <label
                      key={agent.id}
                      className={cn(
                        "flex items-center gap-3 rounded-lg border px-3 py-2 text-sm",
                        {
                          "border-accent bg-bg-hover": agentId === agent.id,
                          "border-border": agentId !== agent.id,
                        },
                      )}
                    >
                      <input
                        type="radio"
                        name="agent"
                        value={agent.id}
                        checked={agentId === agent.id}
                        onChange={() => setAgentId(agent.id)}
                      />
                      <Bot
                        className="h-4 w-4 shrink-0 text-text-muted"
                        aria-hidden
                      />
                      <span className="min-w-0 flex-1 truncate">
                        <span className="text-text-primary">
                          {agent.name || `@${agent.handle}`}
                        </span>{" "}
                        <span className="text-text-muted">{`@${agent.handle}`}</span>
                      </span>
                      {agent.isDefault && (
                        <Badge variant="secondary">
                          {t("agents.default", "Default")}
                        </Badge>
                      )}
                      {agent.connected && (
                        <Badge variant="success">
                          {t("mcp.consent.connected", "Connected")}
                        </Badge>
                      )}
                    </label>
                  ))}
                  <div>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => createAgent.open()}
                      disabled={busy}
                    >
                      <Plus className="h-4 w-4" aria-hidden />
                      {t("mcp.consent.newAgent", "New agent")}
                    </Button>
                  </div>
                </fieldset>

                {submitError && (
                  <div
                    role="alert"
                    className="rounded-lg border border-error bg-error-soft px-4 py-2 text-sm text-error"
                  >
                    {submitError}
                  </div>
                )}

                <div className="flex flex-col gap-2">
                  <Button
                    onClick={() => void answer("approve")}
                    loading={submitting === "approve" || leaving}
                    disabled={busy || !agentId}
                  >
                    {t("mcp.consent.approve", "Approve")}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => void answer("deny")}
                    loading={submitting === "deny"}
                    disabled={busy}
                  >
                    {t("mcp.consent.deny", "Deny")}
                  </Button>
                </div>
                <p className="text-center text-xs text-text-muted">
                  {t(
                    "mcp.consent.account",
                    "Signed in as {{email}}. You can disconnect it any time in Settings, Agents.",
                    { email: details.accountEmail ?? "" },
                  )}
                </p>
              </div>
            )}
          </DataBoundary>
        </div>
      </div>
      {/* NOTE: rendered unconditionally, see docs/modals.md (enforced by lint). */}
      <CreateAgentModal
        modal={createAgent}
        organization={org || undefined}
        organizationId={details?.organization.id}
        onCreated={(agent) => void load(agent.id)}
      />
    </div>
  );
}
