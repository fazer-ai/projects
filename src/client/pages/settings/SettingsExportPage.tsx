import { Building2, Download, UserRound } from "lucide-react";
import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useSearchParams } from "react-router";
import {
  Badge,
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  SegmentedControl,
  Skeleton,
  SwitchField,
  useModalController,
  useToast,
} from "@/client/components";
import { EmptyState } from "@/client/components/EmptyState";
import {
  FillerDash,
  PagedListBar,
  PagedRows,
  PageFillerRows,
} from "@/client/components/PagedListBoundary";
import { PersonCard } from "@/client/components/people/PersonCard";
import { useAuth } from "@/client/contexts/AuthContext";
import { useLiveHold, useLiveSignal } from "@/client/contexts/TasksLiveContext";
import {
  type PagedList,
  PageLoadError,
  usePagedList,
} from "@/client/hooks/usePagedList";
import { api } from "@/client/lib/api";
import { withOrganizationParam } from "@/client/lib/pageOrganization";
import {
  apiErrorMessage,
  formatDateTime,
  loadErrorMessage,
} from "@/client/lib/utils";
import { formatBytes } from "@/shared/bytes";
import { PERSONAL_EXPORT_SCOPE_PARAM } from "@/shared/deepLinks";
import { EXPORTS_SCREEN_PAGE_SIZE } from "@/shared/page-limits";
import { ImportSection } from "./ImportSection";
import { PersonalExportRequest } from "./PersonalExportRequest";
import { SettingsRow, SettingsSection } from "./SettingsSection";

// NOTE: fazer-ai/projects#677 (docs/portability.md 10.1). Settings → Export and import, for every
// member: an owner or admin exports the organization (its shared projects, never anyone's Pessoal),
// and everyone exports their own Pessoal. Each export is built by a job; the list follows its state
// live (`exports.changed` on the person's socket, and a slow poll while one runs, since the job may
// run on another replica) and offers the download while it lasts. The download goes through the app's
// route, which checks the caller again; the file is never linked from here or from the e-mail.

type ListAnswer = Awaited<ReturnType<typeof api.api.v1.exports.get>>["data"];
type ExportItem = Extract<
  NonNullable<ListAnswer>,
  { data: unknown }
>["data"][number];
type Scope = ExportItem["scope"];
type ListMeta = { storage: "bucket" | "dir"; mail: boolean | null };

const POLL_MS = 5000;
// NOTE: An idle list is read again now and then while the tab is visible: an export someone else
// started (another admin, or the person through MCP on another replica) sends no signal to this tab.
const IDLE_POLL_MS = 60_000;
const SKELETON_KEYS = ["export-0", "export-1"];

// t('exports.status.PENDING', 'Queued')
// t('exports.status.RUNNING', 'Preparing')
// t('exports.status.READY', 'Ready')
// t('exports.status.FAILED', 'Failed')
// t('exports.status.EXPIRED', 'Expired')
// t('exports.status.CANCELED', 'Canceled')
const STATUS_KEYS: Record<ExportItem["status"], string> = {
  PENDING: "exports.status.PENDING",
  RUNNING: "exports.status.RUNNING",
  READY: "exports.status.READY",
  FAILED: "exports.status.FAILED",
  EXPIRED: "exports.status.EXPIRED",
  CANCELED: "exports.status.CANCELED",
};

const STATUS_TONES: Record<
  ExportItem["status"],
  "info" | "success" | "error" | "secondary"
> = {
  PENDING: "info",
  RUNNING: "info",
  READY: "success",
  FAILED: "error",
  EXPIRED: "secondary",
  CANCELED: "secondary",
};

// t('exports.errors.requester_not_admin', 'The person who requested this export lost their owner or admin role in this organization.')
// t('exports.errors.requester_not_member', 'The person who requested this export has left the organization.')
// t('exports.errors.credential_revoked', 'The key or app used for this request was revoked, expired, or no longer has the scope the export needs.')
// t('exports.errors.build_failed', 'We couldn\'t create the zip. Request the export again.')
const ERROR_KEYS: Record<string, string> = {
  requester_not_admin: "exports.errors.requester_not_admin",
  requester_not_member: "exports.errors.requester_not_member",
  credential_revoked: "exports.errors.credential_revoked",
  build_failed: "exports.errors.build_failed",
};

export function SettingsExportPage() {
  const { organizationRole } = useAuth();
  const canExportOrganization =
    organizationRole === "owner" || organizationRole === "admin";
  const confirm = useModalController<ConfirmPayload>();

  // NOTE: fazer-ai/projects#957 (docs/pagination.md). The history is one table paged by number, newest
  // first, with the expired exports left out: they offer nothing to download, and the list keeps to
  // what still does (#905: an export the ready e-mail points at is reachable however many came after
  // it). A member asks for their Pessoal only, an owner or admin for both scopes.
  const fetchPage = async (
    { page, pageSize }: { page: number; pageSize: number },
    signal: AbortSignal,
  ) => {
    const { data, error } = await api.api.v1.exports.get({
      query: {
        ...(canExportOrganization ? {} : { scope: "personal" as const }),
        expired: false,
        page,
        pageSize,
      },
      fetch: { signal },
    });
    if (!data || !("data" in data))
      throw new PageLoadError(error?.status ?? null);
    return {
      items: data.data,
      total: data.total ?? data.data.length,
      page: data.page ?? 1,
      totalPages: data.totalPages ?? 1,
      meta: { storage: data.storage, mail: data.mail },
    };
  };
  // NOTE: the section fits its page on screen when scrolled to its top (`useFitPageSize`).
  const sectionRef = useRef<HTMLElement>(null);
  // NOTE: the scope chosen lives here, so the page refits when its warning shows above the rows.
  // fazer-ai/projects#979: the link of a request to export one's Pessoal (the notification and the
  // e-mail) opens here with `?scope=personal`, "Meu Pessoal" already chosen, one click from asking.
  const [params, setParams] = useSearchParams();
  const linked = params.get(PERSONAL_EXPORT_SCOPE_PARAM);
  const [chosen, setChosen] = useState<Scope>(
    linked === "personal" ? "personal" : "organization",
  );
  useEffect(() => {
    if (linked === "personal") setChosen("personal");
  }, [linked]);
  // NOTE: choosing by hand drops the link's parameter, so opening the link again (the bell, while on
  // this page) changes the address and chooses Meu Pessoal again.
  const choose = (next: Scope) => {
    setChosen(next);
    if (params.has(PERSONAL_EXPORT_SCOPE_PARAM))
      setParams(
        (current) => {
          const without = new URLSearchParams(current);
          without.delete(PERSONAL_EXPORT_SCOPE_PARAM);
          return without;
        },
        { replace: true },
      );
  };
  const list = usePagedList<ExportItem, ListMeta>(
    fetchPage,
    [canExportOrganization],
    {
      pageSize: EXPORTS_SCREEN_PAGE_SIZE,
      fitTo: sectionRef,
      refitOn: canExportOrganization ? chosen : "",
    },
  );
  const reloadRef = useRef(list.reload);
  reloadRef.current = list.reload;
  const load = useCallback(() => reloadRef.current(), []);

  useLiveSignal((signal) => {
    if (signal.type === "exports.changed" || signal.type === "open")
      void load();
  });

  const items = list.items;
  const running = items.some(
    (item) => item.status === "PENDING" || item.status === "RUNNING",
  );
  const loadRef = useRef(load);
  loadRef.current = load;
  // NOTE: The next poll is armed only once the last read settled, so a slow list never has a newer
  // poll discard the answer of the one before it forever.
  // NOTE: A 429 holds every read of this person (the browser's limit is shared): the poll waits it
  // out instead of asking again every five seconds.
  const heldMs = useLiveHold();
  useEffect(() => {
    const every = running ? POLL_MS : IDLE_POLL_MS;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const held = heldMs();
      if (held > 0) {
        if (!stopped) timer = setTimeout(() => void poll(), held + 500);
        return;
      }
      if (running || document.visibilityState === "visible")
        await loadRef.current();
      if (!stopped) timer = setTimeout(() => void poll(), every);
    };
    timer = setTimeout(() => void poll(), every);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [running, heldMs]);

  // NOTE: The sweep sends no signal when a ready export expires, so the page reads the list again at
  // the nearest expiry it shows, and the expired export leaves the list with it.
  const nextExpiry = items.reduce<number | null>((soonest, item) => {
    if (!item.downloadUrl || !item.expiresAt) return soonest;
    const at = Date.parse(item.expiresAt);
    return soonest === null || at < soonest ? at : soonest;
  }, null);
  useEffect(() => {
    if (nextExpiry === null) return;
    // NOTE: setTimeout keeps at most about 24.8 days; an export lives seven.
    const timer = setTimeout(
      () => void loadRef.current(),
      Math.max(0, nextExpiry - Date.now()) + 1000,
    );
    return () => clearTimeout(timer);
  }, [nextExpiry]);

  // NOTE: `mail` is unknown (null) until the list answers, and an unknown one promises no e-mail (Codex
  // r2 on #971).
  const { storage, mail }: ListMeta = list.meta ?? {
    storage: "bucket",
    mail: null,
  };

  // NOTE: the import is its own list, outside the exports' section, so an export list that fails to
  // load never hides a run to review, resume or undo (Codex r4 on #978).
  return (
    <div className="flex flex-col gap-8">
      {/* NOTE: one section, one button and one history (fazer-ai/projects#976): an owner or admin
          chooses the organization or their own Pessoal, a member exports only their Pessoal. */}
      <ExportSection
        canExportOrganization={canExportOrganization}
        chosen={chosen}
        onChoose={choose}
        list={list}
        sectionRef={sectionRef}
        storage={storage}
        mail={mail}
        onReload={load}
        confirm={confirm}
      />
      <ConfirmDialog modal={confirm} />
      <ImportSection filesOff={list.meta !== null && storage === "dir"} />
    </div>
  );
}

function ExportSection({
  canExportOrganization,
  chosen,
  onChoose,
  list,
  sectionRef,
  storage,
  mail,
  onReload,
  confirm,
}: {
  canExportOrganization: boolean;
  chosen: Scope;
  onChoose: (scope: Scope) => void;
  list: PagedList<ExportItem, ListMeta>;
  sectionRef: RefObject<HTMLElement | null>;
  storage: "bucket" | "dir";
  mail: boolean | null;
  onReload: () => Promise<void>;
  confirm: ReturnType<typeof useModalController<ConfirmPayload>>;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const { user } = useAuth();
  const [includeAttachments, setIncludeAttachments] = useState(true);
  const [asking, setAsking] = useState(false);
  // NOTE: a member has no choice: only their own Pessoal.
  const scope: Scope = canExportOrganization ? chosen : "personal";
  const scopeLabelId = useId();
  // NOTE: a member sees only the Pessoal's exports, even ones of the organization fetched while they
  // were an admin, until the next read (Codex r21 on #978).
  const items = list.items.filter(
    (item) => canExportOrganization || item.scope === "personal",
  );
  // NOTE: a read failed while a page was on screen: its rows stay, stale, and the section says so.
  const refreshFailed =
    list.error !== null && list.loaded && list.items.length > 0;
  // NOTE: One unfinished export per person who asked (3.1): another admin's running export of the
  // organization does not stop this person from asking for their own.
  const busy = items.some(
    (item) =>
      item.scope === scope &&
      (item.status === "PENDING" || item.status === "RUNNING") &&
      item.requestedBy?.id === String(user?.id),
  );
  // NOTE: until the history was read once, a running export of this person is unknown, and asking
  // again would answer that one as if a new export had started (Codex r28 on #971).
  const blocked = !!busy || !list.loaded;

  const ask = async () => {
    setAsking(true);
    try {
      const { data, error } = await api.api.v1.exports.post({
        scope,
        includeAttachments,
      });
      if (!data || error) {
        showToast(
          apiErrorMessage(
            t,
            error,
            t("exports.askFailed", "Could not request the export."),
          ),
          "error",
        );
        return;
      }
      showToast(
        mail
          ? t(
              "exports.asked",
              "Export requested. We'll email you when the zip is ready.",
            )
          : t(
              "exports.askedNoMail",
              "Export requested. It shows up in the list below when the zip is ready.",
            ),
        "success",
      );
      // NOTE: the new export is the newest, at the top of the first page, wherever the person was
      // paging (Codex r29 on #971).
      await list.goTo(1);
    } catch {
      showToast(
        t("exports.askFailed", "Could not request the export."),
        "error",
      );
    } finally {
      setAsking(false);
    }
  };

  const cancel = (item: ExportItem) => {
    confirm.open({
      title: t("exports.cancelTitle", "Cancel the export?"),
      message: t(
        "exports.cancelMessage",
        "We'll stop preparing the zip. You can request another export later.",
      ),
      confirmLabel: t("exports.cancel", "Cancel export"),
      danger: true,
      cancelLabel: t("common.goBack", "Go back"),
      onConfirm: async () => {
        const { error } = await api.api.v1
          .exports({ id: item.id })
          .delete()
          .catch((transport: unknown) => {
            showToast(
              t("exports.cancelFailed", "The export could not be canceled."),
              "error",
            );
            throw transport;
          });
        if (error && error.status !== 409) {
          showToast(
            apiErrorMessage(
              t,
              error,
              t("exports.cancelFailed", "The export could not be canceled."),
            ),
            "error",
          );
          throw new Error("cancel failed");
        }
        await onReload();
      },
    });
  };

  const errorText = (error: string | null) => {
    if (!error) return null;
    const code = error.split(":")[0] ?? "";
    const key = ERROR_KEYS[code];
    // biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above ERROR_KEYS
    return key ? t(key) : t("exports.errors.build_failed");
  };

  return (
    <SettingsSection
      ref={sectionRef}
      title={t("exports.title", "Export")}
      description={
        canExportOrganization
          ? t(
              "exports.descriptionAdmin",
              "Export all shared projects in the organization, including private ones, with tasks, comments, task links, recurrences, and shared saved views. You can also export your Pessoal in this organization with its tasks, comments, and your saved views, and choose whether to include attachments in each export.",
            )
          : t(
              "exports.descriptionMember",
              "Export your Pessoal in this organization with its tasks, comments, your saved views, and any attachments you choose to include. Only you can see and download this zip.",
            )
      }
      footer={
        <>
          <SwitchField
            checked={includeAttachments}
            onCheckedChange={setIncludeAttachments}
            label={t("exports.includeAttachments", "Include attachments")}
            disabled={asking || blocked}
          />
          <Button
            onClick={() => void ask()}
            loading={asking}
            disabled={blocked}
          >
            {t("exports.ask", "Request export")}
          </Button>
        </>
      }
    >
      {canExportOrganization && (
        <div className="flex flex-col gap-2 px-4 py-3.5">
          <span
            id={scopeLabelId}
            className="text-sm font-medium text-text-primary"
          >
            {t("exports.scopeLabel", "What to export")}
          </span>
          <SegmentedControl<Scope>
            aria-labelledby={scopeLabelId}
            value={chosen}
            onChange={onChoose}
            options={[
              {
                value: "organization",
                label: t("exports.scope.organization", "Organization"),
                icon: Building2,
              },
              {
                value: "personal",
                label: t("exports.scope.personal", "My Pessoal"),
                icon: UserRound,
              },
            ]}
          />
          {chosen === "organization" && (
            <p role="note" className="text-sm text-warning">
              {t(
                "exports.organizationWarning",
                "The organization zip leaves out everyone’s Pessoal. Each person can only export their own Pessoal.",
              )}
            </p>
          )}
          {chosen === "organization" && (
            // NOTE: the list's identity changes only with a new read: the request's count is read
            // again with it.
            <PersonalExportRequest confirm={confirm} refreshKey={list.items} />
          )}
        </div>
      )}
      {storage === "dir" && (
        <p className="px-4 py-3.5 text-sm text-text-muted">
          {t(
            "exports.localStorage",
            "Export files are stored on this server's disk. If it restarts without a storage volume, you'll need to request any completed exports again.",
          )}
        </p>
      )}
      {refreshFailed && (
        <div role="alert" className="flex items-center gap-3 px-4 py-3.5">
          <p className="text-sm text-text-secondary">
            {loadErrorMessage(
              t,
              list.error?.status,
              t("exports.loadError", "The export list could not be loaded."),
            )}
          </p>
          {/* NOTE: repeats the read that failed, a change of page included (Codex r5 on #971). */}
          <Button
            variant="ghost"
            loading={list.fetching}
            onClick={() => void list.retry()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      )}
      {list.loading ? (
        <div className="flex flex-col gap-2 px-4 py-3.5" role="status">
          <span className="sr-only">{t("common.loading", "Loading...")}</span>
          {SKELETON_KEYS.map((key) => (
            <Skeleton key={key} className="h-12 w-full" />
          ))}
        </div>
      ) : list.error && !refreshFailed ? (
        <div role="alert" className="flex items-center gap-3 px-4 py-3.5">
          <p className="text-sm text-text-secondary">
            {loadErrorMessage(
              t,
              list.error.status,
              t("exports.loadError", "The export list could not be loaded."),
            )}
          </p>
          <Button
            variant="ghost"
            loading={list.fetching}
            onClick={() => void list.retry()}
          >
            {t("common.retry", "Retry")}
          </Button>
        </div>
      ) : items.length === 0 ? (
        <>
          <EmptyState
            compact
            icon={Download}
            title={t("exports.empty", "No exports to show")}
          />
          {/* NOTE: also here, so someone following the ready e-mail of an export that expired learns why
              it is gone (Codex r28 on #971). */}
          <RetentionNotice />
        </>
      ) : (
        <>
          {/* NOTE: the bar at the top of the list, always in this place (docs/pagination.md). */}
          <div className="px-4 py-2.5">
            <PagedListBar
              list={list}
              reportFailure={false}
              label={t("exports.pages", "Pages of exports")}
              noun={(count) => t("exports.noun", "exports", { count })}
            />
          </div>
          <PagedRows list={list} className="divide-y divide-border">
            {items.map((listed) => {
              // NOTE: Past its expiry an export reads as expired even before the hourly sweep marks it. The
              // server's answer decides (no `downloadUrl`), so a browser clock ahead of it never hides a
              // download the server still allows.
              const item: ExportItem =
                listed.status === "READY" &&
                !listed.downloadUrl &&
                listed.expiresAt &&
                Date.parse(listed.expiresAt) <= Date.now()
                  ? { ...listed, status: "EXPIRED", downloadUrl: null }
                  : listed;
              return (
                <SettingsRow
                  key={item.id}
                  pageRow
                  label={
                    <span className="flex flex-wrap items-center gap-2">
                      <span>
                        {formatDateTime(item.createdAt, i18n.language)}
                      </span>
                      <Badge variant="secondary">
                        {item.scope === "organization"
                          ? t("exports.scopeBadge.organization", "Organization")
                          : t("exports.scopeBadge.personal", "Pessoal")}
                      </Badge>
                      <Badge variant={STATUS_TONES[item.status]}>
                        {/* biome-ignore lint/plugin/no-dynamic-i18n-key: extracted via the magic comments above STATUS_KEYS */}
                        {t(STATUS_KEYS[item.status])}
                      </Badge>
                    </span>
                  }
                  description={
                    <span className="flex flex-col">
                      {item.requestedBy && item.scope === "organization" && (
                        <span>
                          {t("exports.requestedByLabel", "Requested by")}{" "}
                          {/* NOTE: The person card, so two requesters with the same name are told apart. */}
                          <PersonCard
                            person={{
                              handle: item.requestedBy.handle,
                              name: item.requestedBy.name,
                              kind: item.requestedBy.kind as "HUMAN" | "AGENT",
                            }}
                          >
                            {item.requestedBy.name ??
                              `@${item.requestedBy.handle}`}
                          </PersonCard>
                        </span>
                      )}
                      {item.status === "READY" && item.expiresAt && (
                        <span>
                          {t(
                            "exports.readyDetail",
                            "{{size}} · expires on {{date}}",
                            {
                              size: formatBytes(item.size ?? 0, i18n.language),
                              date: formatDateTime(
                                item.expiresAt,
                                i18n.language,
                              ),
                            },
                          )}
                        </span>
                      )}
                      {!item.includeAttachments && (
                        <span>
                          {t(
                            "exports.withoutAttachments",
                            "Attachments excluded",
                          )}
                        </span>
                      )}
                      {item.status === "FAILED" && (
                        <span className="text-error">
                          {errorText(item.error)}
                        </span>
                      )}
                    </span>
                  }
                >
                  {item.downloadUrl ? (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        window.location.assign(
                          withOrganizationParam(item.downloadUrl as string),
                        );
                      }}
                    >
                      <Download className="size-4" aria-hidden="true" />
                      {t("exports.download", "Download zip")}
                    </Button>
                  ) : item.status === "PENDING" || item.status === "RUNNING" ? (
                    <Button variant="ghost" onClick={() => cancel(item)}>
                      {t("exports.cancel", "Cancel export")}
                    </Button>
                  ) : null}
                </SettingsRow>
              );
            })}
            {/* NOTE: a dash where a row shows its date, its scope, its state and its action. */}
            <PageFillerRows
              as="div"
              className="justify-between gap-6 px-4"
              fields={
                <>
                  <span className="flex gap-2">
                    <FillerDash />
                    <FillerDash />
                    <FillerDash />
                  </span>
                  <FillerDash className="hidden pr-2 @lg:inline" />
                </>
              }
            />
          </PagedRows>
          <RetentionNotice />
        </>
      )}
    </SettingsSection>
  );
}

function RetentionNotice() {
  const { t } = useTranslation();
  return (
    <p className="px-4 py-3.5 text-center text-xs text-text-muted">
      {t(
        "exports.expiredLeave",
        "A zip can be downloaded for 7 days. After that, the export leaves this list.",
      )}
    </p>
  );
}
