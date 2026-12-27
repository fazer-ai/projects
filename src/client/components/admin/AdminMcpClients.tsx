import { Plug, ShieldAlert, ShieldCheck, ShieldOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import { Button } from "@/client/components/Button";
import { Card } from "@/client/components/Card";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { CopyField } from "@/client/components/CopyField";
import { EmptyState } from "@/client/components/EmptyState";
import { useModalController } from "@/client/components/Modal";
import {
  FillerDash,
  PagedListBar,
  PagedListBoundary,
  PageFillerRows,
} from "@/client/components/PagedListBoundary";
import { Skeleton } from "@/client/components/Skeleton";
import { TimeCell } from "@/client/components/TimeCell";
import { useToast } from "@/client/components/Toast";
import { useAuthRefresh } from "@/client/contexts/AuthContext";
import { PageLoadError, usePagedList } from "@/client/hooks/usePagedList";
import { api } from "@/client/lib/api";
import { apiErrorMessage, loadErrorMessage } from "@/client/lib/utils";
import {
  MCP_CLIENTS_SCREEN_PAGE_SIZE,
  PAGE_SIZE_MAX,
} from "@/shared/page-limits";

type ClientsResponse = Awaited<
  ReturnType<typeof api.api.mcp.admin.clients.get>
>["data"];
type TokensResponse = Awaited<
  ReturnType<typeof api.api.mcp.admin.tokens.get>
>["data"];
type McpToken = Extract<
  NonNullable<TokensResponse>,
  { tokens: unknown }
>["tokens"][number];
type McpClient = Extract<
  NonNullable<ClientsResponse>,
  { clients: unknown }
>["clients"][number] & { tokens: McpToken[] };

// NOTE: a page of clients asks for their live tokens a page of the ceiling at a time, until the last
// (Codex verifier on #996): no ceiling hides a token the operator may need to revoke. An answer without
// the page's numbers (a replica of the release before) is a failure to retry.
async function readClientTokens(
  clientIds: string[],
  signal: AbortSignal,
): Promise<McpToken[]> {
  if (clientIds.length === 0) return [];
  const tokens: McpToken[] = [];
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const { data, error } = await api.api.mcp.admin.tokens.get({
      query: { page, pageSize: PAGE_SIZE_MAX, clientId: clientIds },
      fetch: { signal },
    });
    if (
      error ||
      !data ||
      !("tokens" in data) ||
      !Array.isArray(data.tokens) ||
      typeof data.page !== "number" ||
      typeof data.totalPages !== "number"
    )
      throw new PageLoadError(error?.status ?? null);
    // NOTE: a token revoked or issued between two pages shifts the offsets, so one already taken can
    // come again: it is kept once.
    for (const token of data.tokens)
      if (!seen.has(token.id)) {
        seen.add(token.id);
        tokens.push(token);
      }
    if (data.page >= data.totalPages) return tokens;
  }
}

const ROW_SKELETON_KEYS = ["mcp-client-0", "mcp-client-1"];

function redirectHosts(client: McpClient): string {
  return [
    ...new Set(
      client.redirectUris.map((uri) => {
        try {
          return new URL(uri).host;
        } catch {
          return uri;
        }
      }),
    ),
  ].join(", ");
}

// The admin's view of MCP sign-in (fazer-ai/projects#190): every client that registered or was
// registered, which ones are trusted (they skip the consent screen for a person with one agent
// approved), the live tokens with their agent and owner, and the two cuts: revoke one pair, or
// delete a client for everyone.
export function AdminMcpClients() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [busyClient, setBusyClient] = useState<string | null>(null);
  const [deleted, setDeleted] = useState<ReadonlySet<string>>(new Set());
  const confirm = useModalController<ConfirmPayload>();

  // NOTE: fazer-ai/projects#985 (docs/pagination.md). A table paged by number, a client a row with its
  // live tokens under it (asked for the clients of the page, `readClientTokens`), the page fitting the
  // screen.
  const sectionRef = useRef<HTMLDivElement>(null);
  // NOTE: `meta` is a new object on each read that succeeds, and only then (a local update of the rows
  // leaves it), which is what ends a refusal below (Codex r15 on #996).
  const list = usePagedList<McpClient, { read: number }>(
    async ({ page, pageSize }, signal) => {
      const { data, error } = await api.api.mcp.admin.clients.get({
        query: { page, pageSize },
        fetch: { signal },
      });
      // NOTE: an answer without the page's numbers (a replica of the release before, during a rolling
      // update or after a rollback) is a failure to retry, never a row that breaks the section.
      if (
        error ||
        !data ||
        !("clients" in data) ||
        typeof data.total !== "number" ||
        typeof data.page !== "number" ||
        typeof data.totalPages !== "number"
      )
        throw new PageLoadError(error?.status ?? null);
      // NOTE: grouped by hand: `Map.groupBy` is missing from browsers this page still serves (Safari
      // before 17.4), where it would be a load error no Retry clears (Codex r34 on #996).
      const tokens = new Map<string, McpToken[]>();
      for (const token of await readClientTokens(
        data.clients.map((client) => client.clientId),
        signal,
      )) {
        const own = tokens.get(token.clientId);
        if (own) own.push(token);
        else tokens.set(token.clientId, [token]);
      }
      return {
        items: data.clients.map((client) => ({
          ...client,
          tokens: tokens.get(client.clientId) ?? [],
        })),
        total: data.total,
        page: data.page,
        totalPages: data.totalPages,
        meta: { read: Date.now() },
      };
    },
    [],
    { pageSize: MCP_CLIENTS_SCREEN_PAGE_SIZE, fitTo: sectionRef },
  );
  const clients = list.items;
  const load = list.reload;

  const fail = (error: { value?: unknown } | null, fallback: string) =>
    showToast(apiErrorMessage(t, error, fallback), "error");

  const toggleTrust = async (client: McpClient) => {
    setBusyClient(client.clientId);
    let error: { value?: unknown } | null = null;
    let updated: Partial<McpClient> | null = null;
    try {
      const answer = await api.api.mcp.admin
        .clients({ clientId: client.clientId })
        .patch({ firstParty: !client.firstParty });
      error = answer.error;
      if (answer.data && "client" in answer.data) updated = answer.data.client;
    } catch {
      error = {};
    }
    setBusyClient(null);
    if (error) {
      fail(error, t("mcp.admin.updateFailed", "Could not update the client."));
      return;
    }
    // NOTE: Codex r2 on #996. A confirmed write lands on the row at once, so a reread that fails (the
    // page keeps its rows then) never leaves the old Trust offered again.
    if (updated) {
      const answered = updated;
      list.setItems((items) =>
        items.map((row) =>
          row.clientId === client.clientId ? { ...row, ...answered } : row,
        ),
      );
    }
    await load();
  };

  const requestDelete = (client: McpClient) => {
    confirm.open({
      title: t("mcp.admin.deleteTitle", "Delete {{client}}?", {
        client: client.name,
      }),
      message: t(
        "mcp.admin.deleteMessage",
        "Every agent signed in through it is disconnected now. A client that registered itself can register again, and its people approve it again.",
      ),
      confirmLabel: t("mcp.admin.delete", "Delete"),
      danger: true,
      onConfirm: async () => {
        let error: { value?: unknown } | null = null;
        try {
          ({ error } = await api.api.mcp.admin
            .clients({ clientId: client.clientId })
            .delete());
        } catch {
          error = {};
        }
        if (error) {
          fail(
            error,
            t("mcp.admin.deleteFailed", "Could not delete the client."),
          );
          throw new Error("delete failed");
        }
        showToast(t("mcp.admin.deleted", "Client deleted"), "success");
        // NOTE: Codex r3 on #996. The row stays, marked deleted and with nothing to act on, until the
        // reread: dropping it would leave the bar's total and pages saying otherwise when it fails.
        setDeleted((current) => new Set(current).add(client.clientId));
        await load();
      },
    });
  };

  const itemsRef = useRef(list.items);
  itemsRef.current = list.items;
  const requestRevoke = (token: McpToken) => {
    confirm.open({
      title: t("mcp.admin.revokeTitle", "Revoke {{client}} for @{{handle}}?", {
        client: token.clientName,
        handle: token.agentHandle,
      }),
      message: t(
        "mcp.admin.revokeMessage",
        "Every token this agent holds for this client stops working now. The owner can connect it again.",
      ),
      confirmLabel: t("apiKeys.revoke", "Revoke"),
      danger: true,
      onConfirm: async () => {
        // NOTE: the pair's tokens known when the revoke is sent, which it cuts: a token issued after it
        // (the owner connecting again, read by a refit meanwhile) stays (Codex r30 on #996).
        const cut = new Set(
          itemsRef.current
            .filter((row) => row.clientId === token.clientId)
            .flatMap((row) => row.tokens)
            .filter((other) => other.agentId === token.agentId)
            .map((other) => other.id),
        );
        let error: { value?: unknown } | null = null;
        try {
          ({ error } = await api.api.mcp.admin
            .tokens({ id: token.id })
            .delete());
        } catch {
          error = {};
        }
        if (error) {
          fail(error, t("mcp.admin.revokeFailed", "Could not revoke."));
          throw new Error("revoke failed");
        }
        showToast(t("mcp.admin.revoked", "Access revoked"), "success");
        // NOTE: the revoke cuts every token of the agent for the client it knew, so they leave the row.
        list.setItems((items) =>
          items.map((row) =>
            row.clientId === token.clientId
              ? {
                  ...row,
                  tokens: row.tokens.filter((other) => !cut.has(other.id)),
                }
              : row,
          ),
        );
        await load();
      },
    });
  };

  // NOTE: Codex r14 on #996. The operator lost while the page was open: a 403 hides the rows (a change
  // of page that fails keeps them, with the owners' addresses and the actions) and reads the session
  // again, so the route guard follows. It holds until a read succeeds (a new `meta`, which a local
  // update of the rows does not make): a later read that fails for another reason says why, with a
  // Retry, and never brings the rows back.
  const refusedNow = list.error?.status === 403;
  const [refusedOver, setRefusedOver] = useState<{
    meta: typeof list.meta;
  } | null>(null);
  if (refusedNow && (refusedOver === null || refusedOver.meta !== list.meta))
    setRefusedOver({ meta: list.meta });
  const refused =
    refusedNow || (refusedOver !== null && refusedOver.meta === list.meta);
  // NOTE: the list is asked once more when the session read after the refusal completes (access given
  // back in between), with the rows hidden until it answers, and never after the section left (Codex
  // r25 on #996).
  const refreshSession = useAuthRefresh();
  const retryList = list.retry;
  const recheckedRef = useRef(false);
  const refusedRef = useRef(refused);
  refusedRef.current = refused;
  useEffect(() => {
    if (!refused) {
      recheckedRef.current = false;
      return;
    }
    if (recheckedRef.current) return;
    recheckedRef.current = true;
    void refreshSession().then(() => {
      if (refusedRef.current) void retryList();
    });
  }, [refused, refreshSession, retryList]);
  useEffect(
    () => () => {
      refusedRef.current = false;
    },
    [],
  );
  // NOTE: fazer-ai/projects#997. A refusal hides the list and the confirmation drawn with it: a pending
  // one is closed, or a read that succeeds before its request settles would draw it again, without its
  // busy state, offering Confirm a second time.
  const closeConfirm = confirm.close;
  useEffect(() => {
    if (refused) closeConfirm();
  }, [refused, closeConfirm]);
  if (refused)
    return (
      <Card>
        <h2 className="font-semibold text-text-primary">
          {t("mcp.admin.title", "MCP clients")}
        </h2>
        <EmptyState
          icon={ShieldOff}
          title={t(
            "mcp.admin.notOperator",
            "Only the instance's operator sees its MCP clients",
          )}
          action={
            !refusedNow && list.error !== null ? (
              <div className="flex flex-col items-center gap-2">
                <p role="alert" className="text-sm text-text-muted">
                  {loadErrorMessage(
                    t,
                    list.error.status,
                    t("mcp.admin.loadError", "Could not load the MCP clients."),
                  )}
                </p>
                <Button
                  variant="secondary"
                  loading={list.fetching}
                  onClick={() => void list.retry()}
                >
                  {t("common.retry", "Retry")}
                </Button>
              </div>
            ) : undefined
          }
        />
      </Card>
    );

  return (
    <Card ref={sectionRef}>
      <h2 className="font-semibold text-text-primary">
        {t("mcp.admin.title", "MCP clients")}
      </h2>
      <p className="mt-1 mb-4 text-sm text-text-muted">
        {t(
          "mcp.admin.hint",
          "Apps that sign in to the MCP server. A trusted client skips the consent screen for a person who already approved it for exactly one agent.",
        )}
      </p>
      {/* NOTE: the bar at the top of the list, always in this place (docs/pagination.md). */}
      <PagedListBar
        list={list}
        label={t("mcp.admin.pages", "Pages of MCP clients")}
        noun={(count) => t("mcp.admin.noun", "clients", { count })}
        className="mb-2"
      />
      <PagedListBoundary
        list={list}
        errorLabel={t("mcp.admin.loadError", "Could not load the MCP clients.")}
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
            title={t("mcp.admin.empty", "No client registered yet")}
          />
        }
      >
        <ul className="flex flex-col divide-y divide-border">
          {clients.map((client) => {
            const gone = deleted.has(client.clientId);
            const live = gone ? [] : client.tokens;
            return (
              <li
                key={client.clientId}
                data-page-row
                className="flex flex-col gap-2 py-3"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <div
                    data-row-column
                    className="flex min-w-0 flex-1 basis-64 flex-col gap-1"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {/* NOTE: a name or a host with no space (a name may have 200 characters)
                          wraps inside its column instead of running under Trust and Delete: beside
                          the Admin's section column the card is narrower (Codex r10 on #986). */}
                      <span
                        data-row-title
                        className="min-w-0 font-medium wrap-anywhere text-text-primary"
                      >
                        {client.name}
                      </span>
                      {gone ? (
                        <Badge variant="error">
                          {t("mcp.admin.deletedBadge", "Deleted")}
                        </Badge>
                      ) : client.firstParty ? (
                        <Badge variant="success">
                          <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
                          {t("mcp.admin.trusted", "Trusted")}
                        </Badge>
                      ) : (
                        client.unverified && (
                          <Badge variant="warning">
                            <ShieldAlert className="h-3.5 w-3.5" aria-hidden />
                            {t("mcp.consent.unverified", "Unverified")}
                          </Badge>
                        )
                      )}
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-text-muted">
                      <span className="min-w-0 wrap-anywhere">
                        {redirectHosts(client)}
                      </span>
                      <span>
                        <TimeCell value={client.createdAt} />
                      </span>
                    </div>
                    {/* NOTE: fazer-ai/projects#1056. One registered by the operator signs in only with
                        this ID in its config; one that registered itself already holds its own. */}
                    {!gone && client.dynamicallyRegistered === false && (
                      <div className="flex flex-col gap-1 text-sm text-text-secondary">
                        <span>
                          {t(
                            "mcp.admin.clientId",
                            "Client ID, for whoever sets this client up:",
                          )}
                        </span>
                        <CopyField
                          value={client.clientId}
                          copyLabel={t(
                            "mcp.admin.copyClientId",
                            "Copy client ID",
                          )}
                        />
                      </div>
                    )}
                  </div>
                  {!gone && (
                    <>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={busyClient === client.clientId}
                        onClick={() => void toggleTrust(client)}
                      >
                        {client.firstParty
                          ? t("mcp.admin.untrust", "Remove trust")
                          : t("mcp.admin.trust", "Trust")}
                      </Button>
                      <Button
                        variant="danger"
                        size="sm"
                        onClick={() => requestDelete(client)}
                      >
                        {t("mcp.admin.delete", "Delete")}
                      </Button>
                    </>
                  )}
                </div>
                {live.length > 0 && (
                  <ul className="flex flex-col gap-1 pl-4">
                    {live.map((token) => (
                      <li
                        key={token.id}
                        className="flex flex-wrap items-center gap-3 text-sm"
                      >
                        <span className="min-w-0 flex-1 truncate text-text-secondary">
                          {t("mcp.admin.tokenOf", "@{{handle}} of {{owner}}", {
                            handle: token.agentHandle,
                            owner:
                              token.ownerEmail ??
                              (token.ownerHandle
                                ? `@${token.ownerHandle}`
                                : "-"),
                          })}{" "}
                          <span className="text-text-muted">
                            {token.scopes.join(", ")}
                          </span>
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => requestRevoke(token)}
                        >
                          {t("apiKeys.revoke", "Revoke")}
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
          <PageFillerRows
            as="li"
            className="justify-between gap-3"
            fields={
              <>
                <FillerDash />
                <FillerDash />
              </>
            }
          />
        </ul>
      </PagedListBoundary>
      {/* NOTE: rendered unconditionally, see docs/modals.md (enforced by lint). */}
      <ConfirmDialog modal={confirm} />
    </Card>
  );
}
