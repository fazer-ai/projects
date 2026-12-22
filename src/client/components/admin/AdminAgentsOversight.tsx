import { Bot, KeyRound, ShieldOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/client/components/Badge";
import { Button } from "@/client/components/Button";
import { Card } from "@/client/components/Card";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import { EmptyState } from "@/client/components/EmptyState";
import { useModalController } from "@/client/components/Modal";
import {
  FillerDash,
  PagedListBar,
  PagedListBoundary,
  PageFillerRows,
} from "@/client/components/PagedListBoundary";
import { Skeleton } from "@/client/components/Skeleton";
import { SwitchField } from "@/client/components/SwitchField";
import { TimeCell } from "@/client/components/TimeCell";
import { useToast } from "@/client/components/Toast";
import {
  useAuthRefresh,
  useOrganizationRole,
} from "@/client/contexts/AuthContext";
import { useLiveHold } from "@/client/contexts/TasksLiveContext";
import { PageLoadError, usePagedList } from "@/client/hooks/usePagedList";
import { answeredAt } from "@/client/lib/answeredAt";
import { api } from "@/client/lib/api";
import { rateLimitResetMs } from "@/client/lib/livePacer";
import { apiErrorMessage, cn, loadErrorMessage } from "@/client/lib/utils";
import { ADMIN_AGENTS_SCREEN_PAGE_SIZE } from "@/shared/page-limits";

type OversightResponse = Awaited<
  ReturnType<typeof api.api.v1.admin.agents.get>
>["data"];
type OversightAgent = Extract<
  NonNullable<OversightResponse>,
  { data: unknown }
>["data"][number];
type OversightKey = OversightAgent["apiKeys"][number];

const ROW_SKELETON_KEYS = ["oversight-0", "oversight-1", "oversight-2"];
// NOTE: fazer-ai/projects#997. The backoff of a reread for an expiry that failed: 5 s, doubling, at most
// a minute.
export const EXPIRY_RETRY_BASE_MS = 5_000;
export const EXPIRY_RETRY_MAX_MS = 60_000;
// NOTE: fazer-ai/projects#1002. A 429's reset is waited exactly, with no margin of the client's: the
// limiter (`elysia-rate-limit`) rounds `RateLimit-Reset` up to the second, so a read at the instant it
// names is already past its window.
// NOTE: fazer-ai/projects#1002. The limiter's whole window, waited out by a 429 that named no reset.
const LIMITER_WINDOW_MS = 60_000;

// NOTE: `at` is the server's cutoff, the instant it counted the live admin keys, so the rows and the
// warning above them agree on which keys are live (Codex r2 and r3 on #996).
function isLive(key: OversightKey, at: number): boolean {
  if (key.revokedAt) return false;
  return !key.expiresAt || new Date(key.expiresAt).getTime() > at;
}

function ownerLabel(owner: OversightAgent["owner"]): string {
  if (!owner) return "-";
  return owner.name || owner.email || `@${owner.handle}`;
}

// The admin's oversight of every agent and key (fazer-ai/projects#80): who owns each agent, which
// keys it holds, with what scope and until when, and a revoke for any of them. It replaces the old
// admin Agents screen: an admin no longer creates agents or keys for anyone, only watches and
// revokes.
// NOTE: fazer-ai/projects#985. The agents are the organization's the page is in, read with its `admin`
// scope, which only its owners and admins hold: an instance operator who is a member there is told
// so, instead of a refusal with a retry that is refused again.
export function AdminAgentsOversight() {
  const role = useOrganizationRole();
  // NOTE: only a role read as member: an unknown one (a sign-in whose read is still on its way, or
  // failed) lets the server decide, whose 403 shows the same notice (Codex r2 on #996).
  if (role === "member") return <OversightNotForMember />;
  return <OversightList />;
}

// NOTE: `retry` when the refusal holds over a later read that failed for another reason (a 503): the
// rows stay hidden, and Retry asks again, which shows them only if the read succeeds (Codex r11 on
// #996).
function OversightNotForMember({
  retry,
}: {
  retry?: { onRetry: () => void; retrying: boolean; status: number | null };
}) {
  const { t } = useTranslation();
  return (
    <Card>
      <h2 className="font-semibold text-text-primary">
        {t("oversight.title", "Agents and keys")}
      </h2>
      <EmptyState
        icon={ShieldOff}
        title={t(
          "oversight.notAdminTitle",
          "Only the organization's owners and admins see its agents",
        )}
        description={t(
          "oversight.notAdminBody",
          "This section lists the agents and keys of the organization you are in now, where you are a member. Open the Admin from an organization you own or administer to see its own.",
        )}
        action={
          retry ? (
            <div className="flex flex-col items-center gap-2">
              <p role="alert" className="text-sm text-text-muted">
                {loadErrorMessage(
                  t,
                  retry.status,
                  t("agents.loadError", "Could not load the agents."),
                )}
              </p>
              <Button
                variant="secondary"
                loading={retry.retrying}
                onClick={retry.onRetry}
              >
                {t("common.retry", "Retry")}
              </Button>
            </div>
          ) : undefined
        }
      />
    </Card>
  );
}

function OversightList() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  // NOTE: live keys only by default: a revoked or expired key cannot do anything, and the list is
  // for spotting the credentials that can.
  const [liveOnly, setLiveOnly] = useState(true);
  const confirm = useModalController<ConfirmPayload>();

  // NOTE: fazer-ai/projects#985 (docs/pagination.md). A table paged by number, an agent a row with all
  // of its keys, the page fitting the screen. The live admin keys are the organization's, counted by
  // the server on every page.
  const sectionRef = useRef<HTMLDivElement>(null);
  const list = usePagedList<
    OversightAgent,
    {
      liveAdminKeys: number;
      at: number;
      nextAdminExpiry: number | null;
      sentAt: number;
    }
  >(
    async ({ page, pageSize }, signal) => {
      // NOTE: fazer-ai/projects#997. When the request left, on the client's monotonic clock: the server
      // counted at `liveAt`, after this, so a wait measured from here never ends past an expiry
      // however slow the answer was.
      const sentAt = performance.now();
      // NOTE: a body the treaty cannot parse throws before its status is read (a 503 or a 429 with an
      // empty JSON body as much as a 200), so it stays a failure that backs off: telling an unreadable
      // page from an unreadable refusal is left to fazer-ai/projects#1008 (Codex r5 on #1006).
      const { data, error, response } = await api.api.v1.admin.agents.get({
        query: { page, pageSize },
        fetch: { signal },
      });
      // NOTE: fazer-ai/projects#1002. A 429 keeps the reset its own answer named, so the expiry reread
      // waits that one, not the shared hold, whose fallback is a guess for an answer that named none:
      // then the limiter's whole window, counted from the same arrival (Codex r4 on #1006).
      if (error) {
        // NOTE: the limiter's 429 is no status the route declares, so the treaty does not type it.
        const status: number | null = error.status ?? null;
        if (status !== 429) throw new PageLoadError(status);
        const reset = rateLimitResetMs(response?.headers);
        throw new PageLoadError(status, {
          resetAt:
            answeredAt(response) + (reset === null ? LIMITER_WINDOW_MS : reset),
        });
      }
      // NOTE: an answer without the page's numbers (a replica of the release before, during a rolling
      // update or after a rollback) is a failure with a Retry, never a page the bar would read as NaN.
      // It came, so it is not the network: asking again on its own would read the same answer
      // (fazer-ai/projects#1002).
      // NOTE: a body that is no object (a proxy's HTML page read as text) is one too, checked before
      // `in`, which would throw on it (Codex r1 on #1006).
      if (
        !data ||
        typeof data !== "object" ||
        !("data" in data) ||
        typeof data.total !== "number" ||
        typeof data.page !== "number" ||
        typeof data.totalPages !== "number" ||
        typeof data.liveAdminKeys !== "number" ||
        typeof data.liveAt !== "string" ||
        Number.isNaN(Date.parse(data.liveAt)) ||
        !("nextAdminExpiry" in data)
      )
        throw new PageLoadError(null, { incompatible: true });
      return {
        items: data.data,
        total: data.total,
        page: data.page,
        totalPages: data.totalPages,
        // NOTE: the server's cutoff, the instant it counted the live admin keys, so each row's
        // liveness is read at the same one (Codex r3 on #996).
        meta: {
          liveAdminKeys: data.liveAdminKeys,
          at: Date.parse(data.liveAt),
          nextAdminExpiry:
            typeof data.nextAdminExpiry === "string"
              ? Date.parse(data.nextAdminExpiry)
              : null,
          sentAt,
        },
      };
    },
    [],
    {
      pageSize: ADMIN_AGENTS_SCREEN_PAGE_SIZE,
      fitTo: sectionRef,
      // NOTE: every key on screen makes each agent taller: the page is measured again (and only made
      // smaller) when the filter changes.
      refitOn: liveOnly ? "live" : "all",
    },
  );
  const agents = list.items;
  const load = list.reload;
  // NOTE: the live admin keys revoked here since the read on screen (`read` is that read's meta), which
  // the warning leaves out once confirmed, even when the reread after it fails (Codex r3 on #996).
  const metaRef = useRef(list.meta);
  metaRef.current = list.meta;
  const itemsRef = useRef(list.items);
  itemsRef.current = list.items;
  const [revokedHere, setRevokedHere] = useState<{
    read: unknown;
    ids: string[];
  }>({ read: null, ids: [] });

  const requestRevoke = (agent: OversightAgent, key: OversightKey) => {
    confirm.open({
      title: t("oversight.revokeTitle", "Revoke {{prefix}} of @{{handle}}?", {
        prefix: key.prefix,
        handle: agent.handle,
      }),
      message: t(
        "oversight.revokeMessage",
        "Anything using this key stops working immediately. The owner ({{owner}}) sees the revocation in the agent's history. This cannot be undone.",
        { owner: ownerLabel(agent.owner) },
      ),
      confirmLabel: t("apiKeys.revoke", "Revoke"),
      danger: true,
      onConfirm: async () => {
        let failed = false;
        let error: { value?: unknown } | null = null;
        try {
          ({ error } = await api.api.v1.admin["api-keys"]({
            keyId: key.id,
          }).delete());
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
        // NOTE: Codex r2 on #996. The confirmed revoke lands on the row at once, so a reread that fails
        // never leaves the key live with its Revoke; the warning is the server's, read again.
        const revokedAt = new Date();
        // NOTE: the read on screen when the revoke answered, rows and count alike, not the one of when
        // the dialog opened: a refit in between draws another read, which may already show the key
        // revoked by someone else, and the decrement belongs to that read (Codex r4 and r5 on #996).
        const read = metaRef.current;
        const shown = itemsRef.current
          .find((row) => row.id === agent.id)
          ?.apiKeys.find((other) => other.id === key.id);
        if (read && shown?.scopes.includes("admin") && isLive(shown, read.at))
          setRevokedHere((current) => {
            const ids = current.read === read ? current.ids : [];
            return ids.includes(key.id)
              ? current
              : { read, ids: [...ids, key.id] };
          });
        list.setItems((items) =>
          items.map((row) =>
            row.id === agent.id
              ? {
                  ...row,
                  apiKeys: row.apiKeys.map((other) =>
                    other.id === key.id ? { ...other, revokedAt } : other,
                  ),
                }
              : row,
          ),
        );
        await load();
      },
    });
  };

  const readAt = list.meta?.at ?? Date.now();
  // NOTE: Codex r7 and r8 on #996. Liveness is read at the server's cutoff, so a key that expires after
  // it would stay live forever: the page is read again when the first one does, a key on screen or an
  // admin key the warning counts on another page (`nextAdminExpiry`), and the rows and the warning
  // move together (the timer is armed below, once the refusal is known).
  const nextExpiry = agents
    .flatMap((agent) => agent.apiKeys)
    .filter((key) => key.expiresAt && isLive(key, readAt))
    .map((key) => new Date(key.expiresAt as Date).getTime())
    .reduce(
      (first, at) => Math.min(first, at),
      list.meta?.nextAdminExpiry ?? Number.POSITIVE_INFINITY,
    );
  const rows = agents.map((agent) => ({
    agent,
    keys: liveOnly
      ? agent.apiKeys.filter((key) => isLive(key, readAt))
      : agent.apiKeys,
  }));
  // NOTE: a revoke confirmed after the read, with its reread failed, already left the count (Codex r3
  // on #996); the next read answers it anew.
  const revokedSinceRead =
    revokedHere.read === list.meta ? revokedHere.ids.length : 0;
  const adminKeyCount = Math.max(
    0,
    (list.meta?.liveAdminKeys ?? 0) - revokedSinceRead,
  );

  // NOTE: the role changed since the page loaded (or was never known): the server's refusal says the
  // same as the role would have, whatever page was on screen before it (a change of page that fails
  // keeps the rows it had), and the session is read again so the section link follows.
  // NOTE: the refusal holds until a read of the list succeeds (a new `meta`): a later read that fails
  // otherwise (a 503 from the expiry timer) would bring back the rows the 403 hid (Codex r10 on #996).
  const refusedNow = list.error?.status === 403;
  const [refusedOver, setRefusedOver] = useState<{
    meta: typeof list.meta;
  } | null>(null);
  // NOTE: a refusal before any read succeeded has no meta either, and is held all the same (Codex
  // r25 on #996).
  if (refusedNow && (refusedOver === null || refusedOver.meta !== list.meta))
    setRefusedOver({ meta: list.meta });
  const refused =
    refusedNow || (refusedOver !== null && refusedOver.meta === list.meta);
  // NOTE: the session is read again on a refusal, so the section link follows, and the list is asked
  // once more when that read completes: promoted between the 403 and it, the list answers, with the
  // rows hidden until it does; still refused, the notice stays (Codex r21 and r22 on #996). Once per
  // refusal, whatever the role read says, since a role read the same may still have changed on the
  // server.
  // A role read later that changes to owner or admin while the refusal holds asks again too (Codex r23).
  // NOTE: the continuation is dropped once the section leaves or the refusal ends, so no request
  // starts with nobody to show it (Codex r23).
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
  // NOTE: fazer-ai/projects#997. The time left at the cutoff, less what already passed since the request
  // left (`sentAt`), so neither a slow answer nor an effect armed again later (a revoke that took the
  // first expiry away) waits the whole interval anew. A reread for an expiry already due that fails
  // for a passing reason (a 503, the network) is armed again with a bounded backoff, never under a
  // refusal (a 403 confirmed is not repeated).
  const sentAt = list.meta?.sentAt;
  const listError = list.error;
  const expiryRetriesRef = useRef({ read: list.meta, count: 0 });
  // NOTE: a 429 anywhere in the app holds every background read of this person until the limiter's
  // reset (`useLiveHold`, read from the answer's headers): the expiry read waits it out when it fires,
  // instead of asking inside it (Codex r1 and r2 on #1001).
  const heldMs = useLiveHold();
  // NOTE: a read already on its way (a Retry, a change of page, the reload after a revoke) answers for
  // the expiry too: the timer does not abort it with a reload of its own; its success brings a new
  // expiry and its failure arms the backoff again (Codex r6 and r7 on #1001).
  const reloadIfIdle = list.reloadIfIdle;
  useEffect(() => {
    if (!Number.isFinite(nextExpiry) || sentAt === undefined) return;
    const left = nextExpiry - readAt + 1000 - (performance.now() - sentAt);
    let wait = left;
    // NOTE: fazer-ai/projects#1002. An answer that is not the page reads the same however often it is
    // asked for: only the Retry asks again.
    if (listError?.incompatible) return;
    // NOTE: a 429 on any read of the list (a change of page included) holds the expiry read too, until
    // the earliest the limiter lets it ask, never before (Codex r4 on #1006).
    const notBefore =
      listError?.status === 429 && listError.resetAt !== undefined
        ? listError.resetAt - performance.now()
        : Number.NEGATIVE_INFINITY;
    if (left <= 0 && listError) {
      if (refused) return;
      const retries = expiryRetriesRef.current;
      const count = retries.read === metaRef.current ? retries.count : 0;
      expiryRetriesRef.current = { read: metaRef.current, count: count + 1 };
      // NOTE: a 429 waits the reset its own answer named (Codex r3 on #1001), even one already past,
      // or the limiter's whole window, a minute, when it named none (fazer-ai/projects#1002): the
      // shared hold cannot tell a named reset from its fallback. Anything else backs off.
      wait =
        listError.status === 429
          ? listError.resetAt !== undefined
            ? Math.max(0, notBefore)
            : LIMITER_WINDOW_MS
          : Math.min(EXPIRY_RETRY_BASE_MS * 2 ** count, EXPIRY_RETRY_MAX_MS);
    } else wait = Math.max(left, notBefore);
    let timer: ReturnType<typeof setTimeout>;
    const arm = (ms: number) => {
      timer = setTimeout(
        () => {
          const held = heldMs();
          if (held > 0) arm(held);
          else void reloadIfIdle();
        },
        Math.max(0, Math.min(ms, 2 ** 31 - 1)),
      );
    };
    arm(wait);
    return () => clearTimeout(timer);
  }, [nextExpiry, readAt, sentAt, refused, listError, reloadIfIdle, heldMs]);
  // NOTE: fazer-ai/projects#997. A refusal hides the list and the confirmation drawn with it: a pending
  // one is closed, or a read that succeeds before its request settles would draw it again, without its
  // busy state, offering Confirm a second time.
  const closeConfirm = confirm.close;
  useEffect(() => {
    if (refused) closeConfirm();
  }, [refused, closeConfirm]);
  const role = useOrganizationRole();
  const roleSeenRef = useRef(role);
  useEffect(() => {
    const before = roleSeenRef.current;
    roleSeenRef.current = role;
    if (refused && role !== before && (role === "owner" || role === "admin"))
      void retryList();
  }, [refused, role, retryList]);
  if (refused)
    return (
      <OversightNotForMember
        retry={
          !refusedNow && list.error !== null
            ? {
                onRetry: () => void list.retry(),
                retrying: list.fetching,
                status: list.error?.status ?? null,
              }
            : undefined
        }
      />
    );

  return (
    <Card ref={sectionRef} className="@container/oversight">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="font-semibold text-text-primary">
            {t("oversight.title", "Agents and keys")}
          </h2>
          <p className="mt-1 text-sm text-text-muted">
            {t(
              "oversight.subtitle",
              "Every agent of every person, with its owner and its keys. People manage their own agents in Settings; here you can revoke any key.",
            )}
          </p>
        </div>
        <SwitchField
          checked={liveOnly}
          onCheckedChange={setLiveOnly}
          label={t("oversight.liveOnly", "Active keys only")}
        />
      </div>
      {adminKeyCount > 0 && (
        <p className="mb-3 w-fit rounded-md bg-warning-soft px-2 py-1 text-sm text-warning">
          {t("oversight.adminKeys", "{{count}} active admin key", {
            count: adminKeyCount,
          })}
        </p>
      )}
      {/* NOTE: the bar at the top of the list, always in this place (docs/pagination.md). */}
      <PagedListBar
        list={list}
        label={t("oversight.pages", "Pages of agents")}
        noun={(count) => t("oversight.noun", "agents", { count })}
        className="mb-2"
      />
      <PagedListBoundary
        list={list}
        measureKey={liveOnly ? "live" : "all"}
        errorLabel={t("agents.loadError", "Could not load the agents.")}
        skeleton={
          <div className="space-y-3 py-2">
            {ROW_SKELETON_KEYS.map((key) => (
              <Skeleton key={key} className="h-11 w-full" />
            ))}
          </div>
        }
        empty={
          <EmptyState icon={Bot} title={t("agents.empty", "No agents yet")} />
        }
      >
        {/* NOTE: a phone gets one card per agent, since seven columns behind a sideways scroll hid
            exactly what this list is for (scope and expiry). The table starts where the card holds
            its 880 px (55rem), by the card's own width and not the viewport's: beside the Admin's
            section column a 1366 px window leaves the card about 770 px (fazer-ai/projects#703,
            Codex r4 on #986), and the table would scroll there with its Revoke out of sight. */}
        {/* NOTE: the room between two agents is inside each row (its bottom padding), so the page's fit
            measures it with the row (fazer-ai/projects#985). */}
        <ul className="flex flex-col @min-[55rem]/oversight:hidden">
          {rows.map(({ agent, keys }) => (
            <li
              key={agent.id}
              data-page-row
              className="flex flex-col gap-2 border-t border-border pt-3 pb-4 first:border-t-0 first:pt-0"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="min-w-0 truncate font-medium text-text-primary">
                  {agent.name || `@${agent.handle}`}
                </span>
                {agent.isDefault && (
                  <Badge variant="primary">
                    {t("agents.default", "Default")}
                  </Badge>
                )}
                {agent.deactivatedAt && (
                  <Badge variant="secondary">
                    {t("agents.inactive", "Deactivated")}
                  </Badge>
                )}
              </div>
              <p className="flex flex-wrap items-center gap-x-1 gap-y-1 text-xs text-text-muted">
                <code className="font-mono">{`@${agent.handle}`}</code>
                {" · "}
                {/* NOTE: a name with no space wraps inside the card instead of pushing it wider
                    (Codex r6 on #986). */}
                <span className="min-w-0 wrap-anywhere">
                  {t("oversight.ownedBy", "owner: {{owner}}", {
                    owner: ownerLabel(agent.owner),
                  })}
                </span>
                {/* NOTE: the list now also serves a laptop beside the Admin's section column (#703),
                    so it carries what the table does: the owner's role and each key's last use
                    (Codex r5 on #986). */}
                {agent.owner?.role === "ADMIN" && (
                  <Badge variant="info">
                    {t("oversight.ownerAdmin", "Admin")}
                  </Badge>
                )}
              </p>
              {keys.length === 0 ? (
                <EmptyState
                  inline
                  icon={KeyRound}
                  title={
                    liveOnly
                      ? t("oversight.noLiveKeys", "No active keys")
                      : t("agents.noKeysTitle", "No keys yet")
                  }
                />
              ) : (
                <ul className="flex flex-col gap-2">
                  {keys.map((key) => {
                    const live = isLive(key, readAt);
                    return (
                      <li
                        key={key.id}
                        className={cn(
                          "flex flex-col gap-1.5 rounded-md bg-bg-tertiary px-3 py-2",
                          {
                            "bg-warning-soft/40":
                              key.scopes.includes("admin") && live,
                          },
                        )}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm text-text-primary">
                              {key.name}
                            </p>
                            <code className="font-mono text-xs text-text-muted">
                              {key.prefix}
                            </code>
                          </div>
                          {!key.revokedAt && (
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => requestRevoke(agent, key)}
                              aria-label={t(
                                "oversight.revokeNamed",
                                "Revoke {{prefix}} of @{{handle}}",
                                { prefix: key.prefix, handle: agent.handle },
                              )}
                            >
                              {t("apiKeys.revoke", "Revoke")}
                            </Button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          {key.scopes.map((scope) => (
                            <Badge
                              key={scope}
                              variant={
                                scope === "admin" ? "warning" : undefined
                              }
                            >
                              {scope}
                            </Badge>
                          ))}
                          {key.instanceOperator && (
                            <Badge variant="warning">
                              {t("apiKeys.instanceOperatorBadge", "operator")}
                            </Badge>
                          )}
                          {!live && (
                            <Badge
                              variant={key.revokedAt ? "error" : "warning"}
                            >
                              {key.revokedAt
                                ? t("apiKeys.revoked", "Revoked")
                                : t("apiKeys.expired", "Expired")}
                            </Badge>
                          )}
                        </div>
                        <div className="flex min-w-0 gap-1 text-xs text-text-secondary">
                          <span className="shrink-0 text-text-muted">
                            {t("apiKeys.expiresAt", "Expiration")}
                          </span>
                          <TimeCell
                            value={key.expiresAt}
                            empty={t("apiKeys.noExpiry", "Does not expire")}
                          />
                        </div>
                        <div className="flex min-w-0 gap-1 text-xs text-text-secondary">
                          <span className="shrink-0 text-text-muted">
                            {t("apiKeys.lastUsedAt", "Last used")}
                          </span>
                          <TimeCell
                            value={key.lastUsedAt}
                            empty={t("apiKeys.neverUsed", "Never")}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          ))}
          <PageFillerRows
            as="li"
            className="border-t"
            fields={<FillerDash />}
          />
        </ul>
        <div className="relative hidden @min-[55rem]/oversight:block">
          <table className="w-full table-fixed text-sm">
            <thead>
              <tr className="border-b border-border text-left">
                <th className="w-[20%] px-2 py-3 font-medium text-text-secondary">
                  {t("oversight.agent", "Agent")}
                </th>
                <th className="w-[17%] px-2 py-3 font-medium text-text-secondary">
                  {t("oversight.owner", "Owner")}
                </th>
                <th className="w-[17%] px-2 py-3 font-medium text-text-secondary">
                  {t("oversight.key", "Key")}
                </th>
                <th className="w-[12%] px-2 py-3 font-medium text-text-secondary">
                  {t("apiKeys.scopes", "Scopes")}
                </th>
                <th className="w-[12%] px-2 py-3 font-medium text-text-secondary">
                  {t("apiKeys.expiresAt", "Expiration")}
                </th>
                <th className="w-[11%] px-2 py-3 font-medium text-text-secondary">
                  {t("apiKeys.lastUsedAt", "Last used")}
                </th>
                <th className="w-[11%] px-2 py-3">
                  <span className="sr-only">
                    {t("admin.actions", "Actions")}
                  </span>
                </th>
              </tr>
            </thead>
            {/* NOTE: one body per agent, the page's row (`data-page-row`) with all of its keys, so the
                page fits the screen by agents, as it pages. */}
            {rows.map(({ agent, keys }) => {
              const agentCell = (
                <td className="px-2 py-3 align-top" rowSpan={keys.length || 1}>
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="truncate text-text-primary">
                      {agent.name || `@${agent.handle}`}
                    </span>
                    <code className="truncate font-mono text-xs text-text-muted">
                      {`@${agent.handle}`}
                    </code>
                    <div className="flex flex-wrap gap-1">
                      {agent.isDefault && (
                        <Badge variant="primary">
                          {t("agents.default", "Default")}
                        </Badge>
                      )}
                      {agent.deactivatedAt && (
                        <Badge variant="secondary">
                          {t("agents.inactive", "Deactivated")}
                        </Badge>
                      )}
                    </div>
                  </div>
                </td>
              );
              const ownerCell = (
                <td
                  className="px-2 py-3 align-top text-text-secondary"
                  rowSpan={keys.length || 1}
                >
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="truncate">{ownerLabel(agent.owner)}</span>
                    {agent.owner?.role === "ADMIN" && (
                      <Badge variant="info" className="w-fit">
                        {t("oversight.ownerAdmin", "Admin")}
                      </Badge>
                    )}
                  </div>
                </td>
              );
              if (keys.length === 0) {
                return (
                  <tbody key={agent.id} data-page-row>
                    <tr className="border-b border-border/50">
                      {agentCell}
                      {ownerCell}
                      <td
                        colSpan={5}
                        className="px-2 py-3 align-top text-text-muted"
                      >
                        {/* NOTE: fazer-ai/projects#1343. The narrow variant, in the row's own cell. */}
                        <EmptyState
                          inline
                          icon={KeyRound}
                          // NOTE: lifted by what the circle adds above the title's line, so the
                          // title stays on the line of the row's other cells.
                          className="-mt-[calc((--spacing(7)-1lh)/2)]"
                          title={
                            liveOnly
                              ? t("oversight.noLiveKeys", "No active keys")
                              : t("agents.noKeysTitle", "No keys yet")
                          }
                        />
                      </td>
                    </tr>
                  </tbody>
                );
              }
              return (
                <tbody key={agent.id} data-page-row>
                  {keys.map((key, index) => {
                    const live = isLive(key, readAt);
                    const isAdmin = key.scopes.includes("admin");
                    return (
                      <tr
                        key={key.id}
                        className={cn("border-b border-border/50", {
                          "bg-warning-soft/40": isAdmin && live,
                        })}
                      >
                        {index === 0 && agentCell}
                        {index === 0 && ownerCell}
                        <td className="px-2 py-3 align-top">
                          <div className="flex min-w-0 flex-col gap-1">
                            <span className="truncate text-text-primary">
                              {key.name}
                            </span>
                            <code className="truncate font-mono text-xs text-text-muted">
                              {key.prefix}
                            </code>
                            {!live && (
                              <Badge
                                variant={key.revokedAt ? "error" : "warning"}
                                className="w-fit"
                              >
                                {key.revokedAt
                                  ? t("apiKeys.revoked", "Revoked")
                                  : t("apiKeys.expired", "Expired")}
                              </Badge>
                            )}
                          </div>
                        </td>
                        <td className="px-2 py-3 align-top">
                          <div className="flex flex-wrap gap-1">
                            {key.scopes.map((scope) => (
                              <Badge
                                key={scope}
                                variant={
                                  scope === "admin" ? "warning" : undefined
                                }
                              >
                                {scope}
                              </Badge>
                            ))}
                            {key.instanceOperator && (
                              <Badge variant="warning">
                                {t("apiKeys.instanceOperatorBadge", "operator")}
                              </Badge>
                            )}
                          </div>
                        </td>
                        <td className="px-2 py-3 align-top text-text-secondary">
                          <TimeCell
                            value={key.expiresAt}
                            empty={t("apiKeys.noExpiry", "Does not expire")}
                          />
                        </td>
                        <td className="px-2 py-3 align-top text-text-secondary">
                          <TimeCell
                            value={key.lastUsedAt}
                            empty={t("apiKeys.neverUsed", "Never")}
                          />
                        </td>
                        <td className="px-2 py-3 text-right align-top">
                          {!key.revokedAt && (
                            <Button
                              variant="danger"
                              size="sm"
                              onClick={() => requestRevoke(agent, key)}
                              aria-label={t(
                                "oversight.revokeNamed",
                                "Revoke {{prefix}} of @{{handle}}",
                                { prefix: key.prefix, handle: agent.handle },
                              )}
                            >
                              {t("apiKeys.revoke", "Revoke")}
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              );
            })}
            <tbody>
              <PageFillerRows as="tr" columns={7} />
            </tbody>
          </table>
        </div>
      </PagedListBoundary>
      <ConfirmDialog modal={confirm} />
    </Card>
  );
}
